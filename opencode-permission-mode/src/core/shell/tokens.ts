import { forEachChild, parse } from "unbash"
import type { Command, Redirection, SyntaxNode, Word, WordPart } from "unbash"
import { isReadOnlyTokens } from "./readonly.js"
import { DEVICE_SINK } from "./writes.js"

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
export function words(command: string): string[] | undefined {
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

/**
 * Every `Command` node in a Bash parse tree, or undefined when the input is not
 * valid Bash. PowerShell-only syntax that unbash cannot parse takes the legacy
 * tokenizer path instead, so a parse failure never turns into an allow.
 */
export function parsedCommands(command: string): Command[] | undefined {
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

/** PowerShell automatic variables whose value is an expression result, not a hidden program. */
const POWERSHELL_AUTO = /^\$(?:_|PSItem|\?|true|false|null)(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/i

/**
 * A word whose value the shell computes at run time: a variable, substitution,
 * arithmetic or subexpression. A command argument may still use the known
 * location variables (`$HOME`, `$PWD`, `$env:TEMP`); a command name may not,
 * because it selects what runs.
 */
export function dynamicWord(word: Word | undefined, allowLocationVariables: boolean): boolean {
  if (!word || literalWord(word)) return false
  const text = word.value
  if (!/[$`]|[()]/.test(text)) return false
  if (POWERSHELL_AUTO.test(text)) return false
  return !(allowLocationVariables && safeExpansionWord(word))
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
export function harmlessRedirect(redirect: Redirection): boolean {
  if (redirect.type !== "Redirect") return false
  if (redirect.operator === ">&") return true
  const target = redirect.target?.value
  if (target === undefined) return false
  if (target === "$null" || target === "NUL" || DEVICE_SINK.test(target)) return true
  return false
}

/** Literal tokens of one simple command, or undefined when it cannot be judged statically. */
export function literalTokens(cmd: Command): string[] | undefined {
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
export function blockStatements(text: string): string[] | undefined {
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
export function statementIsReadOnly(statement: string): boolean {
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
export function withoutBlocks(command: string): string | undefined {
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
export function blockBodies(text: string, depth = 1): string[] {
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
