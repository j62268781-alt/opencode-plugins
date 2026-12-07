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
    } else if (char === "$") {
      // `$env:TEMP`, `$PWD` and `$HOME` name a location; anything else may run or expand.
      const safe = SAFE_VARIABLE_TEXT.exec(text.slice(index))
      if (!safe) return undefined
      token += safe[0]
      index += safe[0].length - 1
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
  "sleep",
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

/**
 * Variables that name a location rather than run anything. A path built from them
 * is still a path: `$env:TEMP\x.log`, `$PWD/src`, `$HOME/notes.txt`.
 */
const SAFE_VARIABLE_TEXT = /^\$(?:env:[A-Za-z_][A-Za-z0-9_]*|PWD|HOME|USERPROFILE|TEMP|TMP)(?![A-Za-z0-9_:])/
const SAFE_VARIABLE_ALL = /\$(?:env:[A-Za-z_][A-Za-z0-9_]*|PWD|HOME|USERPROFILE|TEMP|TMP)(?![A-Za-z0-9_:])/g
/** Command substitution, parameter expansion and escapes are never a plain path. */
const DYNAMIC_EXPANSION = /\$\(|\$\{|\$\$|`/

/** A word whose only expansions are safe variables still names a readable path. */
function safeExpansionWord(word: Word | undefined): boolean {
  if (!word) return false
  const text = word.value
  if (!text.includes("$")) return false
  if (DYNAMIC_EXPANSION.test(text)) return false
  return !text.replace(SAFE_VARIABLE_ALL, "").includes("$")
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
    if (arg.type !== "Word" || !(literalWord(arg) || safeExpansionWord(arg))) return undefined
    args.push(arg.value)
  }
  return [(cmd.name as Word).value, ...args]
}

function isReadOnlyTokens(tokens: string[] | undefined): boolean {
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
  if (!READ_ONLY.has(root) && root !== "sed" && !(process.platform === "win32" && WINDOWS_ONLY.has(root))) return false
  // Environment variables and credential files are read under review, never by a fast path.
  if (args.some((arg) => /^env:/i.test(arg))) return false
  if (args.some((arg) => namesCredential(arg, READS_FILES.has(root)))) return false
  return !hasSideEffect(root, args.filter((arg) => arg.startsWith("-")))
}

const MAX_BLOCK_DEPTH = 8

/** A statement that invokes nothing: a comparison, member access, cast or literal. */
const EXPRESSION = /^[$\w.\-+*?,:\[\]\\/'"\s|&]+$/

/** Index of the `}` closing the `{` at `start`, or -1. */
function closingBrace(text: string, start: number): number {
  let depth = 0
  let quote = ""
  for (let index = start; index < text.length; index++) {
    const char = text[index]!
    if (quote) {
      if (char === quote) {
        // `''` inside a single-quoted string is an escaped quote.
        if (quote === "'" && text[index + 1] === "'") index++
        else quote = ""
      }
      continue
    }
    if (char === "'" || char === '"') quote = char
    else if (char === "`") index++
    else if (char === "{") depth++
    else if (char === "}" && --depth === 0) return index
  }
  return -1
}

/**
 * Statements of a script-block body, split on `;`, `|`, `&&`, `||` and newlines.
 * Undefined for the call operator `& $exe`, whose target is not a plain command.
 */
function blockStatements(text: string): string[] | undefined {
  const out: string[] = []
  let current = ""
  let quote = ""
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!
    if (quote) {
      current += char
      if (char === quote) quote = ""
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      current += char
      continue
    }
    if (char === "|" || char === ";" || char === "\n" || char === "\r") {
      out.push(current)
      current = ""
      if (char === "|" && text[index + 1] === "|") index++
      continue
    }
    if (char === "&") {
      // `2>&1` merges streams; a lone `&` runs whatever the next token names.
      if (text[index - 1] === ">") current += char
      else if (text[index + 1] === "&") {
        out.push(current)
        current = ""
        index++
      } else return undefined
      continue
    }
    current += char
  }
  if (quote) return undefined
  out.push(current)
  return out
}

/** A block statement runs a command when it starts with a name; otherwise it is an expression. */
function statementIsReadOnly(statement: string): boolean {
  const text = statement.trim()
  if (!text) return true
  if (/^[A-Za-z_\\/.]/.test(text)) return isReadOnlyTokens(words(text))
  // `=`, `(`, `{` and `@` would turn an expression into a command or an assignment.
  return EXPRESSION.test(text)
}

/** Text outside the nested blocks, or undefined when a nested block is not read-only. */
function flattenBlock(body: string, depth: number): string | undefined {
  if (depth > MAX_BLOCK_DEPTH) return undefined
  let out = ""
  let quote = ""
  for (let index = 0; index < body.length; index++) {
    const char = body[index]!
    if (quote) {
      out += char
      if (char === quote) quote = ""
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      out += char
      continue
    }
    if (char === "{") {
      const end = closingBrace(body, index)
      if (end < 0) return undefined
      if (flattenBlock(body.slice(index + 1, end), depth + 1) === undefined) return undefined
      out += " "
      index = end
      continue
    }
    if (char === "}") return undefined
    out += char
  }
  return out
}

function blockIsReadOnly(body: string): boolean {
  const flat = flattenBlock(body, 1)
  if (flat === undefined) return false
  const statements = blockStatements(flat)
  return statements !== undefined && statements.every(statementIsReadOnly)
}

/** The command with its script blocks checked and removed, or undefined when one is not read-only. */
function withoutBlocks(command: string): string | undefined {
  let out = ""
  let quote = ""
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!
    if (quote) {
      out += char
      if (char === quote) quote = ""
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      out += char
      continue
    }
    if (char === "{") {
      const end = closingBrace(command, index)
      if (end < 0) return undefined
      if (!blockIsReadOnly(command.slice(index + 1, end))) return undefined
      out += " "
      index = end
      continue
    }
    if (char === "}") return undefined
    out += char
  }
  return out
}

/** Every script-block body in a command, nested blocks included. */
function blockBodies(text: string, depth = 1): string[] {
  const out: string[] = []
  if (depth > MAX_BLOCK_DEPTH) return out
  let quote = ""
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!
    if (quote) {
      if (char === quote) quote = ""
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char !== "{") continue
    const end = closingBrace(text, index)
    if (end < 0) break
    const body = text.slice(index + 1, end)
    const flat = flattenBlock(body, depth)
    if (flat !== undefined) out.push(flat)
    out.push(...blockBodies(body, depth + 1))
    index = end
  }
  return out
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
  // Writing a device sink changes no state, and `2>/dev/null` is too common to ask for.
  // The match is exact, so `/dev/null/../etc/passwd` stays a real outside write.
  if (DEVICE_SINK.test(cleaned)) return
  const resolved = cleaned.startsWith("(") ? subexpressionPath(cleaned) : cleaned
  if (!resolved) return
  targets.push(resolved)
}

/** Device nodes that discard output or forward it to an already-open stream. */
const DEVICE_SINK = /^\/dev\/(?:null|zero|stdout|stderr|tty|fd\/\d+)$/i

/**
 * `(Join-Path $PWD package.json)` names a real path once the location prefix is
 * dropped; any other subexpression cannot be resolved here and yields nothing,
 * which leaves the call to the normal gate.
 */
function subexpressionPath(value: string): string | undefined {
  const inner = value.replace(/^\(/, "").replace(/\)$/, "").trim()
  const join = /^join-path[\s\u0000]+(.+)$/i.exec(inner)
  if (!join) return undefined
  const parts = (join[1]!.match(/"[^"]*"|'[^']*'|[^\s\u0000]+/g) ?? [])
    .map((part) => part.replace(/^["']/, "").replace(/["']$/, ""))
    .filter((part) => part && !/^\$(?:PWD|HOME|USERPROFILE)$/i.test(part) && part !== ".")
  return parts.length > 0 ? parts.join("/") : undefined
}

/**
 * Text outside PowerShell here-strings. `@' ... '@` and `@" ... "@` are data, so a
 * command inside one is not a command and a path inside one is not a write target.
 */
function withoutHereStrings(command: string): string {
  if (!command.includes("@'") && !command.includes('@"')) return command
  const kept: string[] = []
  let closing: string | undefined
  for (const line of command.split(/\r?\n/)) {
    if (closing) {
      if (line.trimEnd().endsWith(closing)) closing = undefined
      continue
    }
    const start = /(@['"])\s*$/.exec(line)
    if (start) {
      closing = start[1] === "@'" ? "'@" : '"@'
      kept.push(`${line.slice(0, start.index)} here-string`)
      continue
    }
    kept.push(line)
  }
  return kept.join("\n")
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
    const tokens = raw
      // A parenthesised subexpression is one argument, so its spaces become a sentinel.
      .replace(/\(([^()]*)\)/g, (_match, inner: string) => `(${inner.trim().replace(/\s+/g, "\u0000")})`)
      .trim()
      .split(/\s+/)
      .filter(Boolean)
    if (tokens.length === 0) continue
    const root = tokens[0]!.toLowerCase().replace(/^.*[\\/]/, "").replace(/\.exe$/, "")
    const args = tokens.slice(1)
    if (POWERSHELL_WRITER.test(root)) {
      const flagIndex = args.findIndex((arg) => POWERSHELL_PATH_FLAG.test(arg))
      if (flagIndex >= 0) {
        addTarget(targets, args[flagIndex + 1])
      } else {
        const positional = args.filter((arg) => !arg.startsWith("-"))
        addTarget(targets, positional[0])
        if (root === "copy-item" || root === "move-item" || root === "rename-item") addTarget(targets, positional[1])
      }
      continue
    }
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

function writeTargets(source: string): string[] {
  const command = withoutHereStrings(source)
  const commands = parsedCommands(command)
  const targets = commands ? writeTargetsFromCommands(commands) : writeTargetsFromText(command)
  // A script block's writer is also a write target; blocks are not part of the AST scan above.
  for (const body of blockBodies(command)) targets.push(...writeTargetsFromText(body))
  // The tokenizer keeps a backslash that Bash treats as an escape, so `$HOME\x` is
  // read here as the path it is; a duplicate target is harmless.
  if (commands) targets.push(...writeTargetsFromText(command))
  return [...new Set(targets)]
}

/** `~`, `$HOME`, `$env:USERPROFILE` and `$PWD` name a real location, so a write to them is judged like one. */
function expandHome(target: string): string {
  const home = os.homedir()
  const expanded = target
    .replace(/^\$env:(?:HOME|USERPROFILE)(?=[\\/]|$)/i, home)
    .replace(/^\$(?:HOME|USERPROFILE)(?=[\\/]|$)/i, home)
    .replace(/^(?:\$env:)?PWD(?=[\\/]|$)/i, ".")
  if (expanded === "~") return home
  return expanded.startsWith("~/") || expanded.startsWith("~\\") ? path.join(home, expanded.slice(2)) : expanded
}

/** A write outside the workspace, or undefined. Reads never reach here. */
export function writesOutsideWorkspace(
  root: string | undefined,
  command: string,
  /**
   * Targets that are outside the workspace but not a boundary crossing, such as a
   * configured scratch root. The absolute target is handed over so the caller can
   * match it against its own list.
   */
  except?: (absolute: string) => boolean,
): string | undefined {
  if (!root) return undefined
  // Global tool configuration is handled as a protected write (reviewer), not as an
  // arbitrary outside write (ask).
  for (const target of writeTargets(command)) {
    const expanded = expandHome(target)
    const absolute = path.isAbsolute(expanded) ? expanded : path.resolve(root, expanded)
    if (insideWorkspace(root, absolute)) continue
    if (except?.(absolute)) continue
    return target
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

/**
 * Node types a line may be built from when its commands are decided one by one:
 * words, arguments and the operators between commands. A block, a loop, a
 * substitution or a negation is one decision, so it is not in the list.
 */
const SEGMENT_TYPES = new Set([
  "Script",
  "Statement",
  "AndOr",
  "Pipeline",
  "Command",
  "Redirected",
  "Redirect",
  "FileDescriptor",
  "FileDescriptorVariable",
  "Word",
  "Literal",
  "SingleQuoted",
  "DoubleQuoted",
  "AnsiCQuoted",
  "LocaleString",
  "Glob",
  "ExtendedGlob",
  "BraceExpansion",
  "SimpleExpansion",
  "ParameterExpansion",
  "Assignment",
  "ArithmeticWord",
  "ArithmeticExpansion",
  "ArithmeticBinary",
  "ArithmeticUnary",
  "ArithmeticTernary",
  "ArithmeticGroup",
  "HereDoc",
  "HereDocBody",
  "HereDocDelimiter",
  "HereString",
  "Comment",
])

/**
 * The commands a line runs in sequence or in a pipeline, as written, or undefined
 * when they are not independent.
 *
 * `a | grep x`, `a && b` and `a ; b` are separate decisions: each segment is sliced
 * from the source, so a redirect stays with the command that owns it. A block, a
 * loop or a substitution is one decision, because its parts share state.
 */
export function commandSegments(source: string): string[] | undefined {
  let tree
  try {
    tree = parse(source)
  } catch {
    return undefined
  }
  if (tree.errors && tree.errors.length > 0) return undefined
  const commands: Command[] = []
  let segmentable = true
  // A command subtree is one segment: its own words, redirects and substitutions are
  // part of the slice, so the walk stops there instead of listing them again.
  const visit = (node: SyntaxNode, insideCommand: boolean) => {
    if (!SEGMENT_TYPES.has(node.type)) segmentable = false
    forEachChild(node, (child) => {
      if (child.type !== "Command") {
        visit(child, insideCommand)
        return
      }
      if (!insideCommand) commands.push(child)
      visit(child, true)
    })
  }
  visit(tree, false)
  if (!segmentable || commands.length < 2) return undefined
  const segments = commands.map((cmd) => source.slice(cmd.pos, cmd.end).trim())
  return segments.every(Boolean) ? segments : undefined
}

/**
 * The endpoint path of the RPC calls that decide what this plugin allows, with the
 * host prefixes a client may put in front of it. A token that is a request target is
 * the agent asking to lift its own denial or change its own mode; the user's own call
 * arrives from outside the tool call and never reaches this check.
 *
 * A word that only mentions the path — a heredoc body, a prompt, `echo "POST /path"` —
 * has whitespace or other text around it and does not match.
 */
const SELF_APPROVAL =
  /^(?:https?:\/\/[^\s/]+|localhost(?::\d+)?|\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?)?\/api\/rpc\/permission-mode\/(?:set|setDefault|allowRetry)\/?$/

export function selfApprovalTarget(source: string): string | undefined {
  for (const cmd of parsedCommands(source) ?? []) {
    for (const token of commandTokens(cmd)) {
      if (SELF_APPROVAL.test(token)) return token
    }
  }
  return undefined
}

export function runsUnknownScript(source: string): boolean {
  const command = withoutHereStrings(source)
  // A script block can run a command even when the pipeline around it is plain.
  for (const body of blockBodies(command)) {
    const statements = blockStatements(body)
    if (!statements) return true
    for (const statement of statements) {
      const text = statement.trim()
      if (!text || !/^[A-Za-z_\\/.]/.test(text)) continue
      if (/^[.][\\/]/.test(text)) return true
      if (isUnknownScriptTokens(text.split(/\s+/).filter(Boolean))) return true
    }
  }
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


