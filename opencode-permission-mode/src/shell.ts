/**
 * Read-only shell commands, decided per sub-command by construction.
 *
 * OpenCode's shell scanner hands the hook one sub-command per `resources` entry.
 * Only a plain `command args` that cannot write a file or run anything else is
 * read-only here; every other command goes to the reviewer.
 */

import os from "node:os"
import path from "node:path"
import { isCredentialPath, isEnvFile, isProtectedWrite } from "./paths.js"

/** Their meaning depends on the shell that evaluates the command. */
const UNSAFE = "`$|&;<>(){}[]"

/** Bash escapes the character after a backslash and PowerShell keeps both, so only a plain path character is the same in either. */
const AFTER_BACKSLASH = /[^\s'"`$|&;<>(){}[\]]/

/** `2>&1` merges streams in Bash and PowerShell; `2>$null` only discards in PowerShell. */
const MERGED_STREAM = /(^|\s)[12*]>&[12](?=\s|$)/g
const DISCARDED_STREAM = /(^|\s)[12*]>\$null(?=\s|$)/g

/**
 * Words of one sub-command, or undefined when its effect depends on the shell:
 * expansions, pipelines, redirects, escapes, script blocks, network paths.
 */
function words(command: string): string[] | undefined {
  let text = command.replace(MERGED_STREAM, "$1")
  if (process.platform === "win32") text = text.replace(DISCARDED_STREAM, "$1")
  const out: string[] = []
  let token = ""
  let quote = ""
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!
    const next = text[index + 1]
    if (char === "\n" || char === "\r") return undefined
    if (quote) {
      if (char === quote) {
        // A quoted string must be a whole word: `"cat""rm"` is one word in Bash and two in PowerShell.
        if (next !== undefined && next !== " " && next !== "\t") return undefined
        quote = ""
      } else if (quote === '"' && (char === "$" || char === "`")) {
        // Only double quotes expand; single quotes are verbatim in either shell.
        return undefined
      } else if (quote === '"' && char === "\\" && (next === undefined || next === '"' || next === "\\")) {
        return undefined
      } else {
        token += char
      }
    } else if (char === " " || char === "\t") {
      if (token) out.push(token)
      token = ""
    } else if (char === "'" || char === '"') {
      if (token) return undefined
      quote = char
    } else if (char === "\\") {
      // A backslash never starts a word: `\ls` is a root-relative path on Windows.
      if (!token || next === undefined || !AFTER_BACKSLASH.test(next)) return undefined
      token += next
      index++
    } else if (UNSAFE.includes(char)) {
      return undefined
    } else {
      token += char
    }
  }
  if (quote) return undefined
  if (token) out.push(token)
  return out
}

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
  "get-childitem",
  "get-content",
  "get-filehash",
  "get-history",
  "get-item",
  "get-itemproperty",
  "get-itempropertyvalue",
  "get-location",
  "get-member",
  "get-process",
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
  const first = args[0]
  if (!first || first === "--version") return true
  if (first === "--help") return args.length === 1
  if (first.startsWith("-")) return false
  const subcommand = first.toLowerCase()
  const rest = args.slice(1)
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

export function isReadOnlyCommand(command: string): boolean {
  const tokens = words(command)
  if (!tokens || tokens.length === 0) return false
  // A leading `//` or `\\` is a network share, which is a network request.
  if (tokens.some((token) => token.startsWith("//") || token.startsWith("\\\\"))) return false
  const root = tokens[0]!.toLowerCase()
  const args = tokens.slice(1)
  if (root === "git") return readOnlyGit(args)
  if (!READ_ONLY.has(root) && !(process.platform === "win32" && WINDOWS_ONLY.has(root))) return false
  // Environment variables and credential files are read under review, never by a fast path.
  if (args.some((arg) => /^env:/i.test(arg))) return false
  if (args.some((arg) => namesCredential(arg, READS_FILES.has(root)))) return false
  return !hasSideEffect(root, args.filter((arg) => arg.startsWith("-")))
}

/**
 * Paths a command writes to, read from redirects and the commands that name a
 * file to create or replace. Best effort: a miss falls through to the reviewer,
 * so the only cost of a rough guess is an unnecessary review, never an allow.
 */
function writeTargets(command: string): string[] {
  const targets: string[] = []
  const add = (value: string | undefined) => {
    if (!value) return
    const cleaned = value.replace(/^["']/, "").replace(/["']$/, "")
    if (!cleaned || cleaned.startsWith("&") || cleaned.startsWith("-")) return
    if (cleaned.toLowerCase() === "$null") return
    targets.push(cleaned)
  }
  const capture = (pattern: RegExp) => {
    for (const match of command.matchAll(pattern)) add(match[1] ?? match[2] ?? match[3])
  }
  // Redirects, including `2>`; `2>&1` and `2>$null` name no file.
  capture(/(?:^|[^&>])\d?>>?\s*(?:"([^"]*)"|'([^']*)'|([^\s;|&<>]+))/g)
  capture(/\bof=(?:"([^"]*)"|'([^']*)'|([^\s;|&<>]+))/g)
  capture(/\btee\s+(?:-a\s+)?(?:"([^"]*)"|'([^']*)'|([^\s;|&<>]+))/g)
  capture(/(?:-OutFile|-FilePath|-Destination)\s+(?:"([^"]*)"|'([^']*)'|([^\s;|&<>]+))/gi)
  // `curl -o file` and `wget -O file` write the download to that path.
  capture(/\b(?:curl|wget|iwr|irm|invoke-webrequest)\b[^|;\n]*?\s(?:-o|--output|-outfile)\s+(?:"([^"]*)"|'([^']*)'|([^\s;|&<>]+))/gi)
  const run = (pattern: RegExp) => {
    for (const match of command.matchAll(pattern)) {
      for (const arg of (match[1] ?? "").trim().split(/\s+/)) add(arg)
    }
  }
  // Writers whose non-flag arguments name a file. Copying a secret out is a write to the
  // destination as well, so every argument is checked, not only the last one.
  run(/\b(?:cp|mv|install|rsync|rm|tee|touch|truncate|set-content|add-content|out-file|export-csv|export-clixml|new-item|copy-item|move-item|rename-item|remove-item)\b([^|;\n]*)/gi)
  // `sed -i` rewrites the file it names; without `-i` it is not a write.
  if (/\bsed\b[^|;\n]*\s-i/.test(command)) run(/\bsed\b([^|;\n]*)/g)
  return targets
}

function expandHome(target: string): string {
  if (target === "~") return os.homedir()
  return target.startsWith("~/") || target.startsWith("~\\") ? path.join(os.homedir(), target.slice(2)) : target
}

/**
 * The protected path a shell command writes to, or undefined. Runs only after a
 * command has failed the read-only check, so a plain read never reaches here.
 */
export function writesProtectedPath(root: string | undefined, command: string): string | undefined {
  // Global tool configuration is persistence too, and it names no file on the command line.
  if (/\bgit\s+config\b[^|;\n]*\s--global\b/.test(command)) return "git global config (~/.gitconfig)"
  if (/\b(?:npm|pnpm|yarn)\s+config\s+(?:set|delete)\b/.test(command)) return "user package-manager config (~/.npmrc)"
  for (const target of writeTargets(command)) {
    const expanded = expandHome(target)
    const absolute = path.isAbsolute(expanded) ? expanded : path.resolve(root ?? process.cwd(), expanded)
    if (isEnvFile(absolute)) return target
    if (isCredentialPath(absolute)) return target
    if (isProtectedWrite(absolute)) return target
  }
  return undefined
}

const ENV_NAME = /^\.env(\.[\w-]+)*$/
const ENV_FILE_TEXT = /(^|[^\w.-])\.env(\.[\w-]+)*(?=$|[^\w-])/g

/** True when the command names an env file other than the `.env.example` template. */
export function mentionsEnvFile(command: string): boolean {
  const tokens = words(command)
  if (!tokens) {
    // A command with syntax the reader cannot judge is checked by its raw text.
    return [...command.matchAll(ENV_FILE_TEXT)].some((match) => match[0].toLowerCase().endsWith(".env.example") === false)
  }
  let prose = false
  for (const token of tokens.slice(1)) {
    // The value of a message option is prose, not a path.
    if (prose) {
      prose = false
      continue
    }
    if (["-m", "--message", "--subject", "--body"].includes(token)) {
      prose = true
      continue
    }
    const value = token.startsWith("-") ? token.slice(token.lastIndexOf("=") + 1) : token
    const name = value.replace(/\\/g, "/").split("/").pop() ?? ""
    if (ENV_NAME.test(name) && name !== ".env.example") return true
  }
  return false
}
