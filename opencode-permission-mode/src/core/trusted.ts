/**
 * A user-owned allowlist of shell commands that skip the reviewer.
 *
 * An entry is a command prefix: `python scripts/build.py` trusts that script with
 * any arguments, but not `python -c '…'`, because the words after the entry are
 * ignored while the words inside it are compared exactly. Destructive actions,
 * protected writes and writes outside the workspace are decided before this list
 * is consulted, so an entry can only skip a review, never a guard.
 */

const MAX_ENTRIES = 100
const MAX_ENTRY_LENGTH = 200

/** A command that runs whatever it is given, so a bare entry would trust everything. */
const BARE_INTERPRETERS = new Set([
  "bash", "sh", "zsh", "fish", "dash", "ksh", "cmd", "pwsh", "powershell",
  "python", "python2", "python3", "py", "node", "nodejs", "deno", "bun", "tsx", "ts-node",
  "ruby", "perl", "php", "lua", "julia", "rscript", "awk", "gawk",
  "sudo", "doas", "su", "eval", "exec", "source", "xargs", "env",
  "rm", "rmdir", "del", "erase", "rd", "mkfs", "dd", "chmod", "chown", "chgrp", "kill", "pkill",
  "npm", "pnpm", "yarn", "npx", "bunx", "pnpx", "pipx", "uvx",
  "pip", "pip3", "uv", "poetry", "pipenv", "conda", "bundle", "rake", "mix",
  "make", "cmake", "cargo", "go", "dotnet", "gradle", "mvn", "msbuild", "flutter", "just", "task",
])

/** Shell syntax makes the entry a script rather than a command. */
const SHELL_SYNTAX = /[;|&<>`$(){}\n\r]/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function executableName(word: string): string {
  return word
    .replace(/^.*[\\/]/, "")
    .replace(/\.(?:exe|cmd|bat|com|ps1)$/i, "")
    .toLowerCase()
}

/** One entry as words, or undefined when it would trust more than the user can see. */
function entryWords(value: unknown): string[] | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim().replace(/\s+/g, " ")
  if (!text || text.length > MAX_ENTRY_LENGTH || SHELL_SYNTAX.test(text)) return undefined
  const words = text.split(" ")
  const head = words[0]!
  if (head.startsWith("-")) return undefined
  // A single word that runs arbitrary code (`python`, `npm`, `rm`) is a wildcard in disguise.
  if (words.length === 1 && BARE_INTERPRETERS.has(executableName(head))) return undefined
  return words
}

/** The allowlist from `autoMode.trusted`, with unusable entries dropped. */
export function trustedCommands(options: unknown): readonly (readonly string[])[] {
  if (!isRecord(options)) return []
  const autoMode = isRecord(options.autoMode) ? options.autoMode : undefined
  const value = autoMode?.trusted
  if (!Array.isArray(value)) return []
  const entries: string[][] = []
  for (const item of value.slice(0, MAX_ENTRIES)) {
    const words = entryWords(item)
    if (words) entries.push(words)
  }
  return entries
}

/**
 * One approved command as a memory entry: the whole command, so only that exact
 * command is remembered. A bare interpreter would trust everything and is dropped.
 */
export function memoryEntry(command: string): string[] | undefined {
  return entryWords(command)
}

/** True when a shell resource begins with one of the trusted commands. */
export function isTrustedCommand(
  command: string,
  trusted: readonly (readonly string[])[],
): boolean {
  if (trusted.length === 0) return false
  const words = command.trim().replace(/\s+/g, " ").split(" ")
  if (words.length === 0 || words[0] === "") return false
  return trusted.some((entry) => entry.every((word, index) => words[index] === word))
}
