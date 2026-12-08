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
 * Every word of a command that can name a file: the arguments, the redirect
 * targets, and both halves of `--flag=value`. The values are not classified
 * here — `sensitivePath` decides whether one of them is a credential.
 */
function fromCommands(commands: readonly Command[]): string[] {
  const values: string[] = []
  for (const cmd of commands) {
    for (const redirect of cmd.redirects) {
      if (redirect.type !== "Redirect") continue
      const target = wordValue(redirect.target)
      if (target) values.push(target)
    }
    for (const arg of cmd.args) {
      const value = wordValue(arg)
      if (!value) continue
      values.push(value)
      const flag = value.indexOf("=")
      if (flag > 0) values.push(value.slice(flag + 1))
    }
  }
  return values
}

/** A token scan for a command unbash cannot parse; a quote is a token boundary, not data. */
const FALLBACK_TOKEN = /[^\s;|&<>()"'`]+/g

/** The words a shell command sends to a file, for the credential-path check. */
export function commandPaths(source: string): string[] {
  const commands = parsedCommands(source)
  if (commands) return fromCommands(commands)
  return source.match(FALLBACK_TOKEN) ?? []
}
