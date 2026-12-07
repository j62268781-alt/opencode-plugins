import { listTeams, readTeam, writeTeam } from "./state.js";
import { kickMember } from "./scheduler.js";
/** Rebuild the session→member map and live-state hydration after (re)start. */
export async function hydrate(rt, workspace) {
    rt.markerCache.clear();
    rt.live.clear();
    const teams = await listTeams(workspace);
    for (const team of teams) {
        for (const member of team.members) {
            if (member.id && member.status !== "removed") {
                rt.markerCache.set(member.id, { teamId: team.id, member: member.name });
                rt.live.set(member.id, "idle");
                if (member.status === "working")
                    member.status = "idle";
            }
        }
        await writeTeam(workspace, team);
    }
}
export function subscribeBus(rt, workspace, signal) {
    void (async () => {
        try {
            for await (const event of rt.ctx.event.subscribe({ signal })) {
                const type = event.type;
                const data = (event.data ?? {});
                const sessionID = typeof data["sessionID"] === "string" ? data["sessionID"] : undefined;
                if (!sessionID)
                    continue;
                const marker = rt.markerCache.get(sessionID);
                if (marker === undefined) {
                    // Unknown session: resolve lazily once via durable state.
                    const team = await findMemberTeam(workspace, sessionID);
                    rt.markerCache.set(sessionID, team ? { teamId: team.team.id, member: team.member.name } : null);
                    if (team)
                        await kickMemberIfIdle(rt, workspace, team.team.id, team.member.name, type);
                    continue;
                }
                if (marker === null)
                    continue;
                if (type === "session.execution.started") {
                    rt.live.set(sessionID, "running");
                }
                else if (type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted") {
                    rt.live.set(sessionID, "idle");
                    rt.cold = false;
                    void kickMember(rt, workspace, marker.teamId, marker.member).catch(() => undefined);
                }
            }
        }
        catch {
            // aborted on plugin unload
        }
    })();
}
async function kickMemberIfIdle(rt, workspace, teamId, memberName, type) {
    if (type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted") {
        await kickMember(rt, workspace, teamId, memberName);
    }
}
async function findMemberTeam(workspace, sessionID) {
    const teams = await listTeams(workspace);
    for (const team of teams) {
        const member = team.members.find((m) => m.id === sessionID);
        if (member)
            return { team, member: { name: member.name, id: member.id } };
    }
    return undefined;
}
/** Stop every live member run (used by delete/halt). */
export async function stopAllMembers(rt, workspace, teamId) {
    const team = await readTeam(workspace, teamId);
    if (!team)
        return;
    for (const member of team.members) {
        if (member.id && member.status !== "removed") {
            await rt.ctx.session.interrupt({ sessionID: member.id, resume: false }).catch(() => undefined);
        }
    }
}
