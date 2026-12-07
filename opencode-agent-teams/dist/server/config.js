/** Plugin options with defaults (mirror dsh-agent-teams config keys where they still apply). */
export const SHIPPED_LEADER_AGENT = "team-leader";
export const LEGACY_LEADER_AGENT = "agent-teams-leader";
export const SHIPPED_MEMBER_AGENT = "agent-teams-member";
export function resolveConfig(raw) {
    const r = raw ?? {};
    const num = (v, d) => (typeof v === "number" && Number.isFinite(v) ? v : d);
    const str = (v, d) => (typeof v === "string" && v.length > 0 ? v : d);
    const bool = (v, d) => (typeof v === "boolean" ? v : d);
    return {
        stateDir: str(r["stateDir"], ".agent-teams"),
        memberModel: str(r["memberModel"], ""),
        maxMembers: num(r["maxMembers"], 8),
        memberAgent: str(r["memberAgent"], ""),
        installAgents: bool(r["installAgents"], bool(r["installMemberAgent"], true)),
        leaderAgent: str(r["leaderAgent"], SHIPPED_LEADER_AGENT),
        memberMaxDepth: num(r["memberMaxDepth"], 1),
        memberPermissions: Array.isArray(r["memberPermissions"])
            ? r["memberPermissions"]
            : undefined,
        approval: r["approval"] === "required" ? "required" : r["approval"] === "automatic" ? "automatic" : (bool(r["requireApproval"], false) ? "required" : "automatic"),
        qualityGates: bool(r["qualityGates"], true),
        maxRepairAttempts: num(r["maxRepairAttempts"], 3),
        coldRecoveryMs: num(r["coldRecoveryMs"], 120_000),
    };
}
