import { parsedCommands } from "./tokens.js"

/**
 * A flag is its own decision. `sort` reads, but `sort -o` writes; `git log` reads,
 * but `git -c core.pager=… log` runs a program the line does not name. The command
 * name is what an allowlist sees, so these two tables are what a rule, a trusted
 * prefix or the plain-shell check must not skip: a flagged line is a review.
 */

/** Flags whose next argument (or `=` value) names a file the command writes. */
const WRITE_FLAGS: Record<string, readonly string[]> = {
  sort: ["-o", "--output"],
  base64: ["-o", "--output"],
  base32: ["-o", "--output"],
  git: ["--output"],
}

/** Commands whose second positional argument is the output file. */
const OUTPUT_POSITIONAL = new Set(["uniq", "tsort"])

/** Options that take a value, so the value is not read as a positional argument. */
const VALUE_OPTIONS: Record<string, readonly string[]> = {
  uniq: ["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"],
}

function positional(args: readonly string[], valueOptions: readonly string[]): string[] {
  const out: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (valueOptions.includes(arg)) {
      index++
      continue
    }
    if (arg.startsWith("-") && arg !== "-") continue
    out.push(arg)
  }
  return out
}

/** Write targets that come from a flag or a second positional argument. */
export function flagWriteTargets(root: string, args: readonly string[]): string[] {
  const targets: string[] = []
  const flags = WRITE_FLAGS[root]
  if (flags) {
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]!
      const flag = flags.find((name) => arg === name || arg.startsWith(`${name}=`) || (name.length === 2 && arg.startsWith(name) && arg.length > 2))
      if (!flag) continue
      if (arg === flag) {
        if (args[index + 1]) targets.push(args[index + 1]!)
        index++
        continue
      }
      const value = arg.startsWith(`${flag}=`) ? arg.slice(flag.length + 1) : arg.slice(flag.length)
      if (value) targets.push(value)
    }
  }
  if (OUTPUT_POSITIONAL.has(root)) {
    const positionals = positional(args, VALUE_OPTIONS[root] ?? [])
    if (positionals.length > 1) targets.push(positionals[1]!)
  }
  return targets
}

/** Options that hand work to a program named elsewhere, or change the system. */
const GIT_EXEC_OPTION =
  /^(?:-c|--config|--config-env|--exec-path|-p|--paginate|--ext-diff|--filters|--open-files-in-pager|--textconv)(?:=|$)/
const TAR_EXEC_OPTION =
  /^(?:--to-command|--checkpoint-action|--use-compress-program|--info-script|--new-volume-script|--rsh-command|-I)(?:=|$)/
const AWK_PROGRAM_OPTION = /^(?:-f|--file|-i|--include|--load|-l|-E)(?:=|$)/
/** `system()`, a pipe into a program, a redirect to a file, or `close()` on one. */
const AWK_SIDE_EFFECT =
  /(?:^|[^.\w])system\s*\(|\|&?\s*["']|\bgetline\b|\bclose\s*\(|\bfflush\s*\(|>>?\s*[A-Za-z_$"']|["']\s*\|/
const FIND_WRITE_OPTION = /^-(?:delete|exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)$/

/** Options of `xargs`/`parallel` that take a value, so the value is not read as the command. */
const XARGS_VALUE_OPTION = /^(?:-a|-d|-E|-I|-L|-n|-P|-s|--arg-file|--delimiter|--eof|--max-args|--max-chars|--max-lines|--max-procs|--process-slot-var|--replace)(?:=|$)/

/**
 * A command xargs runs once per item. The item is on stdin, so the write target
 * cannot be read from the line: the command itself is the whole decision.
 */
const XARGS_RUNS = /^(?:rm|rmdir|mv|cp|install|rsync|tee|dd|truncate|touch|chmod|chown|ln|mkdir|tar|sed|sh|bash|zsh|dash|ksh|fish|node|python3?|perl|ruby|php|lua|eval|env|sudo|doas)(?:\.exe)?$/

/** The command a wrapper such as `xargs` runs, or undefined when it names none. */
function wrappedCommand(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (XARGS_VALUE_OPTION.test(arg)) {
      index++
      continue
    }
    if (arg.startsWith("-") || arg === "-") continue
    // `parallel rm ::: a b` ends the command at the argument separator.
    if (arg === ":::") return undefined
    return arg
  }
  return undefined
}

/**
 * Git's global options that take a value. The value is not an option and not the
 * subcommand, so the scan must consume it and keep looking: `git -C .. -c x=y log`
 * hides the `-c` behind a path, and that is still the whole decision.
 */
const GIT_VALUE_OPTION = new Set(["-C", "-c", "--config", "--config-env", "--git-dir", "--work-tree", "--namespace"])

/** The global options of git, which sit before the subcommand. */
function untilSubcommand(args: readonly string[]): { options: string[]; missing?: string } {
  const out: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (!arg.startsWith("-") || arg === "-") break
    // A glued `-cname=value` still names a config entry, which can run a program.
    const option = GIT_VALUE_OPTION.has(arg) ? arg : arg.startsWith("-c") && !arg.startsWith("--") ? "-c" : undefined
    out.push(option ?? arg)
    if (option === arg) {
      // A value option without its value proves nothing; the line is not a read.
      if (args[index + 1] === undefined) return { options: out, missing: arg }
      index++
    }
  }
  return { options: out }
}

/**
 * The flag that makes the command act rather than read, named for the log, or
 * undefined when the line is what the command name says it is.
 */
export function flagExecution(root: string, args: readonly string[]): string | undefined {
  if (root === "git") {
    const { options, missing } = untilSubcommand(args)
    return options.find((arg) => GIT_EXEC_OPTION.test(arg)) ?? missing
  }
  if (root === "tar" || root === "bsdtar" || root === "gtar") return args.find((arg) => TAR_EXEC_OPTION.test(arg))
  if (root === "sort") return args.find((arg) => /^--compress-program(?:=|$)/.test(arg))
  // `date -s` sets the clock, which no other tool can undo.
  if (root === "date") return args.find((arg) => /^(?:-s|--set)(?:=|$)/.test(arg))
  if (root === "find") return args.find((arg) => FIND_WRITE_OPTION.test(arg))
  // `find . -name '*.log' | xargs rm` writes what the first command lists.
  if (root === "xargs" || root === "parallel") {
    const command = wrappedCommand(args)
    const name = command?.toLowerCase().replace(/^.*[\\/]/, "")
    if (name && XARGS_RUNS.test(name)) return command
  }
  if (["awk", "gawk", "mawk", "nawk"].includes(root)) {
    const programFile = args.find((arg) => AWK_PROGRAM_OPTION.test(arg))
    if (programFile) return programFile
    const program = args.find((arg) => !arg.startsWith("-"))
    if (program && AWK_SIDE_EFFECT.test(program)) return program.trim().slice(0, 80)
  }
  return undefined
}

/** The same check for a whole line, with the tokenizer the shell tool gives us. */
export function executionFlag(source: string): string | undefined {
  for (const cmd of parsedCommands(source) ?? []) {
    const root = (cmd.name?.value ?? "").toLowerCase().replace(/^.*[\\/]/, "").replace(/\.(?:exe|cmd|bat)$/, "")
    const args = cmd.args.flatMap((arg) => (arg.type === "Word" ? [arg.value] : []))
    const flag = flagExecution(root, args)
    if (flag) return flag
  }
  return undefined
}
