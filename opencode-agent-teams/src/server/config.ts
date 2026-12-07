/** Plugin options with defaults (mirror dsh-agent-teams config keys where they still apply). */
export const SHIPPED_LEADER_AGENT = "team-leader";
export const LEGACY_LEADER_AGENT = "agent-teams-leader";
export const SHIPPED_MEMBER_AGENT = "agent-teams-member";

export interface PluginConfig {
  /** Team state directory under the captain workspace. */
  stateDir: string;
  /** Uniform member model as `provider/model`; empty = member agent default. */
  memberModel: string;
  /** Max members per team. */
  maxMembers: number;
  /** Host agent for member sessions; empty = auto (install + bind the shipped `agent-teams-member` agent). */
  memberAgent: string;
  /** Install the shipped `agents/*.md` (member + leader) into the host agent directory on first run. */
  installAgents: boolean;
  /**
   * Entry agent that receives team goals and is the only non-captain session that
   * sees the captain tools. `team-leader` = the shipped leader agent;
   * `agent-teams-leader` resolves to the shipped agent if the old ID is absent;
   * any other id = a leader you defined yourself; `"any"` = every session may
   * lead a team (zero-config mode, captain tools visible everywhere).
   */
  leaderAgent: string;
  /** How deep members may delegate through the native subagent tool (0 = forbid). */
  memberMaxDepth: number;
  /** Permission rules applied to member sessions at creation. */
  memberPermissions?: { action: string; resource: string; effect: string }[];
  /**
   * Default approval mode for `agent_teams_create`. `automatic` = the leader assigns
   * work in the same turn it plans (members spawn, the scheduler dispatches), which is
   * what a user typing a goal expects. `required` = two-phase draft the user approves.
   * The tool argument `approval` overrides this per team.
   */
  approval: "required" | "automatic";
  /** Auto quality-gate chain when the captain provides no explicit tasks. */
  qualityGates: boolean;
  /** Max auto repair attempts before escalation. */
  maxRepairAttempts: number;
  /** Cold-recovery window (ms) after server start during which stranded attempts may auto-retry. */
  coldRecoveryMs: number;
}

export function resolveConfig(raw: Record<string, unknown> | undefined): PluginConfig {
  const r = raw ?? {};
  const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
  const str = (v: unknown, d: string) => (typeof v === "string" && v.length > 0 ? v : d);
  const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
  return {
    stateDir: str(r["stateDir"], ".agent-teams"),
    memberModel: str(r["memberModel"], ""),
    maxMembers: num(r["maxMembers"], 8),
    memberAgent: str(r["memberAgent"], ""),
    installAgents: bool(r["installAgents"], bool(r["installMemberAgent"], true)),
    leaderAgent: str(r["leaderAgent"], SHIPPED_LEADER_AGENT),
    memberMaxDepth: num(r["memberMaxDepth"], 1),
    memberPermissions: Array.isArray(r["memberPermissions"])
      ? (r["memberPermissions"] as { action: string; resource: string; effect: string }[])
      : undefined,
    approval: r["approval"] === "required" ? "required" : r["approval"] === "automatic" ? "automatic" : (bool(r["requireApproval"], false) ? "required" : "automatic"),
    qualityGates: bool(r["qualityGates"], true),
    maxRepairAttempts: num(r["maxRepairAttempts"], 3),
    coldRecoveryMs: num(r["coldRecoveryMs"], 120_000),
  };
}
