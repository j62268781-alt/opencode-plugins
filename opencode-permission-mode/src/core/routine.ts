/**
 * Routine commands, allowed without a review.
 *
 * The common tools are built in as one table: a command is routine when the
 * table has an entry for its executable and one of that executable's patterns
 * matches the rest of the line. `*` matches the rest of a word, and a pattern
 * ending in `*` lets the line carry extra arguments (`run test*` covers
 * `run test -- --watch`).
 *
 * Anything project-specific belongs in OpenCode's own permission rules
 * (`permissions: [{ action: "shell", resource: "make test *", effect: "allow" }]`),
 * which the auto gate honours as a concrete allow. This table is only for what
 * nearly every project runs.
 */

/** Patterns per executable basename, matched against the words after it. */
const DEFAULT_ROUTINE: Readonly<Record<string, readonly string[]>> = {
  pytest: ["*"],
  tsc: ["*"],
  python: ["-m pytest*"],
  python2: ["-m pytest*"],
  python3: ["-m pytest*"],
  py: ["-m pytest*"],
  cargo: ["test*", "check*", "build*"],
  go: ["test*"],
  npx: ["tsc*"],
  npm: ["test*", "run test*", "run lint*", "run build*", "run typecheck*", "run type-check*", "run check*", "run compile*", "run verify*"],
  pnpm: ["test*", "run test*", "run lint*", "run build*", "run typecheck*", "run type-check*", "run check*", "run compile*", "run verify*"],
  yarn: ["test*", "run test*", "run lint*", "run build*", "run typecheck*", "run type-check*", "run check*", "run compile*", "run verify*"],
  bun: ["test*", "run test*", "run lint*", "run build*", "run typecheck*", "run type-check*", "run check*", "run compile*", "run verify*"],
  flutter: ["test*", "analyze*", "build*", "clean*", "doctor*", "devices*"],
  dart: ["analyze*", "format*", "test*"],
}

/** A script name that publishes, deploys or installs is never routine. */
const PUBLISHING = /^(?:publish|deploy|release|serve|start|clean|install|link|prepublish|preinstall|postinstall|prepare|preversion|postversion|version|pack|unpublish)$/i

/** Package-manager subcommands that fetch, install or publish. */
const MANAGER_RISK = /^(?:install|i|add|remove|rm|unlink|link|publish|unpublish|version|pack|update|upgrade|exec|dlx|create|init)$/i

const SHELL_SYNTAX = /[;|&<>`$(){}\n\r]/
/** `2>&1` duplicates a file descriptor; it opens and writes no file. */
const FD_DUPLICATION = /\d*[<>]&\d+/g
/** `2>/dev/null`, `2>$null` and `>/dev/null` discard output; they write no file. */
const DISCARDED = /(^|\s)\d?>>?\s*(?:\/dev\/null|\$null|NUL)(?=\s|$)/gi

/** Basenames of commands that may be invoked through an absolute SDK path. */
const basename = (word: string): string =>
  word.replace(/^.*[\\/]/, "").replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase()

/** One pattern against the words after the executable. */
function matches(words: readonly string[], pattern: string): boolean {
  const parts = pattern.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return false
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!
    const word = words[index]
    if (part.endsWith("*")) {
      const prefix = part.slice(0, -1)
      if (word === undefined) return prefix === ""
      if (!word.toLowerCase().startsWith(prefix.toLowerCase())) return false
      // A trailing `*` lets the line carry more arguments.
      return true
    }
    if (word === undefined || word.toLowerCase() !== part.toLowerCase()) return false
  }
  // The pattern is exact unless it ended in `*`.
  return words.length === parts.length
}

/** A script that publishes, deploys or installs, judged on each colon part. */
function isPublishing(script: string): boolean {
  if (!script) return false
  return script
    .toLowerCase()
    .split(":")
    .some((part) => PUBLISHING.test(part))
}

export function isRoutineCommand(command: string): boolean {
  const text = command
    .trim()
    .replace(FD_DUPLICATION, "")
    .replace(DISCARDED, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!text || SHELL_SYNTAX.test(text)) return false
  const words = text.split(" ")
  const head = words[0]!
  const pattern = DEFAULT_ROUTINE[basename(head)]
  if (!pattern) return false
  const rest = words.slice(1)
  const tool = basename(head)

  // A fetch, install or publish is never routine, however the table reads.
  if ((tool === "npm" || tool === "pnpm" || tool === "yarn" || tool === "bun") && rest[0] && MANAGER_RISK.test(rest[0])) {
    return false
  }
  if ((rest[0] === "run" || rest[0] === "run-script") && isPublishing(rest[1] ?? "")) return false
  if (tool === "cargo" && rest[0] === "publish") return false
  if ((tool === "dart" || tool === "flutter") && rest[0] === "pub") return false

  return pattern.some((entry) => matches(rest, entry))
}
