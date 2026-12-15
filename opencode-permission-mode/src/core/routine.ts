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
  npx: ["tsc*", "eslint*", "vitest*", "jest*"],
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

/**
 * Maven lifecycle goals that only build and check the project, plus the plugin
 * goals that do the same. `deploy` publishes, `release:*` bumps a version and
 * `dependency:get` fetches from a repository, so none of them is routine.
 */
const MAVEN_ROUTINE =
  /^(?:validate|compile|test|test-compile|package|verify|install|process-resources|process-classes|process-test-resources|generate-sources|generate-resources|generate-test-sources|generate-test-resources|resources|compiler:compile|compiler:testcompile|resources:resources|resources:testresources|surefire:test|jar:jar)$/i

/** Maven flags whose value is the next word rather than a goal. */
const MAVEN_VALUE_FLAG = new Set([
  "-s", "--settings", "-f", "--file", "-p", "--project", "-P", "--activate-profiles",
  "-pl", "--projects", "-T", "--threads", "-gs", "--global-settings",
  "-rf", "--resume-from", "-l", "--log-file", "-b", "--builder", "-t", "--toolchains", "-gt", "--global-toolchains",
])

const SHELL_SYNTAX = /[;|&<>`$(){}\n\r]/
/** `2>&1` duplicates a file descriptor; it opens and writes no file. */
const FD_DUPLICATION = /\d*[<>]&\d+/g
/** `2>/dev/null`, `2>$null` and `>/dev/null` discard output; they write no file. */
const DISCARDED = /(^|\s)\d?>>?\s*(?:\/dev\/null|\$null|NUL)(?=\s|$)/gi
/**
 * Any other redirect target. The target is a write the boundary checks already
 * judged before this table is consulted, so it does not change the program the
 * line runs: `mvn -q test > build.log` is still `mvn -q test`.
 */
const REDIRECT = /(^|\s)\d?>>?\s*(?:"[^"]*"|'[^']*'|[^\s"'`$\\;&|<>]+)/g
/**
 * Leading `NAME=value` words. A quoted value may hold spaces (`MAVEN_OPTS="-Xss32m
 * -Xmx2g"`), so the run is stripped before the line is split into words; a value
 * that expands something never reaches here, because `$` fails the syntax check.
 */
const ASSIGNMENTS = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s"'`$\\;&|<>()]*)\s+)+/

/** Basenames of commands that may be invoked through an absolute SDK path. */
const basename = (word: string): string =>
  word
    .replace(/^["']/, "")
    .replace(/["']$/, "")
    .replace(/^.*[\\/]/, "")
    .replace(/\.(?:exe|cmd|bat|ps1)$/i, "")
    .toLowerCase()

/** One pattern against the words after the executable. */
function matches(words: readonly string[], pattern: string): boolean {
  const parts = pattern.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return false
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!
    const word = words[index]
    if (part.endsWith("*")) {
      const prefix = part.slice(0, -1)
      if (prefix === "") return true
      if (word === undefined) return false
      const lower = word.toLowerCase()
      const wanted = prefix.toLowerCase()
      if (!lower.startsWith(wanted)) return false
      // A wildcard ends at a word boundary: `tsc*` covers `tsc --noEmit`, not
      // another executable such as `tscfoo` or `pytest_evil`.
      if (lower.length > wanted.length && /[A-Za-z0-9_.-]/.test(lower[wanted.length]!)) return false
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

/** `mvn -o -B -pl xk-core -DskipTests compile > log`: flags first, goals after. */
function isRoutineMaven(rest: readonly string[]): boolean {
  const goals: string[] = []
  for (let index = 0; index < rest.length; index++) {
    const word = rest[index]!
    if (word === "--") {
      goals.push(...rest.slice(index + 1))
      break
    }
    if (MAVEN_VALUE_FLAG.has(word)) {
      index++
      continue
    }
    if (word.startsWith("-")) continue
    goals.push(word)
  }
  return goals.length > 0 && goals.every((goal) => MAVEN_ROUTINE.test(goal))
}

export function isRoutineCommand(command: string): boolean {
  const text = command
    .trim()
    .replace(FD_DUPLICATION, "")
    .replace(DISCARDED, " ")
    .replace(REDIRECT, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!text || SHELL_SYNTAX.test(text)) return false
  // `JAVA_HOME=… MAVEN_OPTS="…" mvn test`: the assignments are environment, not the
  // program. They are removed as a run, before the split, because a quoted value may
  // hold spaces.
  const withoutEnvironment = text.replace(ASSIGNMENTS, "").trim()
  if (!withoutEnvironment) return false
  // An executable may be quoted, and the quoted path may hold spaces: the IntelliJ
  // Maven SDK path is one word as the shell sees it.
  const quote = withoutEnvironment[0]
  let head: string
  let tail: string
  if (quote === '"' || quote === "'") {
    const end = withoutEnvironment.indexOf(quote, 1)
    if (end < 0) return false
    head = withoutEnvironment.slice(1, end)
    tail = withoutEnvironment.slice(end + 1).trim()
  } else {
    const space = withoutEnvironment.indexOf(" ")
    head = space < 0 ? withoutEnvironment : withoutEnvironment.slice(0, space)
    tail = space < 0 ? "" : withoutEnvironment.slice(space + 1)
  }
  let rest = tail ? tail.split(" ") : []
  const tool = basename(head)

  // `mvn` and the wrapper script take lifecycle goals rather than subcommands, so
  // they are judged on the goals alone.
  if (tool === "mvn" || tool === "mvnw") return isRoutineMaven(rest)

  const pattern = DEFAULT_ROUTINE[tool]
  if (!pattern) return false

  // `npx -y eslint .`: the runner's own flags come before the tool it runs.
  if (tool === "npx" || tool === "pnpx" || tool === "bunx") {
    let index = 0
    while (index < rest.length) {
      const word = rest[index]!
      if (word === "-y" || word === "--yes" || word === "--no-install" || word === "--quiet") {
        index++
        continue
      }
      // `-p`/`--package` runs an arbitrary package, so it cannot inherit the
      // routine pattern of the tool that follows it.
      if (word === "-p" || word === "--package" || word.startsWith("--package=") || /^-p./.test(word)) {
        return false
      }
      break
    }
    rest = rest.slice(index)
  }

  // A fetch, install or publish is never routine, however the table reads.
  if (tool === "npm" || tool === "pnpm" || tool === "yarn" || tool === "bun") {
    if (rest[0] && MANAGER_RISK.test(rest[0])) return false
    if (isPublishing(rest[0] ?? "")) return false
    if ((rest[0] === "run" || rest[0] === "run-script") && isPublishing(rest[1] ?? "")) return false
  }
  if (tool === "cargo" && rest[0] === "publish") return false
  if ((tool === "dart" || tool === "flutter") && rest[0] === "pub") return false

  return pattern.some((entry) => matches(rest, entry))
}
