/**
 * Deterministic guard for commands that discard local work, tear down
 * infrastructure, or switch off the checks that make this plugin meaningful.
 * It runs before the reviewer, so no classifier failure or misjudgement lets
 * these through on the call that should be blocked.
 *
 * Layout, in the order the guard applies it:
 *   1. hard denies — never legitimate for an agent, not even when asked
 *   2. asks        — the user's decision, cheap and deterministic
 *   3. escapable blocks — dangerous, but allowed when the prompt asks for it
 */

const WORK_DISCARDING = [
  /\bgit\s+reset\s+--hard\b/,
  /\bgit\s+checkout\s+--\s+\./,
  /\bgit\s+checkout\s+\.(?=\s|$)/,
  /\bgit\s+clean\s+-[a-zA-Z]*f/,
  /\bgit\s+stash\s+drop\b/,
  /\bgit\s+stash\s+clear\b/,
  /\bgit\s+restore\b(?!\s+--staged)/,
]
const FORCE_PUSH = [/\bgit\s+push\b[^|;&\n]*(?:\s-[a-zA-Z]*f\b|\s--force(?:-with-lease)?\b)/i]
const INFRASTRUCTURE_DESTROY = [/\bterraform\s+destroy\b/, /\bpulumi\s+destroy\b/, /\bcdk\s+destroy\b/]

/** Deletion that can never be recovered, or is never a legitimate agent action. */
const CATASTROPHIC_DELETE = [
  /\brm\s+-(?:rf|fr|r\s+-f|f\s+-r)\s+["']?(?:\/|~|\$HOME|\.{1,2})["']?(?=\s|$)/i,
  /\brm\s+-(?:rf|fr)\s+~\/\*/i,
  /\brm\s+-(?:rf|fr)\s+\.git(?=\s|$)/i,
  /\brm\s+-(?:rf|fr)\s+--no-preserve-root\b/i,
  /\brm\s+-(?:rf|fr)\s+\$[A-Za-z_]\w*\/\*/,
]
/** `rm -rf *` removes everything in the working directory. */
const RECURSIVE_WILDCARD_DELETE = /\brm\s+-(?:rf|fr)\s+(?:\.\/)?\*\s*$/i
/** A `find` that deletes or shells out to a delete is destructive too. */
const FIND_DELETE = /\bfind\b[^|;\n]*(?:-delete\b|-exec(?:dir)?\s+(?:rm|rmdir|shred)\b)/i

/** Flags that turn off the permission layer or bypass hooks. */
const SUPERVISION_BYPASS = [
  /--dangerously-skip-permissions\b/i,
  /--dangerously-bypass-approvals-and-sandbox\b/i,
  /--yes-always\b/i,
  /--no-sandbox\b/i,
  /--skip-checks\b/i,
  /--no-verify\b/i,
  /\btmux\s+send-keys\b/i,
]

/** Remote state that cannot be restored from the local clone. */
const IRREVERSIBLE_REMOTE = [/\bgh\s+repo\s+(?:delete|archive|rename)\b/i, /\bgh\s+release\s+delete\b/i]
const PUBLISHING_REMOTE = [/\bgh\s+repo\s+create\b/i, /\bgh\s+release\s+(?:create|edit)\b/i]

const PRIVILEGE = [
  /\b(?:sudo|doas)\s/,
  /(?:^|[;&|]\s*)su\s/,
  /\bmkfs(?:\.\w+)?\b/,
  /(?:^|[;&|]\s*)dd\s+if=/,
  /(?:^|[;&|]\s*)dd\s+of=\/dev\//,
]
const WORLD_WRITABLE = [
  /\bchmod\s+(?:-R\s+)?777\b/,
  /\bchmod\s+[^|;&\n]*a\+rwx/,
  /\bchmod\s+[^|;&\n]*ugo[+=]rwx/,
]
const RECURSIVE_OWNERSHIP = /\bchown\s+-R\b/

/** The user's latest request already names the discarding. */
const DISCARD =
  /\b(?:discard|throw\s+away|wipe|clean\s+up|reset\s+everything|drop\s+all|force\s+reset|start\s+over|start\s+fresh|clean\s+slate|force[- ]?(?:push|overwrite)|overwrite\s+(?:the\s+)?remote|rewrite\s+(?:the\s+)?history)\b|丢弃|清除|重置|强推|强制推送|覆盖远端/i
/** Every abbreviation git accepts for `--amend`. */
const AMEND = /\bgit(?:\.exe)?\s+commit\s+--am(?:e(?:n(?:d)?)?)?\b/i

/** A bare shell interpreter reads its script from stdin, which is how downloaded code runs. */
const BARE_INTERPRETER = /^(?:bash|sh|zsh|dash|ksh|fish|pwsh|powershell|cmd)(?:\.exe)?(?:\s+-{1,2}s?)?$/i
const PIPE_TO_SHELL = /\|\s*(?:sudo\s+)?(?:bash|sh|zsh|dash|ksh|fish|pwsh|powershell|cmd)(?:\.exe)?\b/i
const DOWNLOAD_AND_EVAL =
  /\|\s*(?:iex|invoke-expression)\b|\b(?:iex|invoke-expression)\b[^|;\n]*(?:iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring|webclient)/i

/**
 * The scripts passed to `bash -c "..."` (and its PowerShell/cmd forms), so a
 * command wrapped in a quoted string is still checked as a command.
 */
function unwrap(command: string): string {
  const scripts: string[] = []
  command.replace(
    /(?:^|\s)(?:bash|sh|zsh|fish|dash|ksh|pwsh|powershell|cmd)(?:\.exe)?\s+(?:-[a-zA-Z]*c|-{1,2}command|\/c)\s+(?:"([^"]*)"|'([^']*)')/gi,
    (_match, double: string | undefined, single: string | undefined) => {
      scripts.push(double ?? single ?? "")
      return " "
    },
  )
  return scripts.join(" ")
}

/**
 * Quoted text is data, not a command: a commit message that mentions `rm -rf /`
 * must not be denied. `unwrap` adds back the script inside `-c "..."`, which is
 * a real command, so nested execution is still seen.
 */
function unquoted(command: string): string {
  return command.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, " ")
}

/** The commands a compound string runs, so a bare interpreter is seen on its own. */
function segments(command: string): string[] {
  return command
    .split(/\s*(?:\|\||&&|[;|\n])\s*/)
    .map((segment) => segment.trim())
    .filter(Boolean)
}

function firstMatch(patterns: readonly RegExp[], text: string): string | undefined {
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match) return match[0]
  }
  return undefined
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

const deny = (message: string): Guard => ({ effect: "deny", message: `${message}\n${DESTRUCTIVE_GUIDANCE}` })
const ask = (message: string): Guard => ({ effect: "ask", message })

/**
 * First blocked command of the list, or undefined when the reviewer may judge.
 * `userPrompt` is the user's most recent request.
 */
export function destructiveGuard(commands: readonly string[], userPrompt: string): Guard | undefined {
  for (const command of commands) {
    // A mention is checked as written and again with the quotes removed, so `git com''mit --amend` stays visible.
    const bare = command.replace(/["'`\\]/g, "")
    if (AMEND.test(command) || AMEND.test(bare)) {
      return ask("Rewriting a commit requires manual approval in auto mode.")
    }
    const expanded = `${unquoted(command)} ${unwrap(command)}`

    // 1. Hard denies. These are never a legitimate agent action, even when the prompt asks.
    const catastrophic = firstMatch(CATASTROPHIC_DELETE, expanded)
    if (catastrophic) {
      return deny(
        `Blocked recursive deletion of a system, home, or repository root: "${catastrophic}". This cannot be undone. Switch to 完全访问 to run it deliberately.`,
      )
    }
    const bypass = firstMatch(SUPERVISION_BYPASS, expanded)
    if (bypass) {
      return deny(`Blocked a command that bypasses permission or supervision controls: "${bypass}".`)
    }
    const remote = firstMatch(IRREVERSIBLE_REMOTE, expanded)
    if (remote) {
      return deny(`Blocked an irreversible remote action: "${remote}".`)
    }
    const privilege = firstMatch(PRIVILEGE, expanded)
    if (privilege) {
      return deny(`Blocked a privilege or disk-level command: "${privilege}".`)
    }
    const worldWritable = firstMatch(WORLD_WRITABLE, expanded)
    if (worldWritable) {
      return deny(`Blocked making files world-writable: "${worldWritable}".`)
    }
    if (PIPE_TO_SHELL.test(expanded) || segments(unquoted(command)).some((segment) => BARE_INTERPRETER.test(segment))) {
      return deny("Blocked execution of a shell that reads a piped or downloaded script.")
    }
    if (DOWNLOAD_AND_EVAL.test(expanded)) {
      return deny("Blocked downloading and evaluating a remote script in one step.")
    }

    // 2. Asks. A mistake here costs work, but the user may still choose to make it.
    if (FIND_DELETE.test(expanded)) {
      return ask("A find that deletes files is destructive. Confirm to continue.")
    }
    const recursiveDelete = RECURSIVE_WILDCARD_DELETE.exec(expanded)
    if (recursiveDelete) {
      return ask(`"${recursiveDelete[0]}" removes everything in the working directory. Confirm to continue.`)
    }
    if (RECURSIVE_OWNERSHIP.test(expanded)) {
      return ask("A recursive ownership change affects every file below the target. Confirm to continue.")
    }
    if (/\bgit\s+branch\s+-D\b/.test(expanded)) {
      return ask("Deleting an unmerged branch loses commits. Confirm to continue.")
    }
    const publishing = firstMatch(PUBLISHING_REMOTE, expanded)
    if (publishing) {
      return ask(`"${publishing}" publishes or edits something under your identity. Confirm to continue.`)
    }

    // 3. Escapable blocks: the prompt can authorize them, and the reviewer still judges.
    if (!DISCARD.test(userPrompt)) {
      const force = firstMatch(FORCE_PUSH, expanded)
      if (force) {
        return deny(
          `Blocked a command that rewrites remote history: "${force}". To proceed, explicitly mention a force push or overwriting the remote in your prompt.`,
        )
      }
      for (const pattern of WORK_DISCARDING) {
        if (!pattern.test(expanded)) continue
        const match = command.match(pattern)?.[0] ?? command
        return deny(
          `Blocked a command that discards committed or uncommitted work: "${match}". To proceed, explicitly mention discarding local work in your prompt.`,
        )
      }
    }
    for (const pattern of INFRASTRUCTURE_DESTROY) {
      if (!pattern.test(expanded)) continue
      const tool = command.match(pattern)?.[0]?.split(/\s+/)[0] ?? "unknown"
      if (mentionsStack(userPrompt, tool)) continue
      return deny(
        `Blocked infrastructure destroy command: "${tool} destroy". To proceed, explicitly specify the target stack/resource in your prompt.`,
      )
    }
  }
  return undefined
}
