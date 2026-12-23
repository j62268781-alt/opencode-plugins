import os from "node:os"
import path from "node:path"
import type { Command } from "unbash"
import { insideWorkspace, isProtectedWrite } from "../paths.js"
import { flagWriteTargets } from "./flags.js"
import { blockBodies, blockStatements, harmlessRedirect, parsedCommands, words } from "./tokens.js"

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

function addTarget(targets: string[], value: string | undefined, optionLike = false): void {
  if (!value) return
  const cleaned = value.replace(/^["']/, "").replace(/["']$/, "")
  if (!cleaned || cleaned.startsWith("&") || (!optionLike && cleaned.startsWith("-"))) return
  if (cleaned.toLowerCase() === "$null" || cleaned === "NUL") return
  // A device write changes no file the boundary protects, and `2>/dev/null` is too
  // common to ask for. Block devices and kernel memory are not device writes here,
  // so a redirect into one stays a target the guard can deny.
  if (deviceWrite(cleaned)) return
  const resolved = cleaned.startsWith("(") ? subexpressionPath(cleaned) : cleaned
  if (!resolved) return
  targets.push(resolved)
}

/** Device nodes that discard output or forward it to an already-open stream. */
export const DEVICE_SINK = /^\/dev\/(?:null|zero|stdout|stderr|tty|fd\/\d+)$/i

/** Device nodes whose write replaces a disk or kernel memory, not a file. */
const DANGEROUS_DEVICE =
  /^\/dev\/(?:mem|kmem|port|kmsg|watchdog|(?:r?disk|nvme|mmcblk|md|dm-|loop|sr)\d|(?:sd|hd|vd|xvd)[a-z])/

/**
 * A write into `/dev` is a device write rather than a boundary crossing: the
 * sinks and pseudo-terminals are ordinary, and only a disk or kernel node is
 * destructive. A `..` anywhere keeps the path a real target, so
 * `/dev/null/../etc/passwd` stays an outside write.
 */
export function deviceWrite(target: string): boolean {
  const value = target.toLowerCase()
  if (!value.startsWith("/dev/") || target.includes("..")) return false
  return !DANGEROUS_DEVICE.test(value)
}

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
export function withoutHereStrings(command: string): string {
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

/**
 * A line that opens a heredoc: the `<<` (or `<<-`) outside quotes, the end of the
 * delimiter token, and the words that come before it on the same statement.
 */
interface HeredocOpen {
  start: number
  end: number
  terminator: string
  statement: string
}

const HEREDOC_INTERPRETERS =
  /^(?:python[\d.]*|pypy[\d.]*|node|nodejs|deno|bun|ruby|perl|php|lua|rscript|julia|swift|dart|groovy|scala|elixir|osascript)$/i
const HEREDOC_SHELLS = /^(?:ba|z|da|k|a)?sh$|^(?:fish|csh|tcsh|mksh|pwsh|powershell|cmd|cmd\.exe|elvish|xonsh)$/i

function heredocOpen(line: string): HeredocOpen | undefined {
  let quote: string | undefined
  for (let index = 0; index < line.length - 1; index++) {
    const char = line[index]!
    if (quote) {
      if (char === "\\" && quote === '"') index++
      else if (char === quote) quote = undefined
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char !== "<" || line[index + 1] !== "<") continue
    // `<<<` feeds a string, not a heredoc.
    if (line[index + 2] === "<") return undefined
    let cursor = index + 2
    if (line[cursor] === "-") cursor++
    while (cursor < line.length && /\s/.test(line[cursor]!)) cursor++
    const delimiter = /^(?:'([^']*)'|"([^"]*)"|([A-Za-z_][A-Za-z0-9_]*))/.exec(line.slice(cursor))
    if (!delimiter) return undefined
    return {
      start: index,
      end: cursor + delimiter[0].length,
      terminator: delimiter[1] ?? delimiter[2] ?? delimiter[3]!,
      statement: line.slice(0, index),
    }
  }
  return undefined
}

/**
 * Text outside a non-shell interpreter's heredoc bodies. A heredoc is stdin for the
 * command that opens it; Python and Node read it as program text, so a `>` inside it
 * is a string, not a redirect. A shell reads its body as a script, so its redirects
 * are real and the body is kept. An unknown consumer is kept too, which is the
 * conservative side. A body that cannot be closed drops to the end of the command.
 */
export function withoutHeredocBodies(command: string): string {
  if (!command.includes("<<")) return command
  const kept: string[] = []
  let terminator: string | undefined
  let dropBody = false
  for (const line of command.split(/\r?\n/)) {
    if (terminator !== undefined) {
      if (line.trim() === terminator) terminator = undefined
      else if (!dropBody) kept.push(line)
      continue
    }
    const heredoc = heredocOpen(line)
    if (!heredoc) {
      kept.push(line)
      continue
    }
    const words = heredoc.statement
      .split(/\s*(?:\|\||&&|[;|])\s*/)
      .pop()!
      .trim()
      .split(/\s+/)
      .map((word) => word.replace(/^.*[\\/]/, "").replace(/\.exe$/i, ""))
      .filter((word) => !/^\w+=/.test(word))
    const interpreter = words.some((word) => HEREDOC_INTERPRETERS.test(word))
    const shell = words.some((word) => HEREDOC_SHELLS.test(word))
    if (interpreter && !shell) {
      kept.push(`${line.slice(0, heredoc.start)}<<heredoc${line.slice(heredoc.end)}`)
      dropBody = true
    } else {
      kept.push(line)
      dropBody = false
    }
    terminator = heredoc.terminator
  }
  return kept.join("\n")
}

const MAX_SED_SCRIPT = 8192

/** Inline scripts a sed invocation names, from `-e`/`--expression` or the first argument. */
function sedScripts(args: readonly string[]): string[] {
  const scripts: string[] = []
  let scriptOption = false
  let scriptSeen = false
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === "--") {
      if (!scriptOption && !scriptSeen) {
        const script = args[index + 1]
        if (script) scripts.push(script)
      }
      break
    }
    if (arg.startsWith("--")) {
      if (arg === "--file" || arg.startsWith("--file=")) return []
      if (arg === "--expression") {
        const script = args[++index]
        scriptOption = true
        if (script !== undefined) {
          scriptSeen = true
          scripts.push(script)
        }
        continue
      }
      if (arg.startsWith("--expression=")) {
        scriptOption = true
        scriptSeen = true
        scripts.push(arg.slice("--expression=".length))
        continue
      }
      if (arg === "--line-length") index++
      continue
    }
    if (arg.startsWith("-") && arg !== "-") {
      let attached: string | undefined
      let takesNext = false
      let file = false
      for (let pos = 1; pos < arg.length; pos++) {
        const letter = arg[pos]!
        if (letter === "i") break
        if (letter === "f") {
          file = true
          break
        }
        if (letter === "e") {
          const rest = arg.slice(pos + 1)
          if (rest) attached = rest
          else takesNext = true
          break
        }
      }
      if (file) return []
      if (attached !== undefined) {
        scriptOption = true
        scriptSeen = true
        scripts.push(attached)
        continue
      }
      if (takesNext) {
        const script = args[++index]
        scriptOption = true
        if (script !== undefined) {
          scriptSeen = true
          scripts.push(script)
        }
        continue
      }
      if (arg === "-l") index++
      continue
    }
    if (arg === "") continue
    if (!scriptOption && !scriptSeen) {
      scripts.push(arg)
      scriptSeen = true
    }
  }
  return scripts
}

/**
 * Files a sed script writes with `w`/`W`, including the `s///w file` flag.
 * Conservative by design: an unparsed script yields no target, which only
 * leaves the call to the normal review path.
 */
function sedScriptWriteTargets(script: string): string[] {
  const targets: string[] = []
  if (script.length > MAX_SED_SCRIPT) return targets
  let index = 0
  const skipSpace = () => {
    while (index < script.length && (script[index] === " " || script[index] === "\t")) index++
  }
  const readDestination = () => {
    let end = index
    while (end < script.length && script[end] !== "\n" && script[end] !== ";") {
      if (script[end] === "\\" && end + 1 < script.length) end++
      end++
    }
    const value = script.slice(index, end).trim()
    index = end
    if (value) targets.push(value)
  }
  const skipAddress = (): boolean => {
    skipSpace()
    const char = script[index]
    if (char === undefined) return false
    if (/[0-9]/.test(char)) {
      index++
      while (index < script.length && /[0-9~+]/.test(script[index]!)) index++
      return true
    }
    if (char === "$") {
      index++
      return true
    }
    if (char === "/") {
      index++
      while (index < script.length && script[index] !== "/") {
        if (script[index] === "\\") index++
        index++
      }
      index++
      return true
    }
    if (char === "\\") {
      const delimiter = script[index + 1]
      if (delimiter === undefined) return false
      index += 2
      while (index < script.length && script[index] !== delimiter) {
        if (script[index] === "\\") index++
        index++
      }
      index++
      return true
    }
    return false
  }
  while (index < script.length) {
    skipSpace()
    if (index >= script.length) break
    const char = script[index]!
    if (char === ";" || char === "\n") {
      index++
      continue
    }
    if (char === "#") {
      while (index < script.length && script[index] !== "\n") index++
      continue
    }
    if (skipAddress()) {
      skipSpace()
      if (script[index] === ",") {
        index++
        skipAddress()
        skipSpace()
      }
    }
    while (index < script.length && (script[index] === "!" || /\s/.test(script[index]!))) index++
    if (index >= script.length) break
    const command = script[index]!
    index++
    if (command === "w" || command === "W") {
      skipSpace()
      readDestination()
      continue
    }
    if (command === "s" || command === "y") {
      const delimiter = script[index]
      if (delimiter === undefined) break
      index++
      const part = (): boolean => {
        while (index < script.length && script[index] !== delimiter) {
          if (script[index] === "\\") index++
          else if (script[index] === "\n") return false
          index++
        }
        if (script[index] !== delimiter) return false
        index++
        return true
      }
      if (!part()) break
      if (command === "s") {
        if (!part()) break
        let writes = false
        while (index < script.length && /[A-Za-z0-9]/.test(script[index]!)) {
          const flag = script[index]!
          if (flag === "w" || flag === "W") {
            index++
            skipSpace()
            readDestination()
            writes = true
            break
          }
          index++
        }
        if (!writes) {
          while (index < script.length && script[index] !== ";" && script[index] !== "\n") index++
        }
      } else if (!part()) {
        break
      }
      continue
    }
    if (command === "a" || command === "i" || command === "c") {
      while (index < script.length && script[index] !== "\n") index++
      continue
    }
    if ("e:brtTqQ".includes(command)) {
      while (index < script.length && script[index] !== ";" && script[index] !== "\n") index++
      continue
    }
  }
  return targets
}

function sedWriteTargets(args: readonly string[]): string[] {
  const targets: string[] = []
  for (const script of sedScripts(args)) targets.push(...sedScriptWriteTargets(script))
  return targets
}

/**
 * Files a sed invocation rewrites with `-i`/`--in-place`. Short options may be
 * grouped (`-Ei`, `-ni`) and an attached suffix (`-i.bak`) belongs to the flag,
 * not to the script. The first non-option word is the script unless an expression
 * or script file was given; every remaining word is an input file.
 */
function sedInPlaceTargets(args: readonly string[]): string[] {
  const inputs: string[] = []
  let inPlace = false
  let scriptOption = false
  let scriptSeen = false
  let endOptions = false
  const positional = (arg: string) => {
    if (!scriptOption && !scriptSeen) {
      scriptSeen = true
      return
    }
    inputs.push(arg)
  }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (endOptions) {
      positional(arg)
      continue
    }
    if (arg === "--") {
      endOptions = true
      continue
    }
    if (arg.startsWith("--")) {
      if (arg === "--in-place" || arg.startsWith("--in-place=")) {
        inPlace = true
        continue
      }
      if (arg === "--expression" || arg === "--file") {
        scriptOption = true
        index++
        continue
      }
      if (arg.startsWith("--expression=") || arg.startsWith("--file=")) {
        scriptOption = true
        continue
      }
      if (arg === "--line-length") index++
      continue
    }
    if (arg.startsWith("-") && arg !== "-") {
      for (let pos = 1; pos < arg.length; pos++) {
        const letter = arg[pos]!
        if (letter === "i") {
          inPlace = true
          break
        }
        if (letter === "e" || letter === "f" || letter === "l") {
          const rest = arg.slice(pos + 1)
          if (letter !== "l") scriptOption = true
          if (!rest) index++
          break
        }
      }
      continue
    }
    positional(arg)
  }
  return inPlace ? inputs : []
}

/** Every operand of `tee`, skipping its options (`-a`, `--append`, `--`, ...). */
function teeTargets(args: readonly string[]): string[] {
  const operands: string[] = []
  let endOptions = false
  for (const arg of args) {
    if (!endOptions) {
      if (arg === "--") {
        endOptions = true
        continue
      }
      if (arg.startsWith("-")) continue
    }
    operands.push(arg)
  }
  return operands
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
    // A shell running an inline script writes wherever that script writes.
    for (const script of shellScriptArgs(root, args)) targets.push(...writeTargets(script))
    // `sort -o file`, `uniq in out`, `base64 -o file` and `git log --output=file`
    // write the file they name, and the command name alone does not say so.
    for (const target of flagWriteTargets(root, args)) addTarget(targets, target)

    if (root === "dart" && (args[0] ?? "").toLowerCase() === "format") {
      // `dart format` rewrites the files it names, so they are write targets.
      for (const arg of args.slice(1)) if (!arg.startsWith("-")) addTarget(targets, arg)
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
    // A sed `w`/`W` script names its destination; `-i` rewrites its input files.
    if (root === "sed") {
      for (const target of sedWriteTargets(args)) addTarget(targets, target)
      for (const target of sedInPlaceTargets(args)) addTarget(targets, target)
      continue
    }
    if (root === "tee") {
      for (const target of teeTargets(args)) addTarget(targets, target, true)
      continue
    }
    for (const arg of args) if (!arg.startsWith("-")) addTarget(targets, arg)
  }
  return targets
}

/**
 * Redirect targets in raw text, ignoring operators inside quoted text. Plain
 * shell parsing uses the AST; this fallback covers PowerShell/CMD syntax and
 * script text the tokenizer cannot parse. A quoted `>` in a sed script or an
 * inline program is data, not a redirect.
 */
function redirectTargetsFromText(command: string): string[] {
  const targets: string[] = []
  let index = 0
  while (index < command.length) {
    const char = command[index]!
    if (char === "'" || char === '"') {
      const quote = char
      index += 1
      while (index < command.length) {
        const current = command[index]!
        if (quote === '"' && current === "\\" && index + 1 < command.length) {
          index += 2
          continue
        }
        index += 1
        if (current === quote) break
      }
      continue
    }
    if (char === "\\" && index + 1 < command.length) {
      index += 2
      continue
    }
    if (char !== ">" || command[index - 1] === "=") {
      index += 1
      continue
    }
    index += command[index + 1] === ">" ? 2 : 1
    while (index < command.length && /\s/.test(command[index]!)) index += 1
    if (index >= command.length) break
    const quote = command[index]
    if (quote === "'" || quote === '"') {
      index += 1
      let value = ""
      while (index < command.length && command[index] !== quote) {
        if (quote === '"' && command[index] === "\\" && index + 1 < command.length) {
          value += command[index]! + command[index + 1]!
          index += 2
          continue
        }
        value += command[index]!
        index += 1
      }
      if (command[index] === quote) index += 1
      if (value) targets.push(value)
      continue
    }
    const start = index
    while (index < command.length && !/[\s;|&<>]/.test(command[index]!)) index += 1
    if (index > start) targets.push(command.slice(start, index))
  }
  return targets
}

/** Shells whose `-c`/`/c`/`-Command` argument is itself a command script. */
const SHELL_SCRIPT = /^(?:ba|z|da|k|a|fi)?sh$|^(?:csh|tcsh|mksh|elvish|xonsh|cmd|pwsh|powershell)$/i

function shellScriptArgs(root: string, args: readonly string[]): string[] {
  if (!SHELL_SCRIPT.test(root)) return []
  if (root === "cmd") {
    const index = args.findIndex((arg) => /^\/c$/i.test(arg))
    const script = index >= 0 ? args.slice(index + 1).join(" ") : undefined
    return script ? [script] : []
  }
  if (root === "powershell" || root === "pwsh") {
    const index = args.findIndex((arg) => /^-(?:c|command)(?::|$)/i.test(arg))
    const script = index >= 0 ? args.slice(index + 1).join(" ") : undefined
    return script ? [script] : []
  }
  const index = args.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg))
  const script = index >= 0 ? args[index + 1] : undefined
  return script ? [script] : []
}

/** Regex fallback for a command unbash cannot parse (PowerShell-only syntax, cmd). */
function writeTargetsFromText(command: string): string[] {
  const targets: string[] = []
  // Redirect targets can be quoted and may sit anywhere in a line. An arrow
  // (`x => y`) is not a redirect, and neither is the `=` before it.
  for (const target of redirectTargetsFromText(command)) addTarget(targets, target)
  // A sed `w`/`W` script names a file even when the shell tokenizer is not used.
  for (const statement of blockStatements(command) ?? [command]) {
    const tokens = words(statement)
    if (!tokens || tokens.length === 0) continue
    const root = tokens[0]!.toLowerCase().replace(/^.*[\\/]/, "").replace(/\.exe$/, "")
    if (root !== "sed") continue
    for (const target of sedWriteTargets(tokens.slice(1))) addTarget(targets, target)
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
    for (const target of flagWriteTargets(root, args)) addTarget(targets, target)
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
    if (root === "dart" && (args[0] ?? "").toLowerCase() === "format") {
      // `dart format` rewrites the files it names, so they are write targets.
      for (const arg of args.slice(1)) if (!arg.startsWith("-")) addTarget(targets, arg)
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
    if (root === "sed") {
      for (const target of sedWriteTargets(args)) addTarget(targets, target)
      for (const target of sedInPlaceTargets(args)) addTarget(targets, target)
      continue
    }
    if (root === "tee") {
      for (const target of teeTargets(args)) addTarget(targets, target, true)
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
  if (commands) targets.push(...writeTargetsFromText(withoutHeredocBodies(command)))
  return [...new Set(targets)]
}

/** Write destinations that may be encoded inside a command's script argument. */
export function shellWriteTargets(source: string): string[] {
  return writeTargets(source)
}

/** `~`, `$HOME`, `$env:USERPROFILE` and `$PWD` name a real location, so a write to them is judged like one. */
function expandHome(target: string): string {
  const home = os.homedir()
  const expanded = target
    .replace(/^\$env:\{?(?:HOME|USERPROFILE)\}?(?=[\\/]|$)/i, home)
    .replace(/^\$(?:\{(?:HOME|USERPROFILE)\}|(?:HOME|USERPROFILE))(?=[\\/]|$)/i, home)
    .replace(/^(?:\$env:)?PWD(?=[\\/]|$)/i, ".")
  if (expanded === "~") return home
  return expanded.startsWith("~/") || expanded.startsWith("~\\") ? path.join(home, expanded.slice(2)) : expanded
}

/** A write to a disk or kernel device, or undefined. */
export function writesDeviceNode(root: string | undefined, command: string): string | undefined {
  for (const target of writeTargets(command)) {
    const expanded = expandHome(target)
    const absolute = path.isAbsolute(expanded) ? expanded : path.resolve(root ?? process.cwd(), expanded)
    if (DANGEROUS_DEVICE.test(absolute.replace(/\\/g, "/").toLowerCase())) return absolute
  }
  return undefined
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
