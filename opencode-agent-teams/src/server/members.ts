/** Member lifecycle on OpenCode sessions: spawn (persistent child session), wake (steer/queue), interrupt, retire. */
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ServerRuntime as Rt } from "./runtime.ts";
import type { Workspace } from "./state.ts";
import { writeTeam } from "./state.ts";
import type { TeamMember, TeamState } from "./types.ts";
import { sanitizeKey } from "./types.ts";
import { memberPersona, memberWelcome } from "../shared/protocol.ts";
import { LEGACY_LEADER_AGENT, SHIPPED_LEADER_AGENT, SHIPPED_MEMBER_AGENT } from "./config.ts";

export const MEMBER_AGENT_NAME = SHIPPED_MEMBER_AGENT;
export const MEMBER_MARKER = "agent-teams";

export interface SessionInfo {
  id?: string;
  parentID?: string;
  metadata?: Record<string, unknown>;
  model?: unknown;
}

export async function sessionGet(rt: Rt, sessionID: string): Promise<SessionInfo | undefined> {
  try {
    return (await rt.ctx.session.get({ sessionID })) as SessionInfo;
  } catch {
    return undefined;
  }
}

export async function isMemberSession(rt: Rt, sessionID: string): Promise<{ teamId: string; member: string } | undefined> {
  const cached = rt.markerCache.get(sessionID);
  if (cached) return cached;
  if (cached === null) return undefined;
  const info = await sessionGet(rt, sessionID);
  const marker = (info?.metadata as Record<string, Record<string, unknown>> | undefined)?.[MEMBER_MARKER];
  const value = marker && typeof marker.teamId === "string" && typeof marker.member === "string" ? { teamId: marker.teamId, member: marker.member } : undefined;
  rt.markerCache.set(sessionID, value ?? null);
  return value ?? undefined;
}

/**
 * Spawn one member as a persistent child session of the captain. The session
 * binds the dedicated member agent when the host has it (system prompt lives in
 * the agent file); otherwise the persona travels in the first prompt. The
 * session metadata marker identifies the session as a member afterwards.
 */
export async function spawnMember(rt: Rt, workspace: Workspace, team: TeamState, member: TeamMember): Promise<void> {
  const persona = memberPersona({
    teamName: team.name,
    teamId: team.id,
    teamGoal: team.description ?? "(not provided)",
    memberName: member.name,
    role: member.role,
    stateDir: rt.options.stateDir,
    executionPrompt: member.executionPrompt ?? team.profile?.executionPrompt,
  });
  const welcome = memberWelcome(team.name, team.tasks.filter((t) => t.assignee === member.name && !["completed", "failed", "cancelled"].includes(t.status)).length, team.tasks.length);
  let agentBound = await effectiveMemberAgent(rt);
  const base = {
    title: `${member.name} — ${team.name}`,
    location: { directory: workspace.directory },
    agent: agentBound,
    metadata: { [MEMBER_MARKER]: { teamId: team.id, member: member.name } },
  } as Record<string, unknown>;
  if (member.model) {
    const [providerID, id] = member.model.split("/");
    if (providerID && id) base.model = { providerID, id };
  }
  if (rt.memberPermissions.length) base.permissions = rt.memberPermissions;
  if (team.captainSessionId) base.parentID = team.captainSessionId;
  let sessionID: string | undefined;
  try {
    const created = (await rt.ctx.session.create(base as never)) as { id?: string };
    sessionID = created?.id;
  } catch (error) {
    // Keep the parent link when only the optional agent binding is rejected.
    rt.log(`spawn retry without agent for ${member.name}: ${String(error)}`);
    const retry = { ...base };
    delete retry.agent;
    agentBound = "";
    try {
      const created = (await rt.ctx.session.create(retry as never)) as { id?: string };
      sessionID = created?.id;
    } catch (error2) {
      // A parent rejection is distinct from an agent rejection; only now retry
      // without the link, preserving the historical compatibility fallback.
      rt.log(`spawn retry without parentID for ${member.name}: ${String(error2)}`);
      delete retry.parentID;
      try {
        const created = (await rt.ctx.session.create(retry as never)) as { id?: string };
        sessionID = created?.id;
      } catch (error3) {
        member.spawnError = String(error3).slice(0, 500);
        return;
      }
    }
  }
  if (!sessionID) {
    member.spawnError = "host returned no session id";
    return;
  }
  member.id = sessionID;
  member.spawnError = undefined;
  rt.markerCache.set(sessionID, { teamId: team.id, member: member.name });
  // Dedicated agent carries the persona as its system prompt; otherwise inline it.
  const text = agentBound === MEMBER_AGENT_NAME ? welcome : `${persona}\n\n---\n\n${welcome}`;
  await rt.ctx.session.prompt({ sessionID, text } as never).catch((error: unknown) => {
    rt.log(`welcome prompt failed for ${member.name}: ${String(error)}`);
  });
}

/** A notice renders as one timeline label instead of a user bubble; the model still reads `text`. */
export interface Notice {
  description: string;
  metadata: Record<string, unknown>;
}

/**
 * One-line label for a dispatch ticket. Without it the assignment prompt lands as a user
 * bubble, and the machine-readable fence inside it draws as a code block in the transcript.
 */
export function assignmentNotice(input: {
  teamId: string;
  teamName: string;
  taskId: string;
  attemptId: string;
  subject: string;
}): Notice {
  const subject = input.subject.replace(/\s+/g, " ").trim();
  return {
    description: `AgentTeams · assign ${input.taskId}${subject ? ` · ${subject}` : ""}`,
    metadata: {
      source: MEMBER_MARKER,
      teamId: input.teamId,
      team: input.teamName,
      taskId: input.taskId,
      attemptId: input.attemptId,
    },
  };
}

/** One-line label for the notice that revokes a member's attempt. */
export function revocationNotice(input: { teamId: string; taskId: string }): Notice {
  return {
    description: `AgentTeams · attempt revoked · ${input.taskId}`,
    metadata: { source: MEMBER_MARKER, teamId: input.teamId, taskId: input.taskId },
  };
}

/**
 * Wake a session with a host-authored turn. `id` makes retries idempotent (must start with msg_).
 * With a notice, hosts that support `synthetic` show a single timeline row; otherwise it falls back to a prompt.
 */
export async function wakeSession(rt: Rt, sessionID: string, text: string, mode: "steer" | "queue", id?: string, notice?: Notice): Promise<boolean> {
  const session = rt.ctx.session as unknown as {
    prompt(input: unknown): Promise<unknown>;
    synthetic?(input: unknown): Promise<unknown>;
  };
  const input = { sessionID, text, delivery: mode, ...(id ? { id } : {}) };
  try {
    if (notice && typeof session.synthetic === "function") await session.synthetic({ ...input, ...notice });
    else await session.prompt(input);
    return true;
  } catch (error) {
    rt.log(`wake ${sessionID} failed: ${String(error)}`);
    return false;
  }
}

/** Wake a member with a host-authored turn; `id` makes retries idempotent (must start with msg_). */
export async function wakeMember(rt: Rt, member: TeamMember, text: string, mode: "steer" | "queue", id?: string, notice?: Notice): Promise<boolean> {
  if (!member.id) return false;
  const delivered = await wakeSession(rt, member.id, text, mode, id, notice);
  if (!delivered) rt.log(`wake ${member.name} failed`);
  return delivered;
}

export async function interruptMember(rt: Rt, member: TeamMember): Promise<void> {
  if (!member.id) return;
  try {
    await rt.ctx.session.interrupt({ sessionID: member.id, resume: false } as never);
  } catch (error) {
    rt.log(`interrupt ${member.name} failed: ${String(error)}`);
  }
}

/** Retire: stop the run, keep the session on disk, mark removed. */
export async function retireMember(rt: Rt, workspace: Workspace, team: TeamState, member: TeamMember): Promise<void> {
  member.stopping = true;
  await interruptMember(rt, member);
  member.status = "removed";
  member.stopping = false;
  for (const task of team.tasks) {
    if (task.assignee === member.name && !["completed", "failed", "cancelled"].includes(task.status)) {
      task.assignee = undefined;
      task.status = "pending";
      task.attempt = (task.attempt ?? 0) + 1;
      task.attemptId = undefined;
      task.updatedAt = Date.now();
    }
  }
  await writeTeam(workspace, team);
}

export function memberKey(name: string): string {
  return sanitizeKey(name);
}

/** Directory the host reads `agent/*.md` from (same resolution as the opencode config dir). */
export function agentConfigDir(): string {
  const base = process.env.OPENCODE_CONFIG_DIR?.trim() || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
  return join(base, "agent");
}

async function hostHasAgent(rt: Rt, agentID: string): Promise<boolean> {
  try {
    await rt.ctx.agent.get({ agentID });
    return true;
  } catch {
    return false;
  }
}

/**
 * Decide which host agent member sessions bind to. Plugins cannot create agents
 * at runtime, so — like oh-my-opencode-slim installs its agents into the user
 * config — we ship `agents/agent-teams-member.md` and install it into the
 * host's agent directory on first run (file-based: never touches opencode.json).
 */
export async function resolveMemberAgent(rt: Rt): Promise<{ agent: string; hint?: string }> {
  const agent = await effectiveMemberAgent(rt);
  if (agent === MEMBER_AGENT_NAME) return { agent };
  if (rt.options.memberAgent) return { agent };
  return {
    agent,
    hint: rt.options.installAgents
      ? `installed ${join(agentConfigDir(), `${MEMBER_AGENT_NAME}.md`)}; the host lists it after a config reload/restart — until then members run on the default agent with the persona in their first prompt`
      : `copy agents/${MEMBER_AGENT_NAME}.md into <opencode config>/agent/ (or set memberAgent) to bind members to the dedicated agent`,
  };
}

let autoResolved: string | undefined;
let installing: Promise<string> | undefined;

/** Agent a new member session binds to; resolves the shipped agent lazily and remembers success. */
export function effectiveMemberAgent(rt: Rt): Promise<string> {
  if (rt.options.memberAgent) return Promise.resolve(rt.options.memberAgent);
  if (autoResolved) return Promise.resolve(autoResolved);
  installing ??= (async () => {
    if (await hostHasAgent(rt, MEMBER_AGENT_NAME)) return (autoResolved = MEMBER_AGENT_NAME);
    if (rt.options.installAgents) {
      await ensureShippedAgent(rt, MEMBER_AGENT_NAME);
      // The host refreshes its agent list asynchronously after reload(): poll briefly.
      for (let i = 0; i < 10; i++) {
        if (await hostHasAgent(rt, MEMBER_AGENT_NAME)) return (autoResolved = MEMBER_AGENT_NAME);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    return "build";
  })().finally(() => {
    installing = undefined;
  });
  return installing;
}

/** Install a shipped `agents/<id>.md` into the host agent directory (when absent) and reload the host agent list. */
export async function ensureShippedAgent(rt: Rt, id: string): Promise<void> {
  const file = join(agentConfigDir(), `${id}.md`);
  try {
    await mkdir(dirname(file), { recursive: true });
    const shipped = await readFile(new URL(`../../agents/${id}.md`, import.meta.url));
    try {
      await writeFile(file, shipped, { flag: "wx" });
      rt.log(`installed agent file ${file}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await rt.ctx.agent.reload();
  } catch (error) {
    rt.log(`agent install failed (${id}): ${String(error)}`);
  }
}

/**
 * Retire the pre-0.2 `agent-teams-leader.md`. The rename to `team-leader` left the old
 * file behind, so the picker listed two identical entry agents. Delete it only when it is
 * still byte-identical to the shipped legacy copy — a locally edited file is the user's.
 */
export async function retireLegacyLeader(rt: Rt): Promise<void> {
  if (!rt.options.installAgents) return;
  const file = join(agentConfigDir(), `${LEGACY_LEADER_AGENT}.md`);
  let current: string;
  let legacy: string;
  try {
    current = await readFile(file, "utf8");
    legacy = await readFile(new URL("../../agents/legacy/agent-teams-leader.md", import.meta.url), "utf8");
  } catch {
    // The file is already gone; a host that still lists the old ID needs one reload to forget it.
    if (await hostHasAgent(rt, LEGACY_LEADER_AGENT)) await rt.ctx.agent.reload();
    return;
  }
  if (current !== legacy) {
    rt.log(`kept ${file}: edited locally, not the shipped legacy agent`);
    return;
  }
  try {
    await unlink(file);
    rt.log(`removed legacy agent file ${file}`);
    await rt.ctx.agent.reload();
  } catch (error) {
    rt.log(`legacy agent cleanup failed: ${String(error)}`);
  }
}

/** Resolve the entry agent against the host's merged agent registry. */export async function resolveLeaderAgent(rt: Rt): Promise<string> {
  const configured = rt.options.leaderAgent;
  if (configured === LEGACY_LEADER_AGENT && await hostHasAgent(rt, configured)) return configured;
  if (configured !== SHIPPED_LEADER_AGENT && configured !== LEGACY_LEADER_AGENT) return configured;
  if (rt.options.installAgents && !(await hostHasAgent(rt, SHIPPED_LEADER_AGENT))) {
    await ensureShippedAgent(rt, SHIPPED_LEADER_AGENT);
  }
  return SHIPPED_LEADER_AGENT;
}
