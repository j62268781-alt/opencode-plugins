/** Durable AgentTeams state types, ported from dsh-agent-teams (trimmed to what the engine uses). */

export type TaskStatus = "pending" | "claimed" | "in_progress" | "completed" | "failed" | "cancelled";
export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ["completed", "failed", "cancelled"];

export type TaskKind = "requirements" | "implementation" | "verification" | "review" | "repair" | "integration" | "work";
export const TASK_KINDS: readonly TaskKind[] = ["requirements", "implementation", "verification", "review", "repair", "integration", "work"];

export type ReviewVerdict = "pass" | "needs_revision" | "reject";
export const REVIEW_VERDICTS: readonly ReviewVerdict[] = ["pass", "needs_revision", "reject"];

export interface ReviewFinding {
  id: string;
  severity: "low" | "medium" | "high" | "blocker";
  file?: string;
  line?: number;
  problem: string;
  requiredFix: string;
  resolved?: boolean;
}

export interface CommandResult {
  command: string;
  status: "passed" | "failed";
  exitCode?: number;
  evidence?: string;
}

/** One task of a team's task list. */
export interface TeamTask {
  id: string;
  subject: string;
  description?: string;
  status: TaskStatus;
  /** Member name (or `captain`) the task is assigned to; unassigned tasks await a claim. */
  assignee?: string;
  /** Task ids that must reach `completed` before this task can be claimed. */
  dependencies: string[];
  output?: string;
  /** Monotonic execution generation; reassignment/retry invalidates older attempts. */
  attempt?: number;
  /** Capability for the current claimed/in_progress attempt; members must present it when updating. */
  attemptId?: string;
  /** Set while a revoke/handoff is quiescing the previous owner. */
  reassigning?: boolean;
  kind?: TaskKind;
  round?: number;
  verdict?: ReviewVerdict;
  findings?: ReviewFinding[];
  objective?: string;
  inScope?: string[];
  outOfScope?: string[];
  acceptance?: string[];
  verify?: string[];
  /** Workspace-relative paths this task declared/observed changing. */
  changedPaths?: string[];
  acceptanceResults?: { criterion: string; status: "passed" | "failed"; evidence?: string }[];
  commandsRun?: CommandResult[];
  /** Evidence the completion audit hashed; a later edit invalidates the verdict. */
  reviewedArtifacts?: { path: string; sha256?: string; present: boolean; mtimeMs?: number }[];
  /** The failed task(s) whose findings this repair fixes. */
  findingSourceTaskIds?: string[];
  createdAt: number;
  updatedAt: number;
}

export type MemberStatus = "idle" | "working" | "removed";

export interface TeamMember {
  /** Durable member session id (empty until spawned). */
  id: string;
  name: string;
  role?: string;
  model?: string;
  executionPrompt?: string;
  joinedAt: number;
  status: MemberStatus;
  stopping?: boolean;
  spawnError?: string;
}

export interface TeamMessage {
  id: string;
  from: string;
  to: string;
  content: string;
  ts: number;
  deliveredAt?: number;
  readAt?: number;
  taskId?: string;
  attemptId?: string;
  sourceTaskId?: string;
  sourceAttemptId?: string;
  discardedAt?: number;
}

export interface TeamProfileSnapshot {
  name: string;
  description?: string;
  protocol?: string;
  executionPrompt?: string;
  reviewPolicy?: ReviewPolicy;
}

export interface ReviewPolicy {
  requirementsMinRounds?: number;
  requirementsMaxRounds?: number;
  codeMaxRounds?: number;
  maxRepairAttempts?: number;
}

export interface TeamState {
  name: string;
  id: string;
  description?: string;
  profile?: TeamProfileSnapshot;
  captainSessionId: string;
  createdAt: number;
  members: TeamMember[];
  tasks: TeamTask[];
  taskSeq: number;
  phase: "staged" | "running";
  planReviewState?: "awaiting_review" | "awaiting_feedback";
  approvedAt?: number;
  halted?: boolean;
  haltedAt?: number;
  reviewPolicy?: ReviewPolicy;
  escalated?: boolean;
  /** Set by agent_teams_delete; archived teams keep their record but are closed. */
  archivedAt?: number;
  updatedAt?: number;
}

export const CAPTAIN_KEY = "captain";

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUSES.includes(status);
}

/** True when every dependency reached `completed`. */
export function dependenciesSatisfied(tasks: readonly TeamTask[], task: TeamTask): boolean {
  return task.dependencies.every((depId) => tasks.some((t) => t.id === depId && t.status === "completed"));
}

export function unsatisfiedDependencies(tasks: readonly TeamTask[], task: TeamTask): string[] {
  return task.dependencies.filter((depId) => !tasks.some((t) => t.id === depId && t.status === "completed"));
}

/** Sanitize a team name / member name into a filesystem-safe key. */
export function sanitizeKey(raw: string): string {
  const key = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!key) throw new Error(`agent-teams: "${raw}" has no usable directory-safe form`);
  return key.slice(0, 64);
}

/** Resolve the default quality-gate chain (需求→实现→验证→审查→集成). */
export function defaultGateTasks(description: string): { subject: string; kind: TaskKind; dependencies: string[]; objective?: string }[] {
  return [
    { subject: "Requirements", kind: "requirements", dependencies: [], objective: `Derive the task graph for: ${description}` },
    { subject: "Implementation", kind: "implementation", dependencies: ["t1"], objective: description },
    { subject: "Verification", kind: "verification", dependencies: ["t2"], objective: `Verify the implementation of: ${description}` },
    { subject: "Review", kind: "review", dependencies: ["t2", "t3"], objective: `Review the delivery of: ${description}` },
    { subject: "Integration", kind: "integration", dependencies: ["t4"], objective: "Captain merges and reports" },
  ];
}
