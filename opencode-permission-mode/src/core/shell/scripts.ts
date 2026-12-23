import { forEachChild, parse } from "unbash"
import type { Command, SyntaxNode } from "unbash"
import { flagExecution } from "./flags.js"
import { blockBodies, blockStatements, dynamicWord, parsedCommands } from "./tokens.js"
import { withoutHereStrings } from "./writes.js"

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
  // `git -c core.pager=…`, `tar --to-command=…`, `awk 'BEGIN{system(…)}'`: the
  // command name reads, the flag runs a program.
  if (flagExecution(first, args)) return true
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
  // A PowerShell assignment whose whole value is a here-string stores data; it
  // runs nothing. The stripped placeholder keeps the old here-string behaviour.
  if (command !== source && /^\s*\$[A-Za-z_][A-Za-z0-9_:]*\s*=\s*here-string\s*$/i.test(command)) return false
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
      // A dynamic command name selects what runs, and an assignment prefix
      // changes the environment the command runs in (`PATH=… ls`). A dynamic
      // argument stays under the ordinary gates.
      if (dynamicWord(cmd.name, false)) return true
      if (cmd.name && cmd.prefix.some((part) => part.type === "Assignment")) return true
      return isUnknownScriptTokens(commandTokens(cmd))
    })
  }
  const trimmed = command.trim().replace(/^["']/, "")
  // ./deploy.sh, .\run.ps1 and other relative executables.
  if (/^[.][\\/]/.test(trimmed)) return true
  const tokens = trimmed.split(/\s+/).filter(Boolean)
  // PowerShell's call operator runs the expression that follows it; a leading
  // variable and a parenthesised subexpression can be a program or a side effect.
  if (tokens[0] === "&" || tokens[0] === ".") return true
  if (tokens[0] && /^[$`]/.test(tokens[0])) return true
  if (tokens.slice(1).some((token) => /^[(@]/.test(token))) return true
  return isUnknownScriptTokens(tokens)
}
