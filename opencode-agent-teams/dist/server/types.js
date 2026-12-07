/** Durable AgentTeams state types, ported from dsh-agent-teams (trimmed to what the engine uses). */
export const TERMINAL_TASK_STATUSES = ["completed", "failed", "cancelled"];
export const TASK_KINDS = ["requirements", "implementation", "verification", "review", "repair", "integration", "work"];
export const REVIEW_VERDICTS = ["pass", "needs_revision", "reject"];
export const CAPTAIN_KEY = "captain";
export function isTerminal(status) {
    return TERMINAL_TASK_STATUSES.includes(status);
}
/** True when every dependency reached `completed`. */
export function dependenciesSatisfied(tasks, task) {
    return task.dependencies.every((depId) => tasks.some((t) => t.id === depId && t.status === "completed"));
}
export function unsatisfiedDependencies(tasks, task) {
    return task.dependencies.filter((depId) => !tasks.some((t) => t.id === depId && t.status === "completed"));
}
/** Sanitize a team name / member name into a filesystem-safe key. */
export function sanitizeKey(raw) {
    const key = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    if (!key)
        throw new Error(`agent-teams: "${raw}" has no usable directory-safe form`);
    return key.slice(0, 64);
}
/** Resolve the default quality-gate chain (需求→实现→验证→审查→集成). */
export function defaultGateTasks(description) {
    return [
        { subject: "Requirements", kind: "requirements", dependencies: [], objective: `Derive the task graph for: ${description}` },
        { subject: "Implementation", kind: "implementation", dependencies: ["t1"], objective: description },
        { subject: "Verification", kind: "verification", dependencies: ["t2"], objective: `Verify the implementation of: ${description}` },
        { subject: "Review", kind: "review", dependencies: ["t2", "t3"], objective: `Review the delivery of: ${description}` },
        { subject: "Integration", kind: "integration", dependencies: ["t4"], objective: "Captain merges and reports" },
    ];
}
