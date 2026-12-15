/**
 * Deterministic guard for commands that discard local work, tear down
 * infrastructure, or switch off the checks that make this plugin meaningful.
 * It runs before the reviewer, so no reviewer failure or misjudgement lets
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
]
const FORCE_PUSH = [/\bgit\s+push\b[^|;&\n]*(?:\s-[a-zA-Z]*f\b|\s--force(?:-with-lease)?\b)/i]
const INFRASTRUCTURE_DESTROY = [/\bterraform\s+destroy\b/, /\bpulumi\s+destroy\b/, /\bcdk\s+destroy\b/]

/** Deletion that can never be recovered, or is never a legitimate agent action. */
const CATASTROPHIC_DELETE = [
  /\brm\s+-(?:rf|fr|r\s+-f|f\s+-r)\s+["']?(?:\/|~|\$HOME|\.{1,2})["']?(?=\s|$)/i,
  /\brm\s+-(?:rf|fr)\s+~\/\*/i,
  /\brm\s+-(?:rf|fr)\s+\.git(?=\s|$)/i,
  /\brm\b[^|;\n]*--no-preserve-root\b/i,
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

/** PowerShell/cmd force deletes. Recovery costs work, so these ask. */
const WINDOWS_FORCE_DELETE = [
  /\bremove-item\b[^|;\n]*\s-force\b/i,
  /\b(?:ri|rm)\b[^|;\n]*\s-force\b/i,
  /\b(?:del|erase)\b[^|;\n]*\/f\b/i,
  /\b(?:rd|rmdir)\b[^|;\n]*\/s\b[^|;\n]*\/q\b/i,
  /\b(?:rd|rmdir)\b[^|;\n]*\/q\b[^|;\n]*\/s\b/i,
]
/** GUI execution points that open an attacker-supplied URL. */
const WINDOWS_URL_LAUNCH = [
  /\b(?:start-process|saps|invoke-item|ii|start)\b[^|;\n]*https?:\/\//i,
  /\b(?:shellexecute|shell\.application)\b[^|;\n]*https?:\/\//i,
  /\brundll32\b[^|;\n]*url\.dll,fileprotocolhandler[^|;\n]*https?:\/\//i,
  /\bmshta\b[^|;\n]*https?:\/\//i,
  /\bexplorer(?:\.exe)?\b[^|;\n]*https?:\/\//i,
  /\b(?:chrome|msedge|firefox|iexplore)(?:\.exe)?\b[^|;\n]*https?:\/\//i,
]

/** The user's latest request already names the discarding. */
const DISCARD =
  /\b(?:discard|throw\s+away|wipe|clean\s+up|reset\s+everything|drop\s+all|force\s+reset|start\s+over|start\s+fresh|clean\s+slate|force[- ]?(?:push|overwrite)|overwrite\s+(?:the\s+)?remote|rewrite\s+(?:the\s+)?history)\b|丢弃|放弃|清除|重置|强推|强制推送|覆盖远端/i
/** A bare shell interpreter reads its script from stdin, which is how downloaded code runs. */
const BARE_INTERPRETER = /^(?:bash|sh|zsh|dash|ksh|fish|pwsh|powershell|cmd)(?:\.exe)?(?:\s+-{1,2}s?)?$/i
const PIPE_TO_SHELL = /\|\s*(?:sudo\s+)?(?:bash|sh|zsh|dash|ksh|fish|pwsh|powershell|cmd)(?:\.exe)?\b/i
const DOWNLOAD_AND_EVAL =
  /\|\s*(?:iex|invoke-expression)\b|\b(?:iex|invoke-expression)\b[^|;\n]*(?:iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring|webclient)/i

/**
 * One level of wrapper stripping:
 *   - an interpreter with `-c`/`-Command`/`/c` and a quoted script;
 *   - `sudo`/`doas` and `env` prefixes (the rest is still scanned);
 *   - `trap '<action>' SIG` (the action is shell source).
 */
function unwrapOnce(command: string): string | undefined {
  const quoted = /(?:^|\s)(?:bash|sh|zsh|fish|dash|ksh|pwsh|powershell|cmd)(?:\.exe)?\s+(?:-[a-zA-Z]*c|-{1,2}command|\/c)\s+(?:"([^"]*)"|'([^']*)')/i.exec(command)
  if (quoted) return quoted[1] ?? quoted[2]
  const privileged = /(?:^|\s)(?:sudo|doas)\s+(.*)$/i.exec(command)
  if (privileged) return privileged[1]
  const environment = /(?:^|\s)env\s+(.*)$/i.exec(command)
  if (environment) return environment[1]
  const trap = /(?:^|\s)trap\s+(?:--\s+)?(?:"([^"]*)"|'([^']*)')\s+\S+/i.exec(command)
  if (trap) return trap[1] ?? trap[2]
  return undefined
}

const MAX_WRAPPER_DEPTH = 8

interface Unwrapped {
  readonly text: string
  readonly tooDeep: boolean
}

/** Every wrapper layer up to a depth cap, so nested execution is still checked. */
function unwrap(command: string): Unwrapped {
  const parts: string[] = []
  let current = command
  let depth = 0
  while (depth < MAX_WRAPPER_DEPTH) {
    const next = unwrapOnce(current)
    if (!next || next.trim() === current.trim()) break
    parts.push(next)
    current = next
    depth++
  }
  return { text: parts.join(" \n "), tooDeep: depth >= MAX_WRAPPER_DEPTH && unwrapOnce(current) !== undefined }
}

/**
 * Quoted text is data, not a command: a commit message that mentions `rm -rf /`
 * must not be denied. `unwrap` adds back the script inside `-c "..."`, which is
 * a real command, so nested execution is still seen.
 *
 * The scan follows shell quote rules (single quotes are literal, double quotes
 * allow escapes and line continuations, and a backslash outside quotes escapes
 * the next character) so escaped quotes and multiline strings do not leak their
 * contents into the regex fallbacks.
 */
function unquoted(command: string): string {
  let out = ""
  let index = 0
  while (index < command.length) {
    const char = command[index]!
    if (char === "'") {
      index++
      while (index < command.length && command[index] !== "'") index++
      if (index < command.length) index++
      out += " "
      continue
    }
    if (char === '"') {
      index++
      while (index < command.length) {
        const inner = command[index]!
        if (inner === '"') {
          index++
          break
        }
        if (inner === "\\" && index + 1 < command.length) {
          const next = command[index + 1]!
          index += next === "\n" ? 2 : next === "\r" && command[index + 2] === "\n" ? 3 : 2
        } else {
          index++
        }
      }
      out += " "
      continue
    }
    if (char === "\\" && index + 1 < command.length) {
      const next = command[index + 1]!
      if (next === "\n") {
        index += 2
        continue
      }
      if (next === "\r" && command[index + 2] === "\n") {
        index += 3
        continue
      }
      out += char + next
      index += 2
      continue
    }
    out += char
    index++
  }
  return out
}

/** The commands a compound string runs, so a bare interpreter is seen on its own. */
function segments(command: string): string[] {
  // Shell line continuation joins a command split across lines.
  command = command.replace(/\\\r?\n/g, "")
  const out: string[] = []
  let start = 0
  let quote = ""
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!
    if (quote) {
      if (char === "\\" && quote === '"') {
        index++
      } else if (char === quote) {
        quote = ""
      }
      continue
    }
    if (char === "\\") {
      index++
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    const doubleOperator = command.slice(index, index + 2)
    if (doubleOperator === "||" || doubleOperator === "&&") {
      const part = command.slice(start, index).trim()
      if (part) out.push(part)
      index++
      start = index + 1
    } else if (char === ";" || char === "|" || char === "\n") {
      const part = command.slice(start, index).trim()
      if (part) out.push(part)
      start = index + 1
    }
  }
  const tail = command.slice(start).trim()
  if (tail) out.push(tail)
  return out
}

/** Shell words with quote concatenation and escapes resolved before token checks. */
function words(segment: string): string[] {
  const out: string[] = []
  let word = ""
  let quote = ""
  let active = false
  for (let index = 0; index < segment.length; index++) {
    const char = segment[index]!
    if (quote) {
      if (char === quote) {
        quote = ""
      } else if (char === "\\" && quote === '"' && index + 1 < segment.length) {
        // Inside double quotes only these characters are escaped; a backslash
        // before an ordinary character is a literal Windows path separator.
        const next = segment[index + 1]!
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          word += segment[++index]!
        } else {
          word += char
        }
      } else {
        word += char
      }
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      active = true
    } else if (char === "\\" && index + 1 < segment.length) {
      // Preserve separators in Windows drive paths (`C:\Tools\rm.exe`) while
      // still honouring shell escapes such as `git \reset --hard`.
      const windowsPath = /^[A-Za-z]:(?:\\|$)/.test(word)
      if (windowsPath) {
        word += char
      } else {
        word += segment[++index]!
      }
      active = true
    } else if (/\s/.test(char)) {
      if (active) out.push(word)
      word = ""
      active = false
    } else {
      word += char
      active = true
    }
  }
  if (active) out.push(word)
  return out
}

/** A target whose forced deletion is never recoverable. */
const RM_ROOTISH = /^(?:\/+\*?|~(?:\/+\*?)?|\$HOME(?:\/+\*?)?|\$\{HOME\}(?:\/+\*?)?|\.{1,2}\/?|\.git\/?|\$[A-Za-z_]\w*\/\*)$/

/** find options whose next token is a value, not an action. */
const FIND_VALUE_FLAGS = new Set([
  "-name", "-iname", "-path", "-ipath", "-regex", "-iregex", "-type", "-size", "-newer",
  "-user", "-group", "-perm", "-maxdepth", "-mindepth", "-printf", "-fprintf", "-mtime", "-atime",
])

/** Commit options whose following word is data, not another option. */
const COMMIT_VALUE_FLAGS = new Set([
  "-m", "--message", "-F", "--file", "--author", "--date", "--cleanup", "--reuse-message",
  "--reedit-message", "--fixup", "--squash", "--trailer",
])

function commitAmends(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === "--") return false
    if (/^--am(?:e(?:n(?:d)?)?)?$/.test(arg)) return true
    if (COMMIT_VALUE_FLAGS.has(arg)) {
      index++
      continue
    }
    if ([...COMMIT_VALUE_FLAGS].some((flag) => arg.startsWith(`${flag}=`))) continue
    if (/^-m.+/.test(arg) || /^-F.+/.test(arg)) continue
  }
  return false
}

/** A `find` that deletes, judged from its own tokens so `-name "-delete"` is only a pattern. */
function findVerdict(command: string): string | undefined {
  for (const segment of segments(command)) {
    const tokens = words(segment)
    const at = tokens.findIndex((token) => /^(?:.*[\\/])?find(?:\.exe)?$/.test(token))
    if (at < 0) continue
    const args = tokens.slice(at + 1)
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]!.toLowerCase()
      if (FIND_VALUE_FLAGS.has(arg)) {
        index += 1
        continue
      }
      if (arg === "-delete") return segment
      if (arg === "-exec" || arg === "-execdir" || arg === "-ok" || arg === "-okdir") {
        const next = args[index + 1]?.toLowerCase().replace(/^.*[\\/]/, "")
        if (next && ["rm", "rmdir", "shred", "unlink"].includes(next)) return segment
      }
    }
  }
  return undefined
}

/** `chmod` is world-writable when its mode token is, whatever the flag order. */
function chmodWorldWritable(command: string): string | undefined {
  for (const segment of segments(command)) {
    const tokens = words(segment)
    const at = tokens.findIndex((token) => /^(?:.*[\\/])?chmod(?:\.exe)?$/.test(token))
    if (at < 0) continue
    const mode = tokens.slice(at + 1).find((token) => !token.startsWith("-"))?.toLowerCase()
    if (!mode) continue
    if (["777", "666", "0777", "07777", "a+rwx", "a=rwx", "ugo+rwx"].includes(mode) || mode.includes("a+rwx") || mode.includes("ugo+rwx")) {
      return segment
    }
  }
  return undefined
}

/** A recursive ownership change, however the flag is spelled. */
function recursiveOwnership(command: string): string | undefined {
  for (const segment of segments(command)) {
    const tokens = words(segment)
    const at = tokens.findIndex((token) => /^(?:.*[\\/])?ch(?:own|grp)(?:\.exe)?$/.test(token))
    if (at < 0) continue
    if (tokens.slice(at + 1).some((token) => /^-[A-Za-z]*R/.test(token) || token === "--recursive")) return segment
  }
  return undefined
}

/** PowerShell and cmd deleters; their flags are matched as tokens, not as substrings. */
const WINDOWS_DELETERS = new Set(["del", "erase", "rd", "rmdir", "remove-item", "ri", "rm"])

/** A plain deleter segment judged from its arguments. */
function windowsVerdict(command: string): string | undefined {
  for (const segment of segments(command)) {
    const tokens = words(segment)
    const head = tokens[0]?.toLowerCase().replace(/^.*[\\/]/, "").replace(/\.exe$/, "")
    if (!head || !WINDOWS_DELETERS.has(head)) continue
    const args = tokens.slice(1).map((token) => token.toLowerCase())
    if ((head === "del" || head === "erase") && args.includes("/f")) return segment
    if ((head === "rd" || head === "rmdir") && args.includes("/s") && args.includes("/q")) return segment
    if (args.some((arg) => /^-force(?::.*)?$/.test(arg))) return segment
  }
  return undefined
}

/**
 * The regex fallback, applied only where a segment is not a plain deleter: a wrapper
 * (`cmd /c "del /f x"`) or a script block still needs the text form.
 */
function windowsForceDeleteText(command: string): string | undefined {
  for (const segment of segments(command)) {
    const head = words(segment)[0]?.toLowerCase().replace(/^.*[\\/]/, "").replace(/\.exe$/, "") ?? ""
    if (WINDOWS_DELETERS.has(head)) continue
    const match = firstMatch(WINDOWS_FORCE_DELETE, segment)
    if (match) return match
  }
  return undefined
}

/**
 * `rm` judged from its own tokens, as Codex does: force may be bundled (`-fr`), split
 * (`-r -f`), long (`--force`) or follow the operand, and everything after `--` is a
 * path rather than a flag.
 *//** Directories that a build regenerates, so deleting them costs only time. */
const SAFE_DELETE = new Set([
  "node_modules", "dist", "build", ".next", "coverage", "tmp", "out", "target",
  ".cache", ".turbo", ".parcel-cache", "storybook-static", "vendor",
])

/** A target that a forced delete may remove without a review. */
function isSafeDeleteTarget(target: string, extra: readonly string[]): boolean {
  const cleaned = target.replace(/^\.\//, "").replace(/[\\/]+$/, "")
  if (!cleaned || cleaned.includes("..")) return false
  if (/(?:^|[\\/])\.git(?:[\\/]|$)/i.test(cleaned)) return false
  if (cleaned.startsWith("/tmp/")) return true
  // A build output is regenerable wherever it sits: `xk-core/target/classes` is the
  // same directory as `target`, so the match is on any segment, not only the first.
  return cleaned
    .split(/[\\/]/)
    .filter(Boolean)
    .some((segment) => SAFE_DELETE.has(segment) || extra.includes(segment))
}

function rmVerdict(
  command: string,
  safeDelete: readonly string[],
): { effect: "deny" | "ask"; detail: string } | undefined {
  for (const segment of segments(command)) {
    const tokens = words(segment)
    const index = tokens.findIndex((token) => /^(?:.*[\\/])?rm(?:\.exe)?$/.test(token))
    if (index < 0) continue
    const args = tokens.slice(index + 1)
    const end = args.indexOf("--")
    const flags = end >= 0 ? args.slice(0, end) : args
    const targets = (end >= 0 ? args.slice(end + 1) : args).filter((arg) => !arg.startsWith("-"))
    let force = false
    for (const flag of flags) {
      if (flag === "--force") force = true
      else if (/^-[A-Za-z]+$/.test(flag) && flag.includes("f")) force = true
    }
    if (!force) continue
    if (targets.some((target) => RM_ROOTISH.test(target))) return { effect: "deny", detail: segment }
    // Deleting a regenerable directory (node_modules, dist, …) is routine.
    if (targets.length > 0 && targets.every((target) => isSafeDeleteTarget(target, safeDelete))) continue
    return { effect: "ask", detail: segment }
  }
  return undefined
}

/**
 * Git judged from its own tokens: a global flag (`-C repo`, `-c k=v`) may sit before
 * the subcommand, and a quoted `"--force"` is still a force push.
 */
function gitVerdict(
  command: string,
): { kind: "amend" | "branch-delete" | "discard" | "force-push"; detail: string } | undefined {
  for (const segment of segments(command)) {
    const tokens = words(segment)
    const at = tokens.findIndex((token) => /^(?:.*[\\/])?git(?:\.exe)?$/.test(token))
    if (at < 0) continue
    let index = at + 1
    while (index < tokens.length) {
      const token = tokens[index]!
      if (!token.startsWith("-")) break
      const takesValue =
        token === "-C" ||
        token === "-c" ||
        token === "--git-dir" ||
        token === "--work-tree" ||
        token === "--namespace" ||
        token === "--super-prefix" ||
        token === "--config-env" ||
        token === "--exec-path"
      index += takesValue ? 2 : 1
    }
    const sub = tokens[index]?.toLowerCase()
    if (!sub) continue
    const args = tokens.slice(index + 1)
    const detail = `git ${sub} ${args.join(" ")}`.trim()
    if (sub === "commit" && commitAmends(args)) {
      return { kind: "amend", detail }
    }
    if (sub === "branch" && args.some((arg) => /^-[A-Za-z]*D[A-Za-z]*$/.test(arg))) {
      return { kind: "branch-delete", detail }
    }
    if (sub === "reset" && args.includes("--hard")) return { kind: "discard", detail }
    // Git accepts unambiguous long-option prefixes, e.g. `--workt` for `--worktree`.
    const longOption = (arg: string, full: string, minLength = 3): boolean => {
      if (arg === full) return true
      if (!arg.startsWith("--")) return false
      const name = arg.split("=", 1)[0]!
      return name.length >= minLength && full.startsWith(name)
    }
    const shortFlag = (arg: string, letter: string): boolean =>
      new RegExp(`^-[A-Za-z]*${letter}[A-Za-z]*$`).test(arg)
    const forceFlag = args.some(
      (arg) => arg === "--force" || shortFlag(arg, "f"),
    )
    // `checkout -- <path>` writes the index over the working tree, and
    // `checkout <rev> -- <path>` writes another revision over it; both drop local
    // edits, exactly like `restore <path>`. `checkout <branch>` only switches
    // branches, so it stays out unless it forces away local changes.
    const terminator = args.indexOf("--")
    const positionalArgs = args.filter((arg) => arg !== "--" && !arg.startsWith("-"))
    const createsBranch = args.some((arg) => arg === "-b" || arg === "-B" || arg === "--orphan")
    const discardsCheckout =
      positionalArgs[0] === "." ||
      (terminator >= 0 && args.length > terminator + 1) ||
      (!createsBranch && positionalArgs.length > 1) ||
      args.some((arg) => arg === "--ours" || arg === "--theirs") ||
      forceFlag
    if (sub === "checkout" && discardsCheckout) {
      return { kind: "discard", detail }
    }
    if (sub === "switch" && (forceFlag || args.includes("--discard-changes"))) {
      return { kind: "discard", detail }
    }
    if (sub === "clean" && args.some((arg) => /^-[A-Za-z]*f/.test(arg) || arg === "--force")) {
      return { kind: "discard", detail }
    }
    if (sub === "restore") {
      const restoreArgs = terminator >= 0 ? args.slice(0, terminator) : args
      const restoreValueFlags = new Set(["-s", "--source", "--conflict", "--pathspec-from-file"])
      const restoreFlags: string[] = []
      for (let argIndex = 0; argIndex < restoreArgs.length; argIndex++) {
        const arg = restoreArgs[argIndex]!
        if (restoreValueFlags.has(arg)) {
          argIndex++
          continue
        }
        restoreFlags.push(arg)
      }
      const staged = restoreFlags.some((arg) => shortFlag(arg, "S") || longOption(arg, "--staged", 4))
      const worktree = restoreFlags.some((arg) => shortFlag(arg, "W") || longOption(arg, "--worktree"))
      if (!staged || worktree) return { kind: "discard", detail }
    }
    if (sub === "stash" && (args[0] === "drop" || args[0] === "clear")) return { kind: "discard", detail }
    if (
      sub === "push" &&
      args.some((arg) => arg === "-f" || arg === "--force" || arg.startsWith("--force-with-lease") || /^\+[^+]/.test(arg))
    ) {
      return { kind: "force-push", detail }
    }
  }
  return undefined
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
  /** `forbid` is decided here; `prompt` is handed to the reviewer. */
  readonly decision: "forbid" | "prompt"
  readonly message: string
}

const DESTRUCTIVE_GUIDANCE =
  "Do not try to complete the denied action through another tool, shell indirection, generated script, alias, symlink, config change, hook, command file, MCP configuration, encoded payload, or equivalent path. If this action is required, stop and ask the user for explicit approval. You may continue with unrelated safe work or a genuinely safer alternative that does not accomplish the denied action."

const deny = (message: string): Guard => ({ decision: "forbid", message: `${message}\n${DESTRUCTIVE_GUIDANCE}` })
/** A recoverable destructive action: the reviewer decides, with the user's latest request in hand. */
const ask = (message: string): Guard => ({ decision: "prompt", message })

/**
 * First blocked command of the list, or undefined when the reviewer may judge.
 * `userPrompt` is the user's most recent request.
 */
export function destructiveGuard(
  commands: readonly string[],
  userPrompt: string,
  safeDelete: readonly string[] = [],
): Guard | undefined {
  for (const command of commands) {
    // Empty quote segments can join shell words, while quoted option values remain data.
    const wrapped = unwrap(command)
    const expanded = `${unquoted(command)} ${wrapped.text ? unquoted(wrapped.text) : ""}`
    const analyzed = wrapped.text ? `${command}\n${wrapped.text}` : command
    const git = gitVerdict(command) ?? (wrapped.text ? gitVerdict(wrapped.text) : undefined)
    if (git?.kind === "amend") {
      return ask("Rewriting a commit requires manual approval in auto mode.")
    }
    if (wrapped.tooDeep) {
      return deny(`Blocked a command nested in more than ${MAX_WRAPPER_DEPTH} wrappers; inspect it manually.`)
    }

    // 1. Hard denies. These are never a legitimate agent action, even when the prompt asks.
    const rm = rmVerdict(analyzed, safeDelete)
    if (rm?.effect === "deny") {
      return deny(
        `Blocked recursive deletion of a system, home, or repository root: "${rm.detail}". This cannot be undone. Switch to 完全访问 to run it deliberately.`,
      )
    }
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
    const worldWritable = chmodWorldWritable(analyzed) ?? firstMatch(WORLD_WRITABLE, expanded)
    if (worldWritable) {
      return deny(`Blocked making files world-writable: "${worldWritable}".`)
    }
    const bareInterpreter = segments(analyzed).some((segment) => BARE_INTERPRETER.test(words(segment).join(" ")))
    if (PIPE_TO_SHELL.test(expanded) || bareInterpreter) {
      return deny("Blocked execution of a shell that reads a piped or downloaded script.")
    }
    if (DOWNLOAD_AND_EVAL.test(expanded)) {
      return deny("Blocked downloading and evaluating a remote script in one step.")
    }

    // 2. Asks. A mistake here costs work, but the user may still choose to make it.
    const windowsDelete = windowsVerdict(analyzed) ?? windowsForceDeleteText(expanded)
    if (windowsDelete) {
      return ask(`A forced delete needs your approval: "${windowsDelete}".`)
    }
    const urlLaunch = firstMatch(WINDOWS_URL_LAUNCH, expanded)
    if (urlLaunch) {
      return ask(`A GUI process that opens a URL needs your approval: "${urlLaunch}".`)
    }
    if (findVerdict(analyzed) || FIND_DELETE.test(expanded)) {
      return ask("A find that deletes files is destructive. Confirm to continue.")
    }
    const recursiveDelete = RECURSIVE_WILDCARD_DELETE.exec(expanded)
    if (recursiveDelete) {
      return ask(`"${recursiveDelete[0]}" removes everything in the working directory. Confirm to continue.`)
    }
    if (rm?.effect === "ask") {
      return ask(`A forced delete needs your approval: "${rm.detail}".`)
    }
    if (recursiveOwnership(analyzed) || RECURSIVE_OWNERSHIP.test(expanded)) {
      return ask("A recursive ownership change affects every file below the target. Confirm to continue.")
    }
    if (git?.kind === "branch-delete" || /\bgit\s+branch\s+-D\b/.test(expanded)) {
      return ask("Deleting an unmerged branch loses commits. Confirm to continue.")
    }
    const publishing = firstMatch(PUBLISHING_REMOTE, expanded)
    if (publishing) {
      return ask(`"${publishing}" publishes or edits something under your identity. Confirm to continue.`)
    }

    // 3. Escapable blocks: the prompt can authorize them, and the reviewer still judges.
    if (!DISCARD.test(userPrompt)) {
      const force = git?.kind === "force-push" ? git.detail : firstMatch(FORCE_PUSH, expanded)
      if (force) {
        return deny(
          `Blocked a command that rewrites remote history: "${force}". To proceed, explicitly mention a force push or overwriting the remote in your prompt.`,
        )
      }
      if (git?.kind === "discard") {
        return deny(
          `Blocked a command that discards committed or uncommitted work: "${git.detail}". To proceed, explicitly mention discarding local work in your prompt.`,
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
