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
const AWK_PROGRAM_OPTION = /^(?:-[filE](?:$|=|\S)|--(?:file|include|load)(?:=|$))/
/** Options whose value is the next word, so the program is not that word. */
const AWK_VALUE_OPTION = /^(?:-F|-v|-W|--field-separator|--assign)(?:=|$)/
/** A value option whose value is glued to the flag: `-F:`, `--assign=x=1`. */
const AWK_ATTACHED_VALUE = /^(?:-[FvW]\S+|--(?:field-separator|assign)=)/
/** `system()`, a pipe into a program, a redirect to a file, or `close()` on one. */
const AWK_SIDE_EFFECT =
  /(?:^|[^.\w])system\s*\(|\bgetline\b|\bclose\s*\(|\bfflush\s*\(|>>?\s*(?:\(\s*)?[A-Za-z0-9_$"']|["']\s*\|/

/**
 * Awk comments are text to the end of the line; a string or regexp cannot span
 * an unescaped newline. Strip comments while tracking both so a `#` or `/` in
 * data is left alone and a quote in a comment cannot leak into the next line.
 */
function awkWithoutComments(program: string): string {
  let out = ""
  let quote = ""
  let inRegexp = false
  for (let index = 0; index < program.length; index++) {
    const char = program[index]!
    if (quote) {
      out += char
      if (char === "\\" && index + 1 < program.length) out += program[++index]
      else if (char === quote || char === "\n") quote = ""
      continue
    }
    if (inRegexp) {
      out += char
      if (char === "\\" && index + 1 < program.length) out += program[++index]
      else if (char === "/" || char === "\n") inRegexp = false
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      out += char
      continue
    }
    if (char === "#") {
      while (index < program.length && program[index] !== "\n") index++
      if (index < program.length) out += "\n"
      continue
    }
    if (char === "/") {
      let previous = out.length - 1
      while (previous >= 0 && /\s/.test(out[previous]!)) previous--
      if (previous < 0 || /[({=!,;:~]/.test(out[previous]!)) inRegexp = true
    }
    out += char
  }
  return out
}

/**
 * A single `|` starts awk's command pipe; `||` is boolean logic and a pipe inside
 * a string or regexp is data. Keep this scan small rather than treating every
 * vertical bar as execution.
 */
function awkHasCommandPipe(program: string): boolean {
  let quote = ""
  let inRegexp = false
  for (let index = 0; index < program.length; index++) {
    const char = program[index]!
    if (quote) {
      if (char === "\\") index++
      else if (char === quote || char === "\n") quote = ""
      continue
    }
    if (inRegexp) {
      if (char === "\\") index++
      else if (char === "/" || char === "\n") inRegexp = false
      continue
    }
    if (char === "#") {
      while (index < program.length && program[index] !== "\n") index++
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char === "/") {
      let previous = index - 1
      while (previous >= 0 && /\s/.test(program[previous]!)) previous--
      if (previous < 0 || /[({=!,;:~]/.test(program[previous]!)) inRegexp = true
      continue
    }
    if (char !== "|") continue
    if (program[index - 1] === "|" || program[index + 1] === "|") continue
    let next = index + 1
    if (program[next] === "&") next++
    while (next < program.length && /\s/.test(program[next]!)) next++
    if (/[A-Za-z_$"'(]/.test(program[next] ?? "")) return true
  }
  return false
}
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
 * awk's options can sit before the program; a value option consumes the next
 * word so it is not mistaken for the program.
 */
function awkExecution(args: readonly string[]): string | undefined {
  let programSeen = false
  const sideEffect = (program: string) => {
    const code = awkWithoutComments(program)
    return AWK_SIDE_EFFECT.test(code) || awkHasCommandPipe(code) ? program.trim().slice(0, 80) : undefined
  }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === "--") {
      if (programSeen) return undefined
      const program = args[index + 1]
      return program === undefined ? undefined : sideEffect(program)
    }
    if (arg.startsWith("-") && arg !== "-") {
      if (AWK_PROGRAM_OPTION.test(arg)) return arg
      if (arg === "-e" || arg === "--source") {
        const program = args[++index]
        if (program === undefined) continue
        programSeen = true
        const hit = sideEffect(program)
        if (hit) return hit
        continue
      }
      if (arg.startsWith("--source=")) {
        programSeen = true
        const hit = sideEffect(arg.slice("--source=".length))
        if (hit) return hit
        continue
      }
      if (arg.startsWith("-e") && !arg.startsWith("--")) {
        programSeen = true
        const hit = sideEffect(arg.slice(2))
        if (hit) return hit
        continue
      }
      if (AWK_VALUE_OPTION.test(arg) && !AWK_ATTACHED_VALUE.test(arg)) {
        index++
        continue
      }
      continue
    }
    if (programSeen) return undefined
    return sideEffect(arg)
  }
  return undefined
}

/** GNU sed's `e` command and `s///e` flag run a shell command. */
function sedScriptExecutes(script: string): boolean {
  let index = 0
  const skipWhitespace = () => {
    while (index < script.length && /\s/.test(script[index]!)) index++
  }
  const skipAddress = (): boolean => {
    skipWhitespace()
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
    skipWhitespace()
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
      skipWhitespace()
      if (script[index] === ",") {
        index++
        skipAddress()
        skipWhitespace()
      }
    }
    while (index < script.length && (script[index] === "!" || /\s/.test(script[index]!))) index++
    if (index >= script.length) break
    const command = script[index]!
    index++
    if (command === "e" || command === "w" || command === "W") return true
    if (command === "s" || command === "y") {
      const delimiter = script[index]
      if (delimiter === undefined) return true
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
      if (!part()) return true
      if (command === "s") {
        if (!part()) return true
        let writes = false
        while (index < script.length && /[A-Za-z0-9]/.test(script[index]!)) {
          const flag = script[index]!
          if (flag === "e") return true
          if (flag === "w" || flag === "W") {
            index++
            while (index < script.length && script[index] !== ";" && script[index] !== "\n") {
              if (script[index] === "\\") index++
              index++
            }
            writes = true
            break
          }
          index++
        }
        if (!writes) {
          while (index < script.length && !/[;\n}]/.test(script[index]!)) index++
        }
      } else if (!part()) {
        return true
      }
      continue
    }
    if (":brtTvwWrR#".includes(command)) {
      while (index < script.length && script[index] !== ";" && script[index] !== "\n") index++
      continue
    }
    if (command === "a" || command === "i" || command === "c") {
      while (index < script.length && script[index] !== "\n") index++
      continue
    }
  }
  return false
}

/** Options that name a script file, or an inline script, before the positional program. */
function sedExecution(args: readonly string[]): string | undefined {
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
      if (arg === "--file" || arg.startsWith("--file=")) return arg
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
      if (file) return arg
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
  const hit = scripts.find(sedScriptExecutes)
  return hit !== undefined ? hit.trim().slice(0, 80) || "e" : undefined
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
  if (["awk", "gawk", "mawk", "nawk"].includes(root)) return awkExecution(args)
  if (root === "sed") return sedExecution(args)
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
