/**
 * Prefix rules, modelled on Codex's execpolicy: a rule is a command prefix plus a
 * decision, and when several rules match the most restrictive decision wins.
 *
 * `allow` is the only decision a user should normally write; `prompt-user` and
 * `forbid` exist so a project can pin a boundary without code changes. Destructive
 * actions, protected writes and outside writes are still decided before an allow
 * rule is consulted, so a rule can skip a review, never a guard.
 */

export type RuleDecision = "allow" | "prompt-user" | "forbid"

export interface PrefixRule {
  readonly prefix: readonly string[]
  readonly decision: RuleDecision
}

const MAX_RULES = 100
const MAX_PREFIX = 6
const SHELL_SYNTAX = /[;|&<>`$(){}\n\r]/

/** A one-word entry that runs arbitrary code would allow everything it is given. */
const BARE_INTERPRETERS = new Set([
  "bash", "sh", "zsh", "fish", "dash", "ksh", "cmd", "pwsh", "powershell",
  "python", "python2", "python3", "py", "node", "nodejs", "deno", "bun", "tsx", "ts-node",
  "ruby", "perl", "php", "lua", "julia", "rscript", "awk", "gawk",
  "sudo", "doas", "su", "eval", "exec", "source", "xargs", "env",
  "rm", "rmdir", "del", "erase", "rd", "mkfs", "dd", "chmod", "chown", "chgrp", "kill", "pkill",
  "npm", "pnpm", "yarn", "npx", "bunx", "pnpx", "pipx", "uvx",
  "pip", "pip3", "uv", "poetry", "pipenv", "conda", "bundle", "rake", "mix",
  "make", "cmake", "cargo", "go", "dotnet", "gradle", "mvn", "msbuild", "flutter", "just", "task",
])

const SEVERITY: Record<RuleDecision, number> = { allow: 0, "prompt-user": 1, forbid: 2 }

export function severity(decision: RuleDecision): number {
  return SEVERITY[decision]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function executableName(word: string): string {
  return word.replace(/^.*[\\/]/, "").replace(/\.(?:exe|cmd|bat|com|ps1)$/i, "").toLowerCase()
}

/** One rule from config, or undefined when it would trust more than the user can see. */
function parseRule(value: unknown): PrefixRule | undefined {
  if (!isRecord(value)) return undefined
  const decision = value.decision
  if (decision !== "allow" && decision !== "prompt-user" && decision !== "forbid") return undefined
  const raw = value.prefix
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PREFIX) return undefined
  const prefix: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") return undefined
    const word = item.trim()
    if (!word || SHELL_SYNTAX.test(word)) return undefined
    prefix.push(word)
  }
  // A bare interpreter turns an allow rule into a wildcard.
  if (decision === "allow" && prefix.length === 1 && BARE_INTERPRETERS.has(executableName(prefix[0]!))) {
    return undefined
  }
  return { prefix, decision }
}

/** `autoMode.rules`, newest form; `autoMode.trusted` is the allow-only shorthand. */
export function prefixRules(options: unknown): readonly PrefixRule[] {
  if (!isRecord(options)) return []
  const autoMode = isRecord(options.autoMode) ? options.autoMode : undefined
  const rules: PrefixRule[] = []
  const raw = autoMode?.rules
  if (Array.isArray(raw)) {
    for (const item of raw.slice(0, MAX_RULES)) {
      const rule = parseRule(item)
      if (rule) rules.push(rule)
    }
  }
  const trusted = autoMode?.trusted
  if (Array.isArray(trusted)) {
    for (const item of trusted.slice(0, MAX_RULES)) {
      if (typeof item !== "string") continue
      const words = item.trim().replace(/\s+/g, " ").split(" ")
      const rule = parseRule({ prefix: words, decision: "allow" })
      if (rule && !rules.some((known) => known.prefix.join(" ") === rule.prefix.join(" "))) rules.push(rule)
    }
  }
  return rules
}

export interface RuleMatch {
  readonly decision: RuleDecision
  readonly prefix: string
}

/** The most restrictive rule whose prefix begins the command. */
export function matchRule(command: string, rules: readonly PrefixRule[]): RuleMatch | undefined {
  if (rules.length === 0) return undefined
  const words = command.trim().replace(/\s+/g, " ").split(" ")
  let match: RuleMatch | undefined
  for (const rule of rules) {
    if (rule.prefix.length > words.length) continue
    if (!rule.prefix.every((word, index) => words[index] === word)) continue
    if (match && SEVERITY[rule.decision] <= SEVERITY[match.decision]) continue
    match = { decision: rule.decision, prefix: rule.prefix.join(" ") }
  }
  return match
}
