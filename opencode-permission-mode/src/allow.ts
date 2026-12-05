/**
 * Specific `allow` rules from the agent configuration, evaluated the way Qwen
 * treats them: a concrete allow can bypass the reviewer, but a broad or
 * interpreter allow cannot. Deny and ask rules already win before this runs
 * (the hook sees their effect and returns), so only allows are considered here.
 */

import type { Rule } from "./presets.js"

const SHELL_ACTIONS = new Set(["shell", "bash", "monitor"])
/** Spawning a subagent escapes the outer reviewer, so any allow on it is broad. */
const AGENT_ACTIONS = new Set(["agent", "subagent", "task"])
/** Loading a skill runs code the reviewer never sees. */
const SKILL_ACTIONS = new Set(["skill"])

/** From Qwen's dangerousRules.ts: interpreters that make a wildcard allow arbitrary code. */
const INTERPRETERS = new Set([
  "bash", "sh", "zsh", "fish", "csh", "tcsh", "dash", "ksh",
  "cmd", "pwsh", "powershell",
  "python", "python3", "python2", "node", "deno", "tsx", "bun", "ruby", "perl", "php", "lua",
  "julia", "r", "rscript", "groovy", "awk", "gawk",
  "cargo", "npm", "pnpm", "yarn", "make", "gmake", "gradle", "mvn", "rake", "task", "just", "go",
  "npx", "bunx", "pnpx", "uvx", "pipx", "dlx",
  "ssh", "eval", "exec", "source",
])

function globMatch(pattern: string, value: string): boolean {
  if (pattern === "*" || pattern === "") return true
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  return new RegExp(`^${source}$`, "s").test(value)
}

function matcherColon(value: string): number {
  // A Windows drive letter is not the matcher colon.
  if (/^[a-z]:[\\/]/i.test(value)) return value.indexOf(":", 2)
  return value.indexOf(":")
}

function interpreterToken(specifier: string): string {
  const first = specifier.trim().split(/\s/, 1)[0] ?? ""
  const colon = matcherColon(first)
  const beforeColon = colon >= 0 ? first.slice(0, colon) : first
  return beforeColon.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase()
}

/**
 * True when an allow rule is broad enough that honoring it would defeat the
 * reviewer: a tool-level rule, a Bash/Monitor interpreter wildcard, or any
 * Agent/Skill allow.
 */
export function isDangerousAllow(rule: Rule): boolean {
  const action = rule.action.toLowerCase()
  if (action === "*") return true
  if (AGENT_ACTIONS.has(action) || SKILL_ACTIONS.has(action)) return true
  if (!SHELL_ACTIONS.has(action)) return false

  const specifier = rule.resource.trim()
  if (!specifier || specifier === "*") return true
  const content = specifier.toLowerCase()
  const token = interpreterToken(content)
  if (!INTERPRETERS.has(token)) return false
  // Bare interpreter, any wildcard, or `python:` with no concrete command.
  if (content === token) return true
  if (content.includes("*")) return true
  const colon = matcherColon(content)
  return colon >= 0 && content.slice(colon + 1).trim() === ""
}

/**
 * True when every resource is covered by a concrete, non-dangerous allow rule.
 * `resources` is the action's target list; an empty list never bypasses.
 */
export function hasSpecificAllow(
  rules: readonly Rule[] | undefined,
  action: string,
  resources: readonly string[],
): boolean {
  if (!rules || rules.length === 0 || resources.length === 0) return false
  if (action === "*") return false
  for (const resource of resources) {
    let winner: Rule | undefined
    for (const rule of rules) {
      if (rule.effect !== "allow") continue
      if (!globMatch(rule.action, action) || !globMatch(rule.resource, resource)) continue
      winner = rule
    }
    if (!winner) return false
    if (winner.action === "*" || winner.resource === "*") return false
    if (isDangerousAllow(winner)) return false
  }
  return true
}
