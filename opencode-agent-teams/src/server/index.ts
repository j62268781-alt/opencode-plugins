/**
 * opencode-agent-teams — server part.
 *
 * Plugin.define registers:
 *  - 14 agent_teams_* tools (10 captain-only, 4 member tools)
 *  - a `context` hook that filters captain tools out of member sessions and
 *    appends the captain protocol to sessions leading a team (static text;
 *    registered for context/compaction/generate so the prompt cache stays warm)
 *  - an `experimental.idle` hook (plus the bus execution edges) that turns
 *    member idle edges into scheduler kicks
 *  - an execute.before veto on the native `subagent` tool when memberMaxDepth=0
 *  - a permission `evaluate` policy for member sessions
 *  - the typed RPC surface consumed by the Desktop panel
 *
 * State lives under `<workspace>/.agent-teams/<teamId>/` (team.json +
 * inbox/*.jsonl) — the same "disk truth" layout as dsh-agent-teams.
 */
import { Plugin } from "@opencode/plugin";
import { TeamsRpc } from "../shared/rpc.ts";
import { resolveConfig } from "./config.ts";
import { listTeams, readMailbox, readTeam, findTeamByCaptain, workspaceOf, writeTeam } from "./state.ts";
import { buildTools, MEMBER_TOOL_NAMES } from "./tools.ts";
import { ensureLeaderAgent, isMemberSession, resolveMemberAgent, spawnMember } from "./members.ts";
import { hydrate, subscribeBus } from "./events.ts";
import { kickTeam, kickMember } from "./scheduler.ts";
import { captainProtocol } from "../shared/protocol.ts";
import type { ServerRuntime } from "./runtime.ts";

export default Plugin.define({
  id: "agent-teams",
  async setup(ctx) {
    const options = resolveConfig(ctx.options as Record<string, unknown>);
    const directory = ctx.location.directory;
    const workspace = workspaceOf(directory);

    const diag: string[] = [];
    const rt: ServerRuntime = {
      ctx,
      location: directory,
      workspace,
      options,
      memberPermissions: (options.memberPermissions ?? [
        { action: "read", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "allow" },
      ]) as ServerRuntime["memberPermissions"],
      markerCache: new Map(),
      live: new Map(),
      cold: true,
      memberAgentHint: undefined,
      rpcEvents: undefined,
      diag,
      log(message: string) {
        diag.push(`${new Date().toISOString()} ${message}`);
        if (diag.length > 500) diag.splice(0, diag.length - 500);
      },
    };
    // Dedicated member agent (shipped in ./agents, installed into the host agent dir on first run).
    // `memberAgent` stays empty in auto mode so every spawn re-resolves until the host lists the agent.
    const bound = await resolveMemberAgent(rt);
    rt.memberAgentHint = bound.hint;
    rt.log(`member agent: ${bound.agent}${bound.hint ? ` (${bound.hint})` : ""}`);
    // Entry agent: sessions bound to it are the only non-captain sessions that see the captain tools.
    if (options.leaderAgent !== "any") {
      await ensureLeaderAgent(rt);
      rt.log(`leader agent: ${options.leaderAgent}`);
    }

    // --- tools (results are returned as JSON content) ---------------------------
    const tools = buildTools(rt, workspace);
    await ctx.tool.transform((editor) => {
      for (const tool of tools) {
        editor.add({
          name: tool.name,
          description: tool.description,
          input: tool.input,
          execute: async (input, context) => ({ content: JSON.stringify(await tool.execute(input as Record<string, unknown>, context), null, 2) }),
        });
      }
    });

    // --- context hook: role tool filter + captain protocol ----------------------
    const protocolText = captainProtocol(options.stateDir);
    const entryText = `${protocolText}\n\nYou have no team yet. When the user gives you a goal, start with agent_teams_create (two-phase draft) and present the plan for approval.`;
    const stripTeamTools = (tools: Record<string, unknown>, keep: string[]) => {
      for (const name of Object.keys(tools)) {
        if (name.startsWith("agent_teams_") && !keep.includes(name)) delete tools[name];
      }
    };
    const shapeRequest = async (event: { sessionID: string; agent?: string; system: { type: string; text: string }[]; tools: Record<string, unknown> }): Promise<void> => {
      const marker = await isMemberSession(rt, event.sessionID);
      if (marker) {
        // Members only see the four member tools.
        stripTeamTools(event.tools, MEMBER_TOOL_NAMES);
        return;
      }
      const team = await findTeamByCaptain(workspace, event.sessionID);
      if (team) {
        event.system.push({ type: "text", text: protocolText });
        return;
      }
      const gating = options.leaderAgent !== "any" && typeof event.agent === "string";
      if (gating && event.agent !== options.leaderAgent) {
        // Entry is the leader agent: other sessions do not see team tools at all.
        stripTeamTools(event.tools, []);
        return;
      }
      event.system.push({ type: "text", text: gating ? entryText : protocolText });
    };
    await ctx.session.hook("context", shapeRequest as never);
    await ctx.session.hook("compaction", shapeRequest as never);
    await ctx.session.hook("generate", shapeRequest as never);

    // --- idle edges: the native hook is primary, the bus is the fallback ----------
    await ctx.session.hook("experimental.idle", async (event) => {
      const marker = rt.markerCache.get(event.sessionID) ?? (await isMemberSession(rt, event.sessionID));
      if (!marker) return;
      rt.live.set(event.sessionID, "idle");
      rt.cold = false;
      void kickMember(rt, workspace, marker.teamId, marker.member).catch((error: unknown) => rt.log(`kick ${marker.member}: ${String(error)}`));
    });

    // --- execution veto: role boundaries + delegation budget ------------------------
    // Code Mode exposes tools through `execute`, so per-request tool filtering in the
    // context hook is not enough; this hook is the hard boundary.
    await ctx.tool.hook("execute.before", async (event) => {
      if (event.tool.startsWith("agent_teams_")) {
        const marker = await isMemberSession(rt, event.sessionID);
        if (marker) {
          if (!MEMBER_TOOL_NAMES.includes(event.tool)) throw new Error("agent-teams: members only have the member tools (status/claim/update/send_message); report to the captain instead");
          return;
        }
        if (options.leaderAgent !== "any" && event.agent !== options.leaderAgent) {
          const team = await findTeamByCaptain(workspace, event.sessionID);
          if (!team) throw new Error(`agent-teams: team tools belong to the ${options.leaderAgent} agent or to a session that leads a team; run /agent-teams to hand this session to the leader`);
        }
        return;
      }
      if (event.tool !== "subagent" || rt.options.memberMaxDepth > 0) return;
      const marker = await isMemberSession(rt, event.sessionID);
      if (marker) throw new Error("agent-teams: members cannot delegate further (memberMaxDepth=0); report to the captain instead");
    });

    // --- permission auto-evaluation for member sessions ----------------------------
    await ctx.permission.hook("evaluate", async (event) => {
      const marker = await isMemberSession(rt, event.sessionID);
      if (!marker) return;
      const allowed = rt.memberPermissions.some((p) => p.action === event.action && p.effect === "allow");
      if (allowed) event.effect = "allow";
    });

    // --- RPC surface for the Desktop panel -----------------------------------------
    try {
      const registered = await ctx.rpc.register(TeamsRpc, {
        list: async () => ({
          teams: (await listTeams(workspace))
            .filter((t) => !t.archivedAt)
            .map((t) => ({
              id: t.id, name: t.name, description: t.description, captainSessionId: t.captainSessionId,
              phase: t.phase, halted: t.halted === true, members: t.members.filter((m) => m.status !== "removed").length,
              tasks: t.tasks.length, done: t.tasks.filter((x) => x.status === "completed").length, updatedAt: t.updatedAt ?? Date.now(),
            })),
        }),
        state: async (input) => {
          const { teamId } = input as { teamId: string };
          const team = await readTeam(workspace, teamId);
          if (!team) throw new Error(`no team ${teamId}`);
          return { team: team as never };
        },
        mail: async (input) => ({ messages: (await readMailbox(workspace, (input as { teamId: string }).teamId, "captain")).slice(-200) as never }),
        approve: async (input) => {
          const { teamId } = input as { teamId: string };
          const team = await readTeam(workspace, teamId);
          if (!team) throw new Error(`no team ${teamId}`);
          if (team.phase === "staged") {
            team.phase = "running";
            team.planReviewState = undefined;
            team.approvedAt = Date.now();
            team.halted = false;
            await writeTeam(workspace, team);
            for (const member of team.members) {
              if (!member.id && member.status !== "removed") await spawnMember(rt, workspace, team, member);
            }
            await writeTeam(workspace, team);
          }
          void kickTeam(rt, workspace, team.id).catch(() => undefined);
          await rt.rpcEvents?.emit("changed", { teamId: team.id, kind: "approved" });
          return { ok: true };
        },
      });
      rt.rpcEvents = registered.events as unknown as ServerRuntime["rpcEvents"];
    } catch (error) {
      rt.log(`rpc register failed (panel will be unavailable): ${String(error)}`);
    }

    // --- hydration + bus loop --------------------------------------------------------
    await hydrate(rt, workspace);
    for (const team of await listTeams(workspace)) {
      if (team.phase === "running" && !team.halted && !team.archivedAt) {
        void kickTeam(rt, workspace, team.id).catch((error: unknown) => rt.log(`kick ${team.id}: ${String(error)}`));
      }
    }
    const controller = new AbortController();
    subscribeBus(rt, workspace, controller.signal);

    // --- slash command ------------------------------------------------------------------
    await ctx.command.transform((editor) => {
      editor.add({
        name: "agent-teams",
        description: "Drive a persistent multi-agent team (draft members + task DAG, approve & run)",
        async execute({ sessionID, prompt }) {
          const goal = prompt.text?.trim() ?? "";
          // With a leader agent configured, the command hands the session to the leader so it has the team tools.
          if (options.leaderAgent !== "any") {
            await ctx.session.switchAgent({ sessionID, agent: options.leaderAgent } as never).catch((error: unknown) => rt.log(`switch to leader failed: ${String(error)}`));
          }
          const text = goal
            ? `Use AgentTeams for this goal: ${goal}\nStart with agent_teams_create (two-phase draft), present the plan for approval, then run it.`
            : "Show the current AgentTeams state (agent_teams_status) and tell me what I can do next.";
          await ctx.session.prompt({ sessionID, text, delivery: "steer" });
        },
      });
    }).catch(() => undefined);

    return () => {
      controller.abort();
    };
  },
});
