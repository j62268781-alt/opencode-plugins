import { isCredentialPath } from "../paths.js"
import { flagExecution } from "./flags.js"
import {
  blockStatements, literalTokens, parsedCommands, statementIsReadOnly, withoutBlocks, words,
} from "./tokens.js"
import { withoutHereStrings } from "./writes.js"

/** Commands that only read. PowerShell pipeline cmdlets appear under their full names. */
const READ_ONLY = new Set([
  "basename",
  "cat",
  "cd",
  "column",
  "cut",
  "df",
  "dir",
  "dirname",
  "du",
  "echo",
  "find",
  "grep",
  "head",
  "ls",
  "printf",
  "ps",
  "pwd",
  "rg",
  "ripgrep",
  "sleep",
  "sqlite3",
  "sort",
  "stat",
  "tail",
  "tree",
  "wc",
  "where",
  "which",
  "whoami",
  "write",
  // `sort` and `where` are GNU sort and where.exe in Bash and Sort-Object and Where-Object in PowerShell;
  // a script block for either needs braces, which never reach this list.
  "select",
  "get-alias",
  "get-childitem",
  "get-content",
  "get-culture",
  "get-date",
  "get-filehash",
  "get-help",
  "get-history",
  "get-host",
  "get-item",
  "get-itemproperty",
  "get-itempropertyvalue",
  "get-location",
  "get-member",
  "get-module",
  "get-process",
  "get-psdrive",
  "get-random",
  "get-command",
  "import-csv",
  "join-path",
  "measure-object",
  "out-default",
  "out-host",
  "out-null",
  "out-string",
  "resolve-path",
  "split-path",
  "test-path",
  "type",
  "convertfrom-csv",
  "convertfrom-json",
  "convertto-csv",
  "convertto-json",
  "format-custom",
  "format-hex",
  "format-list",
  "format-table",
  "format-wide",
  "group-object",
  "foreach-object",
  "select-object",
  "select-string",
  "sort-object",
  "where-object",
  "write-host",
  "write-output",
])

/** PowerShell short aliases, read-only only where PowerShell is the shell. */
const WINDOWS_ONLY = new Set(["gci", "gc", "gi", "gl", "gp", "gps", "gcm", "gm", "sls", "ft", "fl", "fw", "fc", "fhx", "measure", "group", "diff", "compare"])

/** Commands whose bare argument is a file to read. */
const READS_FILES = new Set([
  "basename",
  "cat",
  "column",
  "cut",
  "dir",
  "du",
  "gci",
  "gc",
  "get-childitem",
  "get-content",
  "get-filehash",
  "get-item",
  "get-itemproperty",
  "get-itempropertyvalue",
  "gi",
  "gp",
  "head",
  "ls",
  "sed",
  "select-string",
  "sls",
  "stat",
  "tail",
  "type",
  "wc",
])

/** Options of GNU sort and Sort-Object that write nothing. */
const SORT_OPTIONS = /^-(?:[bnrufhiVRcCMz]|k.+|t.+|Descending|Unique|Top|Bottom|Stable|CaseSensitive|Property|By|Culture)$/i

const GIT_WRITE_SUBCOMMAND = /^(?:add|am|checkout|cherry-pick|clean|clone|commit|fetch|gc|init|merge|mv|pull|push|rebase|reset|restore|revert|rm|stash|switch)$/
const GIT_READ_SUBCOMMAND = new Set(["blame", "branch", "cat-file", "diff", "grep", "log", "ls-files", "remote", "rev-parse", "show", "status", "describe"])
const GIT_REMOTE_WRITE = /^(?:add|remove|rm|rename|set-branches|set-head|set-url|update|prune)$/i
/** Options that hand work to a program configured elsewhere. */
const GIT_HELPER_OPTION = /^--(?:ext-diff|filters|show-signature|textconv|open-files-in-pager)(?:=|$)/
const BRANCH_WRITE_FLAG = /^(?:-[cCdDmMu](?:.|$)|--(?:delete|move|copy|set-upstream(?:-to)?|unset-upstream|create-reflog|edit-description)(?:=|$))/
const BRANCH_LIST_FLAG = /^(?:-[alr]|--(?:all|list|remotes|show-current|contains|no-contains|merged|no-merged|points-at))(?:=|$)/

function beforeTerminator(args: readonly string[]): string[] {
  const end = args.indexOf("--")
  return args.slice(0, end < 0 ? args.length : end)
}

function hasHelp(args: readonly string[]): boolean {
  return beforeTerminator(args).some((arg) => /^(?:--help|--version)$/i.test(arg))
}

function withoutOptionValues(args: readonly string[], valueOption: RegExp): string[] {
  const out: string[] = []
  for (let index = 0; index < args.length; index++) {
    out.push(args[index]!)
    if (valueOption.test(args[index]!)) index++
  }
  return out
}

function readOnlyGit(args: readonly string[]): boolean {
  // Global options sit before the subcommand. `-C` only moves the working
  // directory, so it can be skipped and the subcommand judged as usual; a
  // missing value proves nothing. `-c` and its aliases run a configured
  // program, and `--git-dir`/`--work-tree` decouple the paths in the line from
  // the repository they touch, so neither may pass the read-only gate.
  let first = 0
  for (;;) {
    const arg = args[first]
    // Nothing to run: a bare `git` prints its usage.
    if (arg === undefined) return args.length === 0
    if (arg === "--version" || arg === "--help") return args.length === 1
    if (arg === "-C" || (arg.startsWith("-C") && !arg.startsWith("--"))) {
      if (arg === "-C" && args[first + 1] === undefined) return false
      first += arg === "-C" ? 2 : 1
      continue
    }
    if (
      arg === "-c" ||
      arg === "--config" ||
      arg === "--config-env" ||
      arg === "--git-dir" ||
      arg === "--work-tree" ||
      arg === "--namespace" ||
      arg.startsWith("--config=") ||
      arg.startsWith("--config-env=") ||
      arg.startsWith("--git-dir=") ||
      arg.startsWith("--work-tree=") ||
      arg.startsWith("--namespace=") ||
      (arg.startsWith("-c") && !arg.startsWith("--"))
    ) {
      return false
    }
    if (arg.startsWith("-")) return false
    break
  }
  const subcommand = args[first]!.toLowerCase()
  const rest = args.slice(first + 1)
  const options = beforeTerminator(rest)
  const helper =
    options.some((arg) => GIT_HELPER_OPTION.test(arg)) ||
    (subcommand === "grep" && options.some((arg) => arg.startsWith("-O"))) ||
    (["log", "show"].includes(subcommand) && options.some((arg) => /%G[?GKFPST]/.test(arg)))
  if (GIT_WRITE_SUBCOMMAND.test(subcommand)) return false
  if (!GIT_READ_SUBCOMMAND.has(subcommand)) return false
  if (["blame", "diff", "log", "show"].includes(subcommand) && options.some((arg) => arg.startsWith("--output"))) return false
  if (subcommand !== "branch" && hasHelp(rest)) return false
  if (subcommand === "remote") {
    const action = rest.find((arg) => !arg.startsWith("-"))?.toLowerCase()
    if (!action) return !helper
    if (action === "show" || action === "get-url") return !helper && !rest.some((arg) => GIT_REMOTE_WRITE.test(arg))
    return false
  }
  if (subcommand === "branch") {
    const actions = withoutOptionValues(rest, /^--(?:format|sort)$/)
    if (hasHelp(actions) || actions.some((arg) => BRANCH_WRITE_FLAG.test(arg)) || actions.length !== rest.length) return false
    if (beforeTerminator(actions).some((arg) => BRANCH_LIST_FLAG.test(arg))) return true
    if (rest.some((arg) => !arg.startsWith("-"))) return false
    return rest.length === 0 && !rest.includes("--") && !helper
  }
  return !helper
}

function readOnlyFind(args: readonly string[]): boolean {
  return !args.some((arg) => {
    const lower = arg.toLowerCase()
    return ["-delete", "-exec", "-execdir", "-ok", "-okdir"].includes(lower) || ["-fls", "-fprint", "-fprintf"].some((prefix) => lower.startsWith(prefix))
  })
}

/**
 * A `sed` script that only prints and deletes. `e` runs a shell command, `w`/`W`
 * write a file, `r` reads one and `s`/`y` take a delimiter, so none of them appear
 * in the script set; `-i` turns every edit into a write and is refused.
 */
const SED_SCRIPT = /^[-0-9,;${} \t\npndgGhHxqQlLz]*$/

function readOnlySed(args: readonly string[]): boolean {
  const scripts: string[] = []
  let expectsScript = false
  let scriptSeen = false
  for (const arg of args) {
    if (expectsScript) {
      scripts.push(arg)
      expectsScript = false
      continue
    }
    if (arg === "-f" || arg === "--file" || arg.startsWith("--file=")) return false
    if (arg === "--in-place" || arg.startsWith("--in-place=")) return false
    if (arg === "-e" || arg === "--expression") {
      expectsScript = true
      scriptSeen = true
      continue
    }
    if (arg.startsWith("--expression=")) {
      scripts.push(arg.slice("--expression=".length))
      scriptSeen = true
      continue
    }
    if (/^--/.test(arg)) continue
    if (/^-[a-zA-Z]+$/.test(arg)) {
      // `-i` edits in place, and a cluster such as `-ni` carries it too.
      if (/i/.test(arg.slice(1))) return false
      continue
    }
    if (!scriptSeen) {
      scripts.push(arg)
      scriptSeen = true
    }
  }
  return scripts.length > 0 && scripts.every((script) => SED_SCRIPT.test(script))
}

/** Options that make a reading command run a program, follow a file, or wait for one. */
function hasSideEffect(root: string, options: readonly string[]): boolean {
  if (root === "find") return !readOnlyFind(options)
  if (root === "rg" || root === "ripgrep") return options.some((arg) => /^--pre/.test(arg) || /^--hostname-bin/.test(arg) || /^--search-zip/.test(arg) || (!arg.startsWith("--") && arg.includes("z")))
  if (root === "sort" || root === "sort-object") return !options.every((arg) => SORT_OPTIONS.test(arg))
  if (root === "tree") return options.some((arg) => /^--?o/i.test(arg))
  if (root === "tail") return options.some((arg) => /^--?f/i.test(arg))
  if (root === "cat" || root === "gc" || root === "type" || root === "get-content") return options.some((arg) => /^--?w/i.test(arg))
  return false
}

/** A path argument that names credentials; a bare name only counts for a command that reads files. */
function namesCredential(arg: string, readsFiles: boolean): boolean {
  if (arg.startsWith("-")) return arg.includes("=") && isCredentialPath(arg.slice(arg.lastIndexOf("=") + 1))
  if (/[/\\~]/.test(arg)) return isCredentialPath(arg)
  return readsFiles && isCredentialPath(arg)
}

/**
 * `sqlite3 -readonly db "select ..."` cannot change the database, but a dot-command
 * such as `.output file` still writes, so those are refused.
 */
const SQLITE_WRITING_COMMAND = /^\.(?:output|once|log|trace|backup|restore|save|open|shell|system|import|excel|csv)\b/i

function readOnlySqlite(args: readonly string[]): boolean {
  if (!args.some((arg) => /^(?:-readonly|--readonly)$/i.test(arg))) return false
  return !args.some((arg) => SQLITE_WRITING_COMMAND.test(arg))
}

export function isReadOnlyTokens(tokens: string[] | undefined): boolean {
  if (!tokens || tokens.length === 0) return false
  // A leading `//` or `\\` is a network share, which is a network request.
  if (tokens.some((token) => token.startsWith("//") || token.startsWith("\\\\"))) return false
  // The wrapper suffix does not change which program runs: `where.exe node`.
  const root = tokens[0]!.toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, "")
  const args = tokens.slice(1)
  if (root === "git") return readOnlyGit(args)
  // `sed` reads and prints unless it edits in place or runs something from the script.
  // It is not in the list below because the check needs the script, not just flags.
  if (root === "sed" && !readOnlySed(args)) return false
  // `sqlite3` is read-only only with `-readonly` and without a writing dot-command.
  if (root === "sqlite3" && !readOnlySqlite(args)) return false
  if (!READ_ONLY.has(root) && root !== "sed" && root !== "sqlite3" && !(process.platform === "win32" && WINDOWS_ONLY.has(root))) return false
  // Environment variables and credential files are read under review, never by a fast path.
  if (args.some((arg) => /^env:/i.test(arg))) return false
  if (args.some((arg) => namesCredential(arg, READS_FILES.has(root)))) return false
  // The command name is not the whole decision: `sort -o` writes, `date -s` sets
  // the clock, `find -delete` deletes. A flagged line is reviewed, never fast-passed.
  if (flagExecution(root, args)) return false
  return !hasSideEffect(root, args.filter((arg) => arg.startsWith("-")))
}

/**
 * Anything an inline program must contain to change state, run another program or
 * reach the network. A script without one of these only reads and prints.
 */
const INLINE_SIDE_EFFECT =
  /(?:writeFile|appendFile|createWriteStream|writeSync|openSync\s*\([^)]*['"][wa+][^'"]*['"]|\bopen\s*\([^)]*,\s*['"][wax+][^'"]*['"]|\bunlink|\brmdir|\brmSync|\brename|copyFile|\bmkdir|\bchmod|\bchown|\btruncate|\bftruncate|\bsymlink|write_text|write_bytes|json\.dump|pickle\.dump|tempfile|shutil|os\.(?:remove|unlink|rmdir|rename|replace|makedirs|mkdir|system|popen|chmod|chown|link|symlink|truncate|spawn|fork)|subprocess|popen|(?<![.\w])system\s*\(|(?<![.\w])eval\s*\(|(?<![.\w])exec\s*\(|execSync|spawnSync|spawn\s*\(|execFile|child_process|new\s+Function|Function\s*\(|fetch\s*\(|XMLHttpRequest|https?\.|net\.|socket|requests\.|urllib|createConnection|process\.binding|process\.dlopen|createRequire|Deno\.(?:write|run|env|open)|Bun\.(?:write|spawn|open)|\.write\s*\()/i

/** A quoted argument whose text is exactly what the shell passes to the program. */
function quotedCode(text: string): string | undefined {
  const single = /^'([\s\S]*)'$/.exec(text.trim())
  if (single) return single[1]
  const double = /^"([\s\S]*)"$/.exec(text.trim())
  // Only double quotes expand; a `$` or a backtick would hide the real code.
  if (double && !/[$`]/.test(double[1]!)) return double[1]
  return undefined
}

const MAX_INLINE_CODE = 20_000
/** `PYTHONDONTWRITEBYTECODE=1 python3 ...`: an env assignment that only stops pycache writes. */
const PYTHON_NO_PYCACHE = String.raw`(?:PYTHONDONTWRITEBYTECODE=[^\s;&|<>()"']+\s+)?`
/** Python flags that only choose how the same inline program is run. */
const PYTHON_SAFE_FLAGS = String.raw`(?:-[BEIus]+\s+)*`

function inlineProgramIsReadOnly(source: string): boolean {
  let code: string | undefined
  const nodeEval = /^\s*(?:node|nodejs)\s+(?:--input-type=module\s+)?(?:-e|--eval|-p|--print)\s+([\s\S]+)$/.exec(source)
  if (nodeEval) {
    code = quotedCode(nodeEval[1]!)
  } else {
    const pythonEval = new RegExp(String.raw`^\s*${PYTHON_NO_PYCACHE}(?:python3?|py)\s+${PYTHON_SAFE_FLAGS}-c\s+([\s\S]+)$`).exec(source)
    if (pythonEval) {
      code = quotedCode(pythonEval[1]!)
    } else {
      // `python3 - <<'EOF' ... EOF`: the body is the program, and it is on the line.
      // The shell tool folds the heredoc onto one line, so the body may start right
      // after the delimiter and end right before the closing word.
      const heredoc = new RegExp(String.raw`^\s*${PYTHON_NO_PYCACHE}(?:python3?|py)\s+${PYTHON_SAFE_FLAGS}-\s*<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1\s*([\s\S]*?)\s*\2\s*$`).exec(source)
      // `node - <<'JS' ... JS` is the same shape: the body is the program.
      const nodeHeredoc =
        /^\s*(?:node|nodejs)\s+(?:--input-type=(?:module|commonjs)\s+)?-\s*<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1\s*([\s\S]*?)\s*\2\s*$/.exec(source)
      if (heredoc) code = heredoc[3]
      else if (nodeHeredoc) code = nodeHeredoc[3]
    }
  }
  if (code === undefined || code.length === 0 || code.length > MAX_INLINE_CODE) return false
  return !INLINE_SIDE_EFFECT.test(code)
}

/**
 * True when the only thing the line does is run inline code that cannot change
 * state. Off by default: a script is opaque unless the caller asks for this rule,
 * because a write hidden behind indirection would be missed.
 */
export function isReadOnlyInlineScript(source: string): boolean {
  return inlineProgramIsReadOnly(source)
}

export function isReadOnlyCommand(source: string): boolean {

  const command = withoutHereStrings(source)
  // A PowerShell script block is checked statement by statement; `{}` never
  // reaches the plain tokenizer because their meaning is not a word boundary.
  if (command.includes("{")) {
    const flat = withoutBlocks(command)
    if (flat === undefined) return false
    const statements = blockStatements(flat)
    return statements !== undefined && statements.some((s) => s.trim() !== "") && statements.every(statementIsReadOnly)
  }
  const commands = parsedCommands(command)
  if (commands) return commands.every((cmd) => isReadOnlyTokens(literalTokens(cmd)))
  return isReadOnlyTokens(words(command))
}
