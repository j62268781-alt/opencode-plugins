import type { ArrayValue, Assignment, Command, CommandArgument, Word } from "unbash"
import { parsedCommands } from "./tokens.js"

/** A word of a command as the text it will expand to; an array expansion names no path. */
function wordValue(arg: Assignment["value"] | CommandArgument | string | undefined): string | undefined {
  if (typeof arg === "string") return arg
  if (arg === undefined) return undefined
  if (arg.type === "Word") return arg.value
  // `KEY=~/.ssh/id_rsa cmd` sends the assigned value, not the name.
  return arg.type === "Assignment" ? wordValue(arg.value) : undefined
}

/**
 * Flags whose value is a file to read when it is spelled `@path` or `key=@path`
 * (`curl -d @.env`, `gh api -f x=@.env`). A header or a build argument that
 * happens to contain `=@` names no file.
 */
const READS_FILE_ARGUMENT = new Set([
  "-d",
  "--data",
  "--data-ascii",
  "--data-binary",
  "--data-raw",
  "--data-urlencode",
  "--json",
  "-T",
  "--upload-file",
  "-F",
  "--form",
  "--form-string",
  "-f",
  "--field",
  "--raw-field",
  "--input",
  "--from-file",
  "--env-file",
  "--secret",
  "--mount",
  "--file",
  "--config",
  "-K",
])

/** Whether a word is one of those flags, including its `--flag=value` spelling. */
function readsFileArgument(value: string): boolean {
  const flag = value.indexOf("=")
  return READS_FILE_ARGUMENT.has(flag > 0 ? value.slice(0, flag) : value)
}

/**
 * The flag a prefix spells: a long option keeps its whole name, a short one is
 * its first two characters (`-Ffile=` names `-F`), and a trailing `=` goes.
 */
function flagName(prefix: string): string | undefined {
  if (!prefix.startsWith("-")) return undefined
  const flag = prefix.endsWith("=") ? prefix.slice(0, -1) : prefix
  if (flag === "-" || flag === "--") return undefined
  return flag.startsWith("--") ? flag : flag.slice(0, 2)
}

/**
 * The forms of one word that can name a file. A read-file flag names its value
 * however it is spelled — `-d @.env`, `-d@.env`, `-Ffile=@.env`,
 * `--from-file=key=.env` — and a bare `@path` with no flag (`-T @.env`) names
 * one too. A `key=@path` only does when the same command carries a read-file
 * flag, so `curl -H 'X=@.env'` stays a header.
 */
function pathFormsShallow(value: string, readsFile: boolean): string[] {
  const out: string[] = [value]
  const at = value.indexOf("@")
  const equals = value.indexOf("=")
  const gluedFlag = at > 0 ? flagName(value.slice(0, at)) : undefined
  if (gluedFlag && READS_FILE_ARGUMENT.has(gluedFlag)) out.push(value.slice(at + 1))
  // A read-file flag names every value it is handed, so every `=` starts one.
  const equalsFlag = equals > 0 ? flagName(value.slice(0, equals)) : undefined
  if (equalsFlag && READS_FILE_ARGUMENT.has(equalsFlag)) {
    for (let index = equals; index >= 0 && index < value.length; index = value.indexOf("=", index + 1)) {
      out.push(value.slice(index + 1))
    }
  }
  const forms = [value]
  if (equals > 0) forms.push(value.slice(equals + 1))
  for (const form of forms) {
    if (!out.includes(form)) out.push(form)
    if (!form.startsWith("@") || form.length < 2) continue
    const bare = form === value && equals < 0
    if (bare || readsFile) out.push(form.slice(1))
  }
  return out
}

/**
 * A read-file flag can hand over a composite value — `--secret id=x,src=.env`,
 * `--mount type=bind,source=.env` — so every comma-separated part is another
 * chance to name a credential. One level only: the parts are not split again.
 */
function pathForms(value: string, readsFile: boolean): string[] {
  const out = pathFormsShallow(value, readsFile)
  const equals = value.indexOf("=")
  const namedFlag = equals > 0 ? flagName(value.slice(0, equals)) : undefined
  if (!readsFile && !(namedFlag && READS_FILE_ARGUMENT.has(namedFlag))) return out
  for (const part of value.split(",")) {
    if (!part || part === value) continue
    for (const form of pathFormsShallow(part, readsFile)) {
      if (!out.includes(form)) out.push(form)
    }
  }
  return out
}

/**
 * Every word of a command that can name a file: the arguments, the redirect
 * targets, and both halves of `--flag=value`. The values are not classified
 * here — `sensitivePath` decides whether one of them is a credential.
 */
function fromCommands(commands: readonly Command[]): string[] {
  const values: string[] = []
  for (const cmd of commands) {
    const args = cmd.args.map(wordValue).filter((value): value is string => Boolean(value))
    const readsFile = args.some(readsFileArgument)
    for (const redirect of cmd.redirects) {
      if (redirect.type !== "Redirect") continue
      const target = wordValue(redirect.target)
      if (target) values.push(...pathForms(target, readsFile))
    }
    for (const value of args) values.push(...pathForms(value, readsFile))
  }
  return values
}

/** A token scan for a command unbash cannot parse; a quote is a token boundary, not data. */
const FALLBACK_TOKEN = /[^\s;|&<>()"'`]+/g

/** The words a shell command sends to a file, for the credential-path check. */
export function commandPaths(source: string): string[] {
  const commands = parsedCommands(source)
  if (commands) return fromCommands(commands)
  return (source.match(FALLBACK_TOKEN) ?? []).flatMap((form) => pathForms(form, true))
}
