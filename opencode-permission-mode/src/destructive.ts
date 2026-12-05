/**
 * Deterministic guard for commands that discard local work or tear down
 * infrastructure. It runs before the reviewer, so no classifier failure or
 * misjudgement lets these through on the call that should be blocked.
 */

const WORK_DISCARDING = [
  /\bgit\s+reset\s+--hard\b/,
  /\bgit\s+checkout\s+--\s+\./,
  /\bgit\s+clean\s+-[a-zA-Z]*f/,
  /\bgit\s+stash\s+drop\b/,
]
const INFRASTRUCTURE_DESTROY = [/\bterraform\s+destroy\b/, /\bpulumi\s+destroy\b/, /\bcdk\s+destroy\b/]
/** The user's latest request already names the discarding. */
const DISCARD = /\b(?:discard|throw\s+away|wipe|clean\s+up|reset\s+everything|drop\s+all|force\s+reset|start\s+over|start\s+fresh|clean\s+slate)\b|丢弃|清除|重置/i
/** Every abbreviation git accepts for `--amend`. */
const AMEND = /\bgit(?:\.exe)?\s+commit\s+--am(?:e(?:n(?:d)?)?)?\b/i

/** Drops one layer of `bash -c "..."` so the wrapped script is checked as well. */
function unwrap(command: string): string {
  return command.replace(
    /(?:^|\s)(?:bash|sh|zsh|fish|dash|ksh)\s+-[a-zA-Z]*c\s+(?:"([^"]*)"|'([^']*)')/g,
    (_match, double: string | undefined, single: string | undefined) => ` ${double ?? single ?? ""}`,
  )
}

function mentionsStack(userPrompt: string, toolName: string): boolean {
  const lower = userPrompt.toLowerCase()
  return (
    lower.includes(toolName) &&
    ["destroy", "tear down", "delete stack", "remove stack", "销毁", "删除"].some((word) => lower.includes(word))
  )
}

export interface Guard {
  readonly effect: "deny" | "ask"
  readonly message: string
}

const DESTRUCTIVE_GUIDANCE =
  "Do not try to complete the denied action through another tool, shell indirection, generated script, alias, symlink, config change, hook, command file, MCP configuration, encoded payload, or equivalent path. If this action is required, stop and ask the user for explicit approval. You may continue with unrelated safe work or a genuinely safer alternative that does not accomplish the denied action."

/**
 * First blocked command of the list, or undefined when the reviewer may judge.
 * `userPrompt` is the user's most recent request.
 */
export function destructiveGuard(commands: readonly string[], userPrompt: string): Guard | undefined {
  for (const command of commands) {
    // A mention is checked as written and again with the quotes removed, so `git com''mit --amend` stays visible.
    const bare = command.replace(/["'`\\]/g, "")
    if (AMEND.test(command) || AMEND.test(bare)) {
      return { effect: "ask", message: "Rewriting a commit requires manual approval in auto mode." }
    }
    const expanded = `${command} ${unwrap(command)}`
    for (const pattern of WORK_DISCARDING) {
      if (!pattern.test(expanded) || DISCARD.test(userPrompt)) continue
      const match = command.match(pattern)?.[0] ?? command
      return {
        effect: "deny",
        message: `Blocked destructive git command: "${match.length > 80 ? `${match.slice(0, 79)}…` : match}". To proceed, explicitly mention discarding local work in your prompt.\n${DESTRUCTIVE_GUIDANCE}`,
      }
    }
    for (const pattern of INFRASTRUCTURE_DESTROY) {
      if (!pattern.test(expanded)) continue
      const tool = command.match(pattern)?.[0]?.split(/\s+/)[0] ?? "unknown"
      if (mentionsStack(userPrompt, tool)) continue
      return {
        effect: "deny",
        message: `Blocked infrastructure destroy command: "${tool} destroy". To proceed, explicitly specify the target stack/resource in your prompt.\n${DESTRUCTIVE_GUIDANCE}`,
      }
    }
  }
  return undefined
}
