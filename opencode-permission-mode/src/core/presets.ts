import type { PermissionMode } from "../rpc.js"

export type Rule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }
/**
 * Two modes.
 *
 * These are rule-level presets, not an OS sandbox: shell commands still run
 * with the host user's authority, so a command can bypass the `webfetch` /
 * `external_directory` rules. True process confinement needs a sandbox backend.
 */
export const RULES: Record<PermissionMode, Rule[]> = {
  /**
   * 自动审批: every action is allowed at rule level and gated by
   * `permission.evaluate` instead, which applies the deterministic fast paths
   * and the single-call reviewer. Session rules come after the agent's and the
   * last match wins, so this also clears the built-in `.env` read prompt.
   */
  auto: [{ action: "*", resource: "*", effect: "allow" }],

  /** 完全访问: no rule-level restrictions. Still subject to policies. */
  full: [{ action: "*", resource: "*", effect: "allow" }],
}

/** True when `pattern` covers every resource: only `*`, with an optional trailing ` *`. */
const universal = (pattern: string) => /^\*+(?: \*)?$/.test(pattern)

/** Rules that no later universal rule has superseded. */
function live(rules: readonly Rule[]): Rule[] {
  return rules.filter(
    (rule, index) =>
      !rules.slice(index + 1).some((later) => universal(later.resource) && (later.action === "*" || later.action === rule.action)),
  )
}

/** OpenCode's built-in ask for `.env` reads; auto mode lets those reads pass. */
const BUILT_IN_ENV_ASK = new Set(["*.env", "*.env.*"])

/**
 * Session rules of `mode` for a session that runs `agent`. Session rules come
 * after the agent's own and the last match wins, so a mode that allows
 * everything appends the agent's `deny` and `ask` rules again to keep them in force.
 */
export function rulesFor(mode: PermissionMode, agent?: { permissions?: readonly Rule[] }): Rule[] {
  if (mode === "full" || !agent?.permissions) return RULES[mode]
  const kept = live(agent.permissions).filter(
    (rule) => rule.effect !== "allow" && !(rule.action === "read" && rule.effect === "ask" && BUILT_IN_ENV_ASK.has(rule.resource)),
  )
  return [...RULES[mode], ...kept.map(({ action, resource, effect }) => ({ action, resource, effect }))]
}
