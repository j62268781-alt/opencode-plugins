/** Quality-gate rules: gate kinds, verdicts, auto-repair spawning, completion digests. */
import { createHash } from "node:crypto";
import { stat, readFile } from "node:fs/promises";
import { join, isAbsolute, sep } from "node:path";
import type { TeamState, TeamTask, TaskKind, ReviewVerdict, ReviewFinding } from "./types.ts";
import { TASK_KINDS, isTerminal } from "./types.ts";

export function taskKindOf(task: TeamTask): TaskKind {
  return task.kind && TASK_KINDS.includes(task.kind) ? task.kind : "work";
}

/** Kinds whose completion requires verdict=pass. */
export function isVerdictKind(kind: TaskKind): boolean {
  return kind === "review" || kind === "requirements";
}

/** Kinds that fail forward into a repair task when they fail with findings. */
export function isRepairableKind(kind: TaskKind): boolean {
  return kind === "review" || kind === "requirements" || kind === "verification" || kind === "implementation";
}

export function validateCompletion(task: TeamTask, input: { verdict?: ReviewVerdict; findings?: ReviewFinding[]; output?: string; status: string }): string | undefined {
  const kind = taskKindOf(task);
  if (input.status === "completed" && isVerdictKind(kind) && input.verdict !== "pass") {
    return `${kind} tasks complete only with verdict=pass; use status=failed with findings for needs_revision/reject`;
  }
  if (input.status === "completed" && (kind === "verification" || kind === "implementation") && !(task.verify?.length)) {
    return undefined; // verify is advisory when the captain gave none
  }
  if (input.status === "failed" && isVerdictKind(kind) && !(input.findings?.length)) {
    return `${kind} failures must carry at least one finding (severity, problem, requiredFix)`;
  }
  return undefined;
}

/** SHA-256 audit of the declared changed paths, taken when a gate closes. */
export async function digestWorkspacePaths(directory: string, task: TeamTask): Promise<TeamTask["reviewedArtifacts"]> {
  const paths = task.changedPaths ?? [];
  if (!paths.length) return undefined;
  const out: NonNullable<TeamTask["reviewedArtifacts"]> = [];
  for (const rel of paths.slice(0, 200)) {
    try {
      if (isAbsolute(rel) || rel.includes("..")) {
        out.push({ path: rel, present: false });
        continue;
      }
      const abs = join(directory, rel);
      const st = await stat(abs);
      if (!st.isFile()) {
        out.push({ path: rel, present: false });
        continue;
      }
      const bytes = await readFile(abs);
      out.push({ path: rel, present: true, sha256: createHash("sha256").update(bytes).digest("hex"), mtimeMs: st.mtimeMs });
    } catch {
      out.push({ path: rel, present: false });
    }
  }
  return out;
}

/**
 * Drift check at dispatch: artifacts a verdict bound that changed afterwards
 * are reported as stale evidence in the assignment prompt.
 */
export function contractStaleness(team: TeamState, task: TeamTask): string[] {
  const notes: string[] = [];
  for (const depId of task.dependencies) {
    const dep = team.tasks.find((t) => t.id === depId);
    if (!dep?.reviewedArtifacts) continue;
    for (const art of dep.reviewedArtifacts) {
      if (!art.present || !art.sha256) continue;
      const source = team.tasks.find((t) => t.reviewedArtifacts?.some((a) => a.path === art.path && a.sha256 && a.sha256 !== art.sha256));
      if (source) notes.push(`${art.path} changed after ${dep.id}'s verdict (last judged by ${source.id}) — treat the earlier result as advisory`);
    }
  }
  return notes.slice(0, 5);
}

export interface RepairSpec {
  subject: string;
  kind: TaskKind;
  dependencies: string[];
  findingSourceTaskIds: string[];
  round: number;
  objective: string;
  inScope: string[];
  acceptance: string[];
}

/** Build the auto-repair task for a failed gate task. */
export function repairFor(team: TeamState, failed: TeamTask, maxRepairAttempts: number): RepairSpec | undefined {
  const kind = taskKindOf(failed);
  if (!isRepairableKind(kind)) return undefined;
  const baseTask = failed.findingSourceTaskIds?.length
    ? team.tasks.find((t) => t.id === failed.findingSourceTaskIds![0])
    : undefined;
  const rootTask = baseTask ?? team.tasks.find((t) => taskKindOf(t) === "implementation") ?? failed;
  const priorRepairs = team.tasks.filter((t) => t.findingSourceTaskIds?.includes(rootTask.id)).length;
  if (priorRepairs >= maxRepairAttempts) return undefined;
  const findings = failed.findings ?? [];
  const round = (failed.round ?? 1) + 1;
  return {
    subject: `Repair findings from ${failed.id} (round ${round})`,
    kind: "repair",
    // A failed task never reaches `completed`, so the repair must not depend on it:
    // it depends on the (completed) implementation it fixes, else on what the failed task depended on.
    dependencies: rootTask !== failed ? [rootTask.id] : [...failed.dependencies],
    findingSourceTaskIds: [failed.id, rootTask.id],
    round,
    objective: findings.map((f) => `- [${f.severity}] ${f.problem} → fix: ${f.requiredFix}`).join("\n") || failed.output || "fix the reported findings",
    inScope: dedupe([...(failed.findings ?? []).map((f) => f.file).filter((f): f is string => !!f), ...(rootTask.inScope ?? [])]),
    acceptance: dedupe([...(rootTask.acceptance ?? []), "all findings from the failed gate are resolved"]),
  };
}

function dedupe(values: string[]): string[] {
  return [...new Set(values.filter((v) => v && v.trim()))];
}

/** True when every task is terminal — the captain's cue to summarize. */
export function teamSettled(team: TeamState): boolean {
  return team.tasks.length > 0 && team.tasks.every((t) => isTerminal(t.status));
}

/** Scope containment helper for the (light) audit trail. */
export function pathWithinWorkspace(directory: string, rel: string): boolean {
  const abs = join(directory, rel);
  return abs.startsWith(directory + sep) || abs === directory;
}
