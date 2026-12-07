/** Durable state: one directory per team under the workspace state root, holding team.json + inbox/*.jsonl. */
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TeamMessage, TeamState } from "./types.ts";
import { CAPTAIN_KEY, sanitizeKey } from "./types.ts";

export const STATE_DIR = ".agent-teams";

export interface Workspace {
  directory: string;
  /** Workspace-local absolute path to the state root. */
  root: string;
}

export function workspaceOf(directory: string): Workspace {
  return { directory, root: join(directory, STATE_DIR) };
}

export function teamDir(workspace: Workspace, teamId: string): string {
  return join(workspace.root, sanitizeKey(teamId));
}

export function mailboxPath(workspace: Workspace, teamId: string, recipient: string): string {
  const key = recipient === CAPTAIN_KEY ? CAPTAIN_KEY : sanitizeKey(recipient);
  return join(teamDir(workspace, teamId), "inbox", `${key}.jsonl`);
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  await rename(tmp, path);
}

/** Per-team async lock (single process, single location — a simple chain suffices). */
const locks = new Map<string, Promise<unknown>>();
export function withTeamLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(key, next.catch(() => undefined));
  return next;
}

export async function writeTeam(workspace: Workspace, team: TeamState): Promise<void> {
  team.updatedAt = Date.now();
  await writeJsonAtomic(join(teamDir(workspace, team.id), "team.json"), team);
}

export async function readTeam(workspace: Workspace, teamId: string): Promise<TeamState | undefined> {
  try {
    const raw = await readFile(join(teamDir(workspace, teamId), "team.json"), "utf8");
    return JSON.parse(raw) as TeamState;
  } catch {
    return undefined;
  }
}

export async function listTeams(workspace: Workspace): Promise<TeamState[]> {
  const { readdir } = await import("node:fs/promises");
  let entries: string[];
  try {
    entries = await readdir(workspace.root);
  } catch {
    return [];
  }
  const teams: TeamState[] = [];
  for (const entry of entries) {
    const team = await readTeam(workspace, entry);
    if (team) teams.push(team);
  }
  return teams;
}

export async function findTeamByCaptain(workspace: Workspace, sessionId: string): Promise<TeamState | undefined> {
  return (await listTeams(workspace)).find((t) => !t.archivedAt && t.captainSessionId === sessionId);
}

export async function findTeamByParticipant(workspace: Workspace, sessionId: string): Promise<TeamState | undefined> {
  return (await listTeams(workspace)).find((t) => !t.archivedAt && t.members.some((m) => m.id === sessionId));
}

// ---------------------------------------------------------------------------
// Mailbox: append-only JSONL per recipient.
// ---------------------------------------------------------------------------

export async function appendMailbox(workspace: Workspace, teamId: string, recipient: string, message: TeamMessage): Promise<void> {
  const path = mailboxPath(workspace, teamId, recipient);
  await mkdir(join(path, ".."), { recursive: true });
  const handle = await open(path, "a");
  try {
    await handle.write(`${JSON.stringify(message)}\n`);
  } finally {
    await handle.close();
  }
}

export async function readMailbox(workspace: Workspace, teamId: string, recipient: string): Promise<TeamMessage[]> {
  const path = mailboxPath(workspace, teamId, recipient);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const messages: TeamMessage[] = [];
  for (const [i, line] of raw.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      messages.push(JSON.parse(line) as TeamMessage);
    } catch {
      // Malformed line (torn write): skip and let compaction rewrite the file.
    }
  }
  return messages;
}

export async function unreadMailbox(workspace: Workspace, teamId: string, recipient: string): Promise<TeamMessage[]> {
  return (await readMailbox(workspace, teamId, recipient)).filter((m) => m.readAt === undefined && m.discardedAt === undefined);
}

/** Rewrite the mailbox dropping discarded messages and marking `readIds` read. */
export async function settleMailbox(workspace: Workspace, teamId: string, recipient: string, readIds: string[], discardIds: string[] = []): Promise<void> {
  const messages = await readMailbox(workspace, teamId, recipient);
  const settled = messages.map((m) =>
    discardIds.includes(m.id) ? { ...m, discardedAt: Date.now() } : readIds.includes(m.id) && m.readAt === undefined ? { ...m, readAt: Date.now() } : m,
  );
  const alive = settled.filter((m) => m.discardedAt === undefined);
  const path = mailboxPath(workspace, teamId, recipient);
  await mkdir(join(path, ".."), { recursive: true });
  const { writeFile: wf } = await import("node:fs/promises");
  await wf(path, alive.map((m) => JSON.stringify(m)).join("\n") + (alive.length ? "\n" : ""), "utf8");
}

// ---------------------------------------------------------------------------
// Attempt fencing
// ---------------------------------------------------------------------------

export function newAttemptId(teamId: string, taskId: string, attempt: number): string {
  return `at_${sanitizeKey(teamId)}_${taskId}_a${attempt}_${Math.random().toString(36).slice(2, 10)}`;
}

export function newMessageId(): string {
  return `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}
