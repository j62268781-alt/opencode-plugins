/**
 * Event-driven shared task scheduler. Idle edges and task-graph mutations
 * trigger one atomic claim per idle member; owners of open attempts stay
 * parked until the captain reassigns — automatic retry is reserved for the
 * cold-recovery window after server start (ported rule from dsh-agent-teams).
 */
import type { ServerRuntime as Rt } from "./runtime.ts";
import type { Workspace } from "./state.ts";
import { readTeam, writeTeam, newAttemptId, withTeamLock } from "./state.ts";
import type { TeamState, TeamMember, TeamTask } from "./types.ts";
import { dependenciesSatisfied } from "./types.ts";
import { assignmentNotice, wakeMember } from "./members.ts";
import { assignmentPrompt } from "../shared/protocol.ts";
import { contractStaleness, teamSettled } from "./quality-gates.ts";

/** Completed ancestor outputs, topologically ordered, capped per dependency. */
export function dependencyOutputs(team: TeamState, taskId: string): { id: string; subject: string; output?: string }[] {
  const out: { id: string; subject: string; output?: string }[] = [];
  const seen = new Set<string>();
  const walk = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const task = team.tasks.find((t) => t.id === id);
    if (!task) return;
    for (const dep of task.dependencies) walk(dep);
    if (task.status === "completed") out.push({ id: task.id, subject: task.subject, output: task.output });
  };
  walk(taskId);
  return out.slice(0, 12);
}

export function ownedOpenAttempt(team: TeamState, memberName: string): TeamTask | undefined {
  return team.tasks.find((t) => t.assignee === memberName && (t.status === "claimed" || t.status === "in_progress"));
}

function nextReadyTask(team: TeamState, memberName: string): TeamTask | undefined {
  const ready = team.tasks.filter(
    (t) =>
      t.status === "pending"
      && !t.reassigning
      && (t.assignee === undefined || t.assignee === memberName)
      && dependenciesSatisfied(team.tasks, t),
  );
  return ready[0];
}

async function dispatch(rt: Rt, workspace: Workspace, team: TeamState, member: TeamMember, task: TeamTask): Promise<boolean> {
  const attemptId = newAttemptId(team.id, task.id, task.attempt ?? 1);
  task.attempt = (task.attempt ?? 0) + 1;
  task.attemptId = attemptId;
  task.assignee = member.name;
  task.status = "claimed";
  task.updatedAt = Date.now();
  member.status = "working";
  await writeTeam(workspace, team);
  await rt.rpcEvents?.emit("changed", { teamId: team.id, kind: `dispatch:${task.id}` });
  const stale = contractStaleness(team, task);
  const text = assignmentPrompt({
    teamName: team.name,
    teamDescription: team.description,
    memberName: member.name,
    taskId: task.id,
    attemptId,
    subject: task.subject,
    description: task.description,
    kind: task.kind,
    objective: task.objective,
    inScope: task.inScope,
    outOfScope: task.outOfScope,
    acceptance: task.acceptance,
    verify: task.verify,
    dependencyOutputs: dependencyOutputs(team, task.id),
  }) + (stale.length ? `\n\nStale evidence warnings:\n${stale.map((s) => `- ${s}`).join("\n")}` : "");
  const id = `msg_at_${team.id}_${task.id}_a${task.attempt}`;
  const notice = assignmentNotice({
    teamId: team.id,
    teamName: team.name,
    taskId: task.id,
    attemptId,
    subject: task.subject,
  });
  const ok = await wakeMember(rt, member, text, "steer", id, notice);
  if (!ok) {
    // Wake failed: unwind the claim so the task returns to the ready pool.
    const fresh = await readTeam(workspace, team.id);
    if (fresh) {
      const t2 = fresh.tasks.find((t) => t.id === task.id);
      const m2 = fresh.members.find((m) => m.name === member.name);
      if (t2 && t2.attemptId === attemptId) {
        t2.status = "pending";
        t2.assignee = undefined;
        t2.attemptId = undefined;
        t2.updatedAt = Date.now();
      }
      if (m2) m2.status = "idle";
      await writeTeam(workspace, fresh);
    }
    return false;
  }
  return true;
}

/** Give every genuinely idle member one unit of ready work. */
export async function kickTeam(rt: Rt, workspace: Workspace, teamId: string): Promise<void> {
  await withTeamLock(`team:${workspace.root}:${teamId}`, async () => {
    const team = await readTeam(workspace, teamId);
    if (!team || team.phase !== "running" || team.halted) return;
    let mutated = false;
    for (const member of team.members) {
      if (member.status === "removed" || member.stopping || !member.id) continue;
      if (rt.live.get(member.id) === "running") continue;
      const owned = ownedOpenAttempt(team, member.name);
      if (owned) {
        if (rt.cold) {
          // Cold recovery: this process never observed the durable owner settle; rotate once.
          owned.attempt = (owned.attempt ?? 0) + 1;
          owned.attemptId = undefined;
          owned.status = "pending";
          owned.reassigning = false;
          owned.updatedAt = Date.now();
          mutated = true;
          await dispatch(rt, workspace, team, member, owned);
        }
        continue; // parked: only the captain may rotate a live open attempt
      }
      const ready = nextReadyTask(team, member.name);
      if (ready) {
        mutated = true;
        await dispatch(rt, workspace, team, member, ready);
      }
    }
    if (mutated || teamSettled(team)) {
      await writeTeam(workspace, team);
      await rt.rpcEvents?.emit("changed", { teamId, kind: teamSettled(team) ? "settled" : "kick" });
    }
  });
}

export async function kickMember(rt: Rt, workspace: Workspace, teamId: string, memberName: string): Promise<void> {
  await withTeamLock(`team:${workspace.root}:${teamId}`, async () => {
    const team = await readTeam(workspace, teamId);
    if (!team || team.phase !== "running" || team.halted) return;
    const member = team.members.find((m) => m.name === memberName);
    if (!member || member.status === "removed" || member.stopping || !member.id) return;
    if (rt.live.get(member.id) === "running") return;
    if (ownedOpenAttempt(team, member.name) && !rt.cold) return;
    const ready = nextReadyTask(team, member.name);
    if (ready) await dispatch(rt, workspace, team, member, ready);
    else await writeTeam(workspace, team);
  });
}
