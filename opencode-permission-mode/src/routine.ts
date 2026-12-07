/**
 * Routine test and build commands, allowed without a review.
 *
 * Only a fixed set of script names counts: `npm test`, `npm run build`, `pytest`,
 * `cargo test`. An arbitrary script name (`npm run deploy`, `npm run clean`) is
 * not routine, because the only thing it reliably tells us is that the project
 * defined something with that name. A command with shell syntax is never routine;
 * the caller already receives one sub-command per resource, and this check keeps a
 * stray chain from being read as one.
 */

const SHELL_SYNTAX = /[;|&<>`$(){}\n\r]/
/** `2>&1` duplicates a file descriptor; it opens and writes no file. */
const FD_DUPLICATION = /\d*[<>]&\d+/g
/** Script names that mean "check the code", never "publish or deploy it". */
const SAFE_SCRIPT = new Set(["test", "lint", "build", "typecheck", "type-check", "check", "compile"])
const MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"])
const PYTHON = new Set(["python", "python3", "python2", "py"])

export function isRoutineCommand(command: string): boolean {
  const text = command.trim().replace(FD_DUPLICATION, "")
  if (!text || SHELL_SYNTAX.test(text)) return false
  const words = text.split(/\s+/)
  const [head, sub, third] = words

  if (head === "pytest" || head === "tsc") return true
  if (PYTHON.has(head) && sub === "-m" && third === "pytest") return true
  if (head === "cargo" && (sub === "test" || sub === "check" || sub === "build")) return true
  if (head === "go" && sub === "test") return true
  if (head === "npx" && sub === "tsc") return true
  if (!MANAGERS.has(head)) return false
  if (sub === "test") return true
  if (sub === "run" || sub === "run-script") return SAFE_SCRIPT.has(third ?? "")
  return false
}
