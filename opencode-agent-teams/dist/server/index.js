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
import { TeamsRpc } from "../shared/rpc.js";
import { LEGACY_LEADER_AGENT, resolveConfig, SHIPPED_LEADER_AGENT } from "./config.js";
import { listTeams, readMailbox, readTeam, findTeamByCaptain, workspaceOf } from "./state.js";
import { buildTools, MEMBER_TOOL_NAMES, startTeam } from "./tools.js";
import { isMemberSession, resolveLeaderAgent, resolveMemberAgent, retireLegacyLeader } from "./members.js";
import { hydrate, subscribeBus } from "./events.js";
import { kickTeam, kickMember } from "./scheduler.js";
import { captainProtocol } from "../shared/protocol.js";
export default Plugin.define({
    id: "agent-teams",
    async setup(ctx) {
        const options = resolveConfig(ctx.options);
        const directory = ctx.location.directory;
        const workspace = workspaceOf(directory);
        const diag = [];
        const rt = {
            ctx,
            location: directory,
            workspace,
            options,
            memberPermissions: (options.memberPermissions ?? [
                { action: "read", resource: "*", effect: "allow" },
                { action: "edit", resource: "*", effect: "allow" },
                { action: "shell", resource: "*", effect: "allow" },
            ]),
            markerCache: new Map(),
            live: new Map(),
            cold: true,
            memberAgentHint: undefined,
            rpcEvents: undefined,
            diag,
            log(message) {
                diag.push(`${new Date().toISOString()} ${message}`);
                if (diag.length > 500)
                    diag.splice(0, diag.length - 500);
            },
        };
        // Dedicated member agent (shipped in ./agents, installed into the host agent dir on first run).
        // `memberAgent` stays empty in auto mode so every spawn re-resolves until the host lists the agent.
        const bound = await resolveMemberAgent(rt);
        rt.memberAgentHint = bound.hint;
        rt.log(`member agent: ${bound.agent}${bound.hint ? ` (${bound.hint})` : ""}`);
        // Entry agent: sessions bound to it are the only non-captain sessions that see the captain tools.
        const leaderAgent = await resolveLeaderAgent(rt);
        await retireLegacyLeader(rt);
        const gatesLeader = leaderAgent !== "any";
        const isLeader = (agent) => agent === leaderAgent || (leaderAgent === SHIPPED_LEADER_AGENT && agent === LEGACY_LEADER_AGENT);
        if (gatesLeader)
            rt.log(`leader agent: ${leaderAgent}`);
        // --- tools (results are returned as JSON content) ---------------------------
        const tools = buildTools(rt, workspace);
        await ctx.tool.transform((editor) => {
            for (const tool of tools) {
                editor.add({
                    name: tool.name,
                    description: tool.description,
                    input: tool.input,
                    execute: async (input, context) => ({ content: JSON.stringify(await tool.execute(input, context), null, 2) }),
                });
            }
        });
        // --- context hook: role tool filter + captain protocol ----------------------
        const protocolText = captainProtocol(options.stateDir);
        const entryText = `${protocolText}\n\nYou have no team yet. When the user gives you a goal, create the team and assign its work right away with agent_teams_create (approval=automatic).`;
        const stripTeamTools = (tools, keep) => {
            for (const name of Object.keys(tools)) {
                if (name.startsWith("agent_teams_") && !keep.includes(name))
                    delete tools[name];
            }
        };
        const shapeRequest = async (event) => {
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
            const gating = gatesLeader && typeof event.agent === "string";
            if (gating && !isLeader(event.agent)) {
                // Entry is the leader agent: other sessions do not see team tools at all.
                stripTeamTools(event.tools, []);
                return;
            }
            event.system.push({ type: "text", text: gating ? entryText : protocolText });
        };
        await ctx.session.hook("context", shapeRequest);
        await ctx.session.hook("compaction", shapeRequest);
        await ctx.session.hook("generate", shapeRequest);
        // --- idle edges: the native hook is primary, the bus is the fallback ----------
        await ctx.session.hook("experimental.idle", async (event) => {
            const marker = rt.markerCache.get(event.sessionID) ?? (await isMemberSession(rt, event.sessionID));
            if (!marker)
                return;
            rt.live.set(event.sessionID, "idle");
            rt.cold = false;
            void kickMember(rt, workspace, marker.teamId, marker.member).catch((error) => rt.log(`kick ${marker.member}: ${String(error)}`));
        });
        // --- execution veto: role boundaries + delegation budget ------------------------
        // Code Mode exposes tools through `execute`, so per-request tool filtering in the
        // context hook is not enough; this hook is the hard boundary.
        await ctx.tool.hook("execute.before", async (event) => {
            if (event.tool.startsWith("agent_teams_")) {
                const marker = await isMemberSession(rt, event.sessionID);
                if (marker) {
                    if (!MEMBER_TOOL_NAMES.includes(event.tool))
                        throw new Error("agent-teams: members only have the member tools (status/claim/update/send_message); report to the captain instead");
                    return;
                }
                if (gatesLeader && !isLeader(event.agent)) {
                    const team = await findTeamByCaptain(workspace, event.sessionID);
                    if (!team)
                        throw new Error(`agent-teams: team tools belong to the ${leaderAgent} agent or to a session that leads a team; run /agent-teams to hand this session to the leader`);
                }
                return;
            }
            if (event.tool !== "subagent" || rt.options.memberMaxDepth > 0)
                return;
            const marker = await isMemberSession(rt, event.sessionID);
            if (marker)
                throw new Error("agent-teams: members cannot delegate further (memberMaxDepth=0); report to the captain instead");
        });
        // --- permission auto-evaluation for member sessions ----------------------------
        await ctx.permission.hook("evaluate", async (event) => {
            const marker = await isMemberSession(rt, event.sessionID);
            if (!marker)
                return;
            const allowed = rt.memberPermissions.some((p) => p.action === event.action && p.effect === "allow");
            if (allowed)
                event.effect = "allow";
        });
        // --- RPC surface for the Desktop panel -----------------------------------------
        try {
            const registered = await ctx.rpc.register(TeamsRpc, {
                list: async (input) => ({
                    teams: (await listTeams(workspace))
                        .filter((t) => !t.archivedAt || input.includeArchived === true)
                        .sort((a, b) => Number(Boolean(a.archivedAt)) - Number(Boolean(b.archivedAt)) || (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))
                        .map((t) => ({
                        id: t.id, name: t.name, description: t.description, captainSessionId: t.captainSessionId,
                        phase: t.phase, halted: t.halted === true, members: t.members.filter((m) => m.status !== "removed").length,
                        active: !t.archivedAt && t.phase === "running" && !t.halted && t.tasks.some((task) => task.status === "claimed" || task.status === "in_progress"),
                        tasks: t.tasks.length, done: t.tasks.filter((x) => x.status === "completed").length, updatedAt: t.updatedAt ?? t.createdAt,
                    })),
                }),
                state: async (input) => {
                    const { teamId } = input;
                    const team = await readTeam(workspace, teamId);
                    if (!team)
                        throw new Error(`no team ${teamId}`);
                    return { team: team };
                },
                mail: async (input) => ({ messages: (await readMailbox(workspace, input.teamId, "captain")).slice(-200) }),
                approve: async (input) => {
                    const { teamId } = input;
                    const team = await readTeam(workspace, teamId);
                    if (!team)
                        throw new Error(`no team ${teamId}`);
                    if (team.archivedAt)
                        throw new Error(`team ${teamId} is archived`);
                    if (team.phase === "staged")
                        await startTeam(rt, workspace, team);
                    else
                        void kickTeam(rt, workspace, team.id).catch(() => undefined);
                    return { ok: true };
                },
            });
            rt.rpcEvents = registered.events;
        }
        catch (error) {
            rt.log(`rpc register failed (panel will be unavailable): ${String(error)}`);
        }
        // --- hydration + bus loop --------------------------------------------------------
        await hydrate(rt, workspace);
        for (const team of await listTeams(workspace)) {
            if (team.phase === "running" && !team.halted && !team.archivedAt) {
                void kickTeam(rt, workspace, team.id).catch((error) => rt.log(`kick ${team.id}: ${String(error)}`));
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
                    if (gatesLeader) {
                        await ctx.session.switchAgent({ sessionID, agent: leaderAgent });
                    }
                    const text = goal
                        ? `Use AgentTeams for this goal: ${goal}\nCreate the team with agent_teams_create (approval=automatic) and assign the work now; report the assignments when the plan is dispatched.`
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
