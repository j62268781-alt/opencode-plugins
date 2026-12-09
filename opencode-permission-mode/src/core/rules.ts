/**
 * Prefix rules, written in the shape of OpenCode's native permissions so one
 * mental model covers both: `{ action, resource, effect }`.
 *
 * `resource` is a command prefix, not a glob. Every word must match exactly and
 * the arguments after it are free. A trailing ` *` is how native permissions
 * spell "arguments may follow", and is accepted; any other `*` is refused,
 * because `git *` is exactly how a broad glob hides a guard. `action` defaults
 * to `shell` and may be omitted; `shell`, `bash` and `*` are accepted so a
 * native rule can be pasted unchanged.
 *
 * `effect` carries the plugin's decisions: `allow`, `prompt-user` or `forbid`.
 * `allow` is the only effect a user should normally write; the other two pin a
 * boundary without code changes. When several rules match, the most restrictive
 * wins. Destructive actions, protected writes and outside writes are decided
 * before an `allow` is consulted, so a rule can skip a review, never a guard.
 */

import { commandSegments } from "./shell/scripts.js"

export type RuleDecision = "allow" | "prompt-user" | "forbid"

export interface PrefixRule {
  readonly prefix: readonly string[]
  readonly decision: RuleDecision
}

const MAX_RULES = 100
const MAX_PREFIX = 6
const SHELL_SYNTAX = /[;|&<>`$(){}\n\r]/

/** The actions this table speaks for. Native rules for other actions are ignored. */
const SHELL_ACTIONS = new Set(["shell", "bash", "*"])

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
  const decision = value.effect
  if (decision !== "allow" && decision !== "prompt-user" && decision !== "forbid") return undefined
  // The action is redundant for a plugin that only gates the shell, but keeping
  // it means a native permission entry can be copied over verbatim.
  if (value.action !== undefined) {
    if (typeof value.action !== "string" || !SHELL_ACTIONS.has(value.action.toLowerCase())) return undefined
  }
  if (typeof value.resource !== "string") return undefined
  // `git push *` is native spelling for "arguments may follow"; the prefix
  // matcher already ignores them, so the trailing wildcard is stripped.
  const text = value.resource.trim().replace(/\s+/g, " ").replace(/\s+\*$/, "")
  if (!text) return undefined
  const prefix = text.split(" ")
  if (prefix.length === 0 || prefix.length > MAX_PREFIX) return undefined
  for (const word of prefix) {
    // A wildcard anywhere else, or shell syntax, is a pattern the prefix matcher
    // cannot honour; silently accepting it would trust more than it reads.
    if (!word || SHELL_SYNTAX.test(word) || word.includes("*")) return undefined
  }
  // A bare interpreter turns an allow rule into a wildcard.
  if (decision === "allow" && prefix.length === 1 && BARE_INTERPRETERS.has(executableName(prefix[0]!))) {
    return undefined
  }
  return { prefix, decision }
}

/** `autoMode.rules`, with unusable entries dropped. */
export function prefixRules(options: unknown): readonly PrefixRule[] {
  if (!isRecord(options)) return []
  const autoMode = isRecord(options.autoMode) ? options.autoMode : undefined
  const raw = autoMode?.rules
  if (!Array.isArray(raw)) return []
  const rules: PrefixRule[] = []
  for (const item of raw.slice(0, MAX_RULES)) {
    const rule = parseRule(item)
    if (rule) rules.push(rule)
  }
  return rules
}

export interface RuleMatch {
  readonly decision: RuleDecision
  readonly prefix: string
}

/** The most restrictive rule that applies to the line. */
export function matchRule(command: string, rules: readonly PrefixRule[]): RuleMatch | undefined {
  if (rules.length === 0) return undefined
  // A rule proves a *command*, not a line: every segment of a chain must begin
  // with the same prefix. A line the tokenizer cannot split but that still names
  // a chain operator outside quotes cannot be proven by an allow rule.
  const segments = commandSegments(command)
  const unsplittable = segments === undefined && hasUnquotedOperator(command)
  const commands = segments ?? [command]
  let match: RuleMatch | undefined
  for (const rule of rules) {
    const hits = commands.map((segment) => {
      const words = segment.trim().replace(/\s+/g, " ").split(" ")
      if (rule.prefix.length > words.length) return false
      return rule.prefix.every((word, index) => words[index] === word)
    })
    // An `allow` is only as strong as its weakest segment: it needs every segment
    // to match. A `forbid` or `prompt-user` states a boundary the line crosses,
    // so one matching segment is enough — a chain must not carry a command past
    // the rule that names it, and an unsplittable line can still cross it.
    const applies = rule.decision === "allow"
      ? !unsplittable && hits.length > 0 && hits.every(Boolean)
      : hits.some(Boolean)
    if (!applies) continue
    if (match && SEVERITY[rule.decision] <= SEVERITY[match.decision]) continue
    match = { decision: rule.decision, prefix: rule.prefix.join(" ") }
  }
  return match
}

/** `;`, `|` or `&` that is not inside a quoted span. */
function hasUnquotedOperator(command: string): boolean {
  let quote: string | undefined
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!
    if (quote) {
      if (char === "\\" && quote === '"') index++
      else if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === ";" || char === "|" || char === "&") return true
  }
  return false
}
