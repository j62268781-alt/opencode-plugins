/**
 * Read-only shell commands, decided per sub-command by construction.
 *
 * OpenCode's shell scanner hands the hook one sub-command per `resources` entry.
 * Only a plain `command args` that cannot write a file or run anything else is
 * read-only here; every other command goes to the reviewer.
 */

import os from "node:os"
import path from "node:path"
import { forEachChild, parse } from "unbash"
import type { Command, Redirection, SyntaxNode, Word, WordPart } from "unbash"
import { insideWorkspace, isCredentialPath, isProtectedWrite } from "./paths.js"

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

/**
 * Every `Command` node in a Bash parse tree, or undefined when the input is not
 * valid Bash. PowerShell-only syntax that unbash cannot parse takes the legacy
 * tokenizer path instead, so a parse failure never turns into an allow.
 */
function parsedCommands(command: string): Command[] | undefined {
  let tree
  try {
    tree = parse(command)
  } catch {
    return undefined
  }
  if (tree.errors && tree.errors.length > 0) return undefined
  const commands: Command[] = []
  const visit = (node: SyntaxNode) => {
    if (node.type === "Command") commands.push(node)
    forEachChild(node, visit)
  }
  visit(tree)
  return commands.length > 0 ? commands : undefined
}

/** A word is literal when it contains no expansion, substitution or brace expansion. */
function literalWord(word: Word | undefined): boolean {
  if (!word) return false
  if (!word.parts) return true
  return word.parts.every(literalPart)
}

function literalPart(part: WordPart): boolean {
  switch (part.type) {
    case "Literal":
    case "SingleQuoted":
    case "AnsiCQuoted":
    case "Glob":
      return true
    case "DoubleQuoted":
      return ((part as { parts?: readonly WordPart[] }).parts ?? []).every(literalPart)
    default:
      return false
  }
}

/** A redirect that only merges or discards streams does not write a file. */
function harmlessRedirect(redirect: Redirection): boolean {
  if (redirect.type !== "Redirect") return false
  if (redirect.operator === ">&") return true
  return redirect.operator === ">" && (redirect.target?.value === "$null" || redirect.target?.value === "NUL")
}

/** Literal tokens of one simple command, or undefined when it cannot be judged statically. */
function literalTokens(cmd: Command): string[] | undefined {
  if (cmd.prefix.some((part) => part.type === "Assignment")) return undefined
  if (cmd.redirects.some((redirect) => !harmlessRedirect(redirect))) return undefined
  if (!literalWord(cmd.name)) return undefined
  const args: string[] = []
  for (const arg of cmd.args) {
    if (arg.type !== "Word" || !literalWord(arg)) return undefined
    args.push(arg.value)
  }
  return [(cmd.name as Word).value, ...args]
}

function isReadOnlyTokens(tokens: string[] | undefined): boolean {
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

export function isReadOnlyCommand(command: string): boolean {
  const commands = parsedCommands(command)
  if (commands) return commands.every((cmd) => isReadOnlyTokens(literalTokens(cmd)))
  return isReadOnlyTokens(words(command))
}

/**
 * Paths a command writes to, read from redirects and the commands that name a
 * file to create or replace. Best effort: a miss falls through to the reviewer,
 * so the only cost of a rough guess is an unnecessary review, never an allow.
 */
/** Quoted text is data, not a command; a message that mentions `rm` is not a delete. */
function stripQuoted(command: string): string {
  return command.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, " ")
}

/** Commands whose non-flag arguments name a file they create or replace. */
const WRITER = /^(?:cp|mv|install|rsync|rm|rmdir|tee|touch|truncate|sed|dd|set-content|add-content|out-file|export-csv|export-clixml|new-item|copy-item|move-item|rename-item|remove-item)(?:\.exe)?$/i

/** PowerShell cmdlets whose first path argument is the write target. */
const POWERSHELL_WRITER = /^(?:set-content|add-content|out-file|export-csv|export-clixml|new-item|copy-item|move-item|rename-item|remove-item)(?:\.exe)?$/i
const POWERSHELL_PATH_FLAG = /^(?:-path|-filepath|-literalpath|-destination)$/i

function addTarget(targets: string[], value: string | undefined): void {
  if (!value) return
  const cleaned = value.replace(/^["']/, "").replace(/["']$/, "")
  if (!cleaned || cleaned.startsWith("&") || cleaned.startsWith("-")) return
  if (cleaned.toLowerCase() === "$null" || cleaned === "NUL") return
  targets.push(cleaned)
}

/** Write targets read from the Bash AST: redirects, writer commands and their arguments. */
function writeTargetsFromCommands(commands: readonly Command[]): string[] {
  const targets: string[] = []
  for (const cmd of commands) {
    for (const redirect of cmd.redirects) {
      if (redirect.type !== "Redirect") continue
      if (!redirect.operator.includes(">") || harmlessRedirect(redirect)) continue
      addTarget(targets, redirect.target?.value)
    }

    const root = (cmd.name?.value ?? "").toLowerCase().replace(/^.*[\\/]/, "").replace(/\.exe$/, "")
    const args = cmd.args.flatMap((arg) => (arg.type === "Word" ? [arg.value] : []))

    if (root === "curl" || root === "wget" || root === "iwr" || root === "irm" || root === "invoke-webrequest") {
      for (let index = 0; index < args.length; index++) {
        if (/^(?:-o|--output|-outfile)$/i.test(args[index]!)) addTarget(targets, args[index + 1])
      }
      continue
    }
    if (root === "dd") {
      for (const arg of args) if (/^of=/i.test(arg)) addTarget(targets, arg.slice(3))
      continue
    }
    if (POWERSHELL_WRITER.test(root)) {
      const flagIndex = args.findIndex((arg) => POWERSHELL_PATH_FLAG.test(arg))
      if (flagIndex >= 0) {
        addTarget(targets, args[flagIndex + 1])
      } else {
        // First positional argument is the path; copy/move also name a destination.
        const positional = args.filter((arg) => !arg.startsWith("-"))
        addTarget(targets, positional[0])
        if (root === "copy-item" || root === "move-item" || root === "rename-item") addTarget(targets, positional[1])
      }
      continue
    }
    if (!WRITER.test(root)) continue
    // `sed -i` rewrites the file it names; without `-i` it is not a write.
    if (root === "sed" && !args.some((arg) => /^-i/.test(arg))) continue
    if (root === "tee") {
      addTarget(targets, args.find((arg) => !arg.startsWith("-")))
      continue
    }
    for (const arg of args) if (!arg.startsWith("-")) addTarget(targets, arg)
  }
  return targets
}

/** Regex fallback for a command unbash cannot parse (PowerShell-only syntax, cmd). */
function writeTargetsFromText(command: string): string[] {
  const targets: string[] = []
  // Redirect targets can be quoted and may sit anywhere in a line.
  for (const match of command.matchAll(/(?:^|[^&>])\d?>>?\s*(?:"([^"]*)"|'([^']*)'|([^\s;|&<>]+))/g)) {
    addTarget(targets, match[1] ?? match[2] ?? match[3])
  }
  // A writer is only a writer at the start of a segment, so a quoted message that
  // mentions `rm` or `cp` is not read as a command.
  for (const raw of stripQuoted(command).split(/\s*(?:\|\||&&|[;|\n])\s*/)) {
    const tokens = raw.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    const root = tokens[0]!.toLowerCase().replace(/^.*[\\/]/, "").replace(/\.exe$/, "")
    const args = tokens.slice(1)
    if (root === "curl" || root === "wget" || root === "iwr" || root === "irm" || root === "invoke-webrequest") {
      for (let index = 0; index < args.length; index++) {
        if (/^(?:-o|--output|-outfile)$/i.test(args[index]!)) addTarget(targets, args[index + 1])
      }
      continue
    }
    if (root === "dd") {
      for (const arg of args) if (/^of=/i.test(arg)) addTarget(targets, arg.slice(3))
      continue
    }
    if (!WRITER.test(root)) continue
    if (root === "sed" && !args.some((arg) => /^-i/.test(arg))) continue
    if (root === "tee") {
      addTarget(targets, args.find((arg) => !arg.startsWith("-")))
      continue
    }
    for (const arg of args) if (!arg.startsWith("-")) addTarget(targets, arg)
  }
  return targets
}

function writeTargets(command: string): string[] {
  const commands = parsedCommands(command)
  return commands ? writeTargetsFromCommands(commands) : writeTargetsFromText(command)
}

function expandHome(target: string): string {
  if (target === "~") return os.homedir()
  return target.startsWith("~/") || target.startsWith("~\\") ? path.join(os.homedir(), target.slice(2)) : target
}

/** A write outside the workspace, or undefined. Reads never reach here. */
export function writesOutsideWorkspace(root: string | undefined, command: string): string | undefined {
  if (!root) return undefined
  // Global tool configuration is handled as a protected write (reviewer), not as an
  // arbitrary outside write (ask).
  for (const target of writeTargets(command)) {
    const expanded = expandHome(target)
    const absolute = path.isAbsolute(expanded) ? expanded : path.resolve(root, expanded)
    if (!insideWorkspace(root, absolute)) return target
  }
  return undefined
}

/**
 * A write to a self-modification or persistence surface, or to global tool
 * configuration. These never auto-approve, even with a specific allow rule.
 */
export function writesProtectedPath(root: string | undefined, command: string): string | undefined {
  const plain = stripQuoted(command)
  if (/\bgit\s+config\b[^|;\n]*\s--global\b/.test(plain)) return "git global config (~/.gitconfig)"
  if (/\b(?:npm|pnpm|yarn)\s+config\s+(?:set|delete)\b/.test(plain)) return "user package-manager config (~/.npmrc)"
  for (const target of writeTargets(command)) {
    const expanded = expandHome(target)
    const absolute = path.isAbsolute(expanded) ? expanded : path.resolve(root ?? process.cwd(), expanded)
    if (isProtectedWrite(absolute)) return target
  }
  return undefined
}

/** Programs that run a file or inline code, so their effect is invisible to static checks. */
const INTERPRETERS = new Set([
  "bash", "sh", "zsh", "fish", "dash", "ksh", "pwsh", "powershell", "cmd",
  "node", "nodejs", "deno", "bun", "tsx", "ts-node", "python", "python3", "py",
  "perl", "ruby", "php", "lua", "rscript", "java", "swift", "dart",
])
/** Package, build and task managers that run a project script. */
const MANAGERS = new Set(["npm", "pnpm", "yarn", "cargo", "go", "dotnet", "gradle", "mvn", "msbuild", "flutter", "make", "just", "task", "pytest", "tox", "nox"])
/** Package installers that fetch and run a named package. */
const FETCH_RUNNERS = new Set(["npx", "pnpx", "bunx"])
/** A subcommand that only reports, and never runs project code. */
const QUERY_SUBCOMMAND = /^(?:--version|-v|version|list|ls|info|view|outdated|audit|why|config|tree|metadata|env|help|--help)$/i
const VERSION_FLAG = /^(?:--?version|--help|-v|-h)$/i

/**
 * True when a shell command runs a script or inline code whose effect cannot be
 * determined from the command line: an interpreter, a project script through a
 * package manager, or a local executable. Only these commands reach the reviewer.
 */
function isUnknownScriptTokens(parts: readonly string[]): boolean {
  const first = parts[0]?.toLowerCase().replace(/^.*[\\/]/, "").replace(/\.(?:exe|cmd|bat|ps1)$/, "")
  if (!first) return false
  if (/^(?:source|eval)$/.test(first)) return true
  const args = parts.slice(1)
  if (args.length > 0 && args.every((arg) => VERSION_FLAG.test(arg))) return false
  if (FETCH_RUNNERS.has(first)) return args.length > 0
  if (INTERPRETERS.has(first)) return true
  // A search that runs a helper program per file is script execution too.
  if (first === "rg" || first === "ripgrep") return args.some((arg) => /^--pre/.test(arg))
  if (first === "find") return args.some((arg) => /^-(?:exec|execdir|ok|okdir)$/.test(arg))
  if (!MANAGERS.has(first)) return false
  if (first === "make" || first === "just" || first === "task") return true
  const subcommand = args.find((arg) => !arg.startsWith("-"))?.toLowerCase()
  return !subcommand || !QUERY_SUBCOMMAND.test(subcommand)
}

function commandTokens(cmd: Command): string[] {
  const name = cmd.name?.value ?? ""
  const args = cmd.args.flatMap((arg) => (arg.type === "Word" ? [arg.value] : []))
  return [name, ...args]
}

export function runsUnknownScript(command: string): boolean {
  const commands = parsedCommands(command)
  if (commands) {
    return commands.some((cmd) => {
      if (/^[.][\\/]/.test((cmd.name?.value ?? "").trim())) return true
      return isUnknownScriptTokens(commandTokens(cmd))
    })
  }
  const trimmed = command.trim().replace(/^["']/, "")
  // ./deploy.sh, .\run.ps1 and other relative executables.
  if (/^[.][\\/]/.test(trimmed)) return true
  return isUnknownScriptTokens(trimmed.split(/\s+/).filter(Boolean))
}


