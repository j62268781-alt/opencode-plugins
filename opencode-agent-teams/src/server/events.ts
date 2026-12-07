/** Bus loop: member idle/running edges from native execution events drive the scheduler. */
import type { ServerRuntime as Rt } from "./runtime.ts";
import type { Workspace } from "./state.ts";
import { listTeams, readTeam, writeTeam, withTeamLock } from "./state.ts";
import { kickTeam, kickMember } from "./scheduler.ts";

/** Rebuild the session→member map and live-state hydration after (re)start. */
export async function hydrate(rt: Rt, workspace: Workspace): Promise<void> {
  rt.markerCache.clear();
  rt.live.clear();
  const teams = await listTeams(workspace);
  for (const team of teams) {
    for (const member of team.members) {
      if (member.id && member.status !== "removed") {
        rt.markerCache.set(member.id, { teamId: team.id, member: member.name });
        rt.live.set(member.id, "idle");
        if (member.status === "working") member.status = "idle";
      }
    }
    await writeTeam(workspace, team);
  }
}

export function subscribeBus(rt: Rt, workspace: Workspace, signal: AbortSignal): void {
  void (async () => {
    try {
      for await (const event of rt.ctx.event.subscribe({ signal })) {
        const type = event.type;
        const data = (event.data ?? {}) as Record<string, unknown>;
        const sessionID = typeof data["sessionID"] === "string" ? data["sessionID"] : undefined;
        if (!sessionID) continue;
        const marker = rt.markerCache.get(sessionID);
        if (marker === undefined) {
          // Unknown session: resolve lazily once via durable state.
          const team = await findMemberTeam(workspace, sessionID);
          rt.markerCache.set(sessionID, team ? { teamId: team.team.id, member: team.member.name } : null);
          if (team) await kickMemberIfIdle(rt, workspace, team.team.id, team.member.name, type);
          continue;
        }
        if (marker === null) continue;
        if (type === "session.execution.started") {
          rt.live.set(sessionID, "running");
        } else if (type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted") {
          rt.live.set(sessionID, "idle");
          rt.cold = false;
          void kickMember(rt, workspace, marker.teamId, marker.member).catch(() => undefined);
        }
      }
    } catch {
      // aborted on plugin unload
    }
  })();
}

async function kickMemberIfIdle(rt: Rt, workspace: Workspace, teamId: string, memberName: string, type: string): Promise<void> {
  if (type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted") {
    await kickMember(rt, workspace, teamId, memberName);
  }
}

async function findMemberTeam(workspace: Workspace, sessionID: string): Promise<{ team: Awaited<ReturnType<typeof listTeams>>[number]; member: { name: string; id: string } } | undefined> {
  const teams = await listTeams(workspace);
  for (const team of teams) {
    const member = team.members.find((m) => m.id === sessionID);
    if (member) return { team, member: { name: member.name, id: member.id } };
  }
  return undefined;
}

/** Stop every live member run (used by delete/halt). */
export async function stopAllMembers(rt: Rt, workspace: Workspace, teamId: string): Promise<void> {
  const team = await readTeam(workspace, teamId);
  if (!team) return;
  for (const member of team.members) {
    if (member.id && member.status !== "removed") {
      await rt.ctx.session.interrupt({ sessionID: member.id, resume: false }).catch(() => undefined);
    }
  }
}
