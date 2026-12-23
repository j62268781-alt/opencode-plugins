/**
 * The decision log: one JSONL line per permission decision, plus the user's
 * answers and the retries they approved.
 *
 * It exists to answer a single question with data instead of guesswork: which
 * shell commands keep costing the user a review or an approval, and are safe
 * enough to add to `autoMode.rules`? The log is a sidecar file, private to
 * the user (mode 0600), best effort: a failing write never blocks or changes a
 * permission decision.
 *
 * The same mechanism backs "allow on retry": a command the user already
 * approved is recorded as a session override, so asking again for the exact
 * command becomes unnecessary.
 */
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export type DecisionOutcome = "allow" | "ask" | "deny" | "unavailable"

/** Where in the pipeline the decision was taken. */
export type DecisionGate =
  | "concrete-allow-rule"
  | "edit-inside"
  | "read-only"
  | "routine"
  | "configured-rule"
  | "trusted"
  | "plain-shell"
  | "outside-write"
  | "protected-write"
  | "destructive"
  | "reviewer"
  | "fallback"
  | "review-unavailable"
  | "user-retry"
  | "segments"
  | "scratch-write"
  | "self-approval"
  | "sensitive-path"
  | "other"

export type DecisionSource = "deterministic" | "reviewer" | "fallback" | "user"

export interface DecisionEntry {
  readonly v: 1
  readonly type: "decision"
  readonly id: string
  readonly ts: string
  readonly sessionID: string
  readonly action: string
  readonly commands: readonly string[]
  readonly outcome: DecisionOutcome
  readonly gate: DecisionGate
  readonly reason?: string
  readonly mode: string
  readonly agent?: string
  readonly source: DecisionSource
  /** Reviewer models and verdicts, when the reviewer decided this call. */
  readonly reviewer?: Readonly<Record<string, unknown>>
  readonly directory?: string
}

export interface ReplyEntry {
  readonly v: 1
  readonly type: "reply"
  readonly id: string
  readonly ts: string
  readonly sessionID: string
  readonly reply: "once" | "always" | "reject"
  /** The decision entry the user answered. */
  readonly decisionID?: string
  readonly commands: readonly string[]
  readonly action: string
  readonly outcome: DecisionOutcome
}

export type LogRecord = DecisionEntry | ReplyEntry

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024
const DEFAULT_RING = 200
const MAX_COMMAND_LENGTH = 2_000

export interface LogSettings {
  /** Write the sidecar. `false` keeps only the in-memory ring, so retry still works. */
  readonly enabled: boolean
  readonly path: string
  /** Log decisions that passed, not only the denials. Useful while evaluating what to open. */
  readonly includeAllowed: boolean
  readonly maxBytes: number
  readonly ringSize: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** OpenCode's data directory, honouring XDG on Linux. */
export function defaultLogPath(): string {
  const base = process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), ".local", "share")
  return path.join(base, "opencode", "permission-mode", "decisions.jsonl")
}

function resolvePath(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : ""
  if (!text) return defaultLogPath()
  const expanded = text.startsWith("~/") ? path.join(os.homedir(), text.slice(2)) : text
  return path.resolve(expanded)
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback
}

/** `log: { enabled, path, includeAllowed, maxBytes, ringSize }`. Off by default: it records commands. */
export function logSettings(options: unknown): LogSettings {
  const value = isRecord(options) ? options : {}
  const configured = isRecord(value.log) ? value.log : {}
  return {
    enabled: configured.enabled === true,
    path: resolvePath(configured.path),
    includeAllowed: configured.includeAllowed === true,
    maxBytes: positiveNumber(configured.maxBytes, DEFAULT_MAX_BYTES),
    ringSize: Math.min(5_000, positiveNumber(configured.ringSize, DEFAULT_RING)),
  }
}

/** One command as stored: single-line and bounded, so the JSONL stays greppable. */
export function normalizeCommand(command: string): string {
  const text = command.replace(/\s+/g, " ").trim()
  return text.length <= MAX_COMMAND_LENGTH ? text : `${text.slice(0, MAX_COMMAND_LENGTH)}…[truncated]`
}

/** The first two words of the first simple command, the unit the stats group by. */
export function commandPrefix(command: string): string {
  const line = command.trim().replace(/\s+/g, " ")
  const first = line.split(/(?:&&|\|\||[;|])/)[0] ?? line
  const words = first.split(" ").filter((word) => word.length > 0 && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word))
  // Case is kept: a path prefix is easier to read, and a command shows up as it is typed.
  return words.slice(0, 2).join(" ") || "(empty)"
}

export interface CommandStat {
  readonly prefix: string
  readonly allow: number
  readonly ask: number
  readonly deny: number
  readonly unavailable: number
  /** The user approved this command at a prompt, once or always. */
  readonly approved: number
  readonly rejected: number
  readonly lastSeen: string
}

export interface DecisionStats {
  readonly total: number
  readonly outcomes: Readonly<Record<string, number>>
  readonly gates: Readonly<Record<string, number>>
  readonly commands: readonly CommandStat[]
  /** Asked at least once, approved at least once, never denied: candidates for `autoMode.rules`. */
  readonly candidates: readonly CommandStat[]
}

function parseLine(line: string): LogRecord | undefined {
  const text = line.trim()
  if (!text) return undefined
  try {
    const value: unknown = JSON.parse(text)
    if (!isRecord(value) || value.v !== 1) return undefined
    return value as unknown as LogRecord
  } catch {
    return undefined
  }
}

export function readLog(file: string, limit = 500): LogRecord[] {
  let text: string
  try {
    text = fs.readFileSync(file, "utf8")
  } catch {
    return []
  }
  const lines = text.split("\n").filter((line) => line.trim().length > 0)
  return lines
    .slice(-limit)
    .map(parseLine)
    .filter((record): record is LogRecord => record !== undefined)
}

export function statsFor(records: readonly LogRecord[]): DecisionStats {
  const outcomes: Record<string, number> = {}
  const gates: Record<string, number> = {}
  const commands = new Map<string, { allow: number; ask: number; deny: number; unavailable: number; approved: number; rejected: number; lastSeen: string }>()
  const bump = (map: Record<string, number>, key: string) => void (map[key] = (map[key] ?? 0) + 1)

  /** `commands` feeds shell rules, so only shell actions take part; other gates still count. */
  const isShell = (action: string) => action === "shell" || action === "bash"
  for (const record of records) {
    if (record.type === "reply") {
      if (!isShell(record.action)) continue
      for (const command of record.commands) {
        const prefix = commandPrefix(command)
        const entry = commands.get(prefix) ?? { allow: 0, ask: 0, deny: 0, unavailable: 0, approved: 0, rejected: 0, lastSeen: record.ts }
        if (record.reply === "reject") entry.rejected += 1
        else entry.approved += 1
        entry.lastSeen = record.ts
        commands.set(prefix, entry)
      }
      continue
    }
    bump(outcomes, record.outcome)
    bump(gates, record.gate)
    if (!isShell(record.action)) continue
    for (const command of record.commands) {
      const prefix = commandPrefix(command)
      const entry = commands.get(prefix) ?? { allow: 0, ask: 0, deny: 0, unavailable: 0, approved: 0, rejected: 0, lastSeen: record.ts }
      entry[record.outcome] += 1
      entry.lastSeen = record.ts
      commands.set(prefix, entry)
    }
  }

  const list = [...commands.entries()]
    .map(([prefix, value]) => ({ prefix, ...value }))
    .sort((a, b) => b.ask + b.deny - (a.ask + a.deny) || a.prefix.localeCompare(b.prefix))

  return {
    total: records.filter((record) => record.type === "decision").length,
    outcomes,
    gates,
    commands: list,
    candidates: list.filter((entry) => entry.deny === 0 && entry.ask > 0 && entry.approved > 0).slice(0, 20),
  }
}

/**
 * The sidecar writer. One instance per plugin load; appends are synchronous and
 * best effort so a decision is never delayed by a disk problem.
 */
export class DecisionLog {
  private readonly ring: LogRecord[] = []
  private readonly settings: LogSettings

  constructor(settings: LogSettings) {
    this.settings = settings
  }

  get file(): string {
    return this.settings.path
  }

  /**
   * Whether a decision belongs in the file.
   *
   * A denial, a hand-over and a user reply are always written. An allow is written
   * only when a reviewer produced it — that is the call that cost a model request,
   * and the one the user reads the log to count. A deterministic allow (a read, a
   * routine check, a rule) is already re-derivable from the code, so writing it
   * would only bloat the file. `includeAllowed` turns the full trace back on.
   */
  keeps(entry: DecisionEntry): boolean {
    if (this.settings.includeAllowed) return true
    if (entry.outcome !== "allow") return true
    return entry.source === "reviewer"
  }

  record(entry: DecisionEntry): void {
    this.push(entry)
    if (!this.settings.enabled || !this.keeps(entry)) return
    this.append(entry)
  }

  reply(entry: ReplyEntry): void {
    this.push(entry)
    if (!this.settings.enabled) return
    this.append(entry)
  }

  /** The decision entry still in the ring, for a retry request. */
  find(id: string): DecisionEntry | undefined {
    const local = this.ring.find((record): record is DecisionEntry => record.type === "decision" && record.id === id)
    if (local) return local
    if (!this.settings.enabled) return undefined
    const recent = readLog(this.settings.path).reverse()
    return recent.find((record): record is DecisionEntry => record.type === "decision" && record.id === id)
  }

  recent(limit = 50): LogRecord[] {
    const capped = Math.max(1, Math.min(limit, 500))
    if (this.settings.enabled) {
      const file = readLog(this.settings.path, capped)
      if (file.length > 0) return file
    }
    return this.ring.slice(-capped)
  }

  stats(limit = 5_000): DecisionStats {
    const records = this.settings.enabled ? readLog(this.settings.path, limit) : this.ring
    return statsFor(records.length > 0 ? records : this.ring)
  }

  private push(record: LogRecord): void {
    this.ring.push(record)
    if (this.ring.length > this.settings.ringSize) this.ring.splice(0, this.ring.length - this.settings.ringSize)
  }

  private append(record: LogRecord): void {
    try {
      const file = this.settings.path
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      this.rotate()
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    } catch {
      // A failing sidecar never blocks or changes a permission decision.
    }
  }

  /** One previous generation is kept, so a rotation never loses the newest data. */
  private rotate(): void {
    const file = this.settings.path
    let size: number
    try {
      size = fs.statSync(file).size
    } catch {
      return
    }
    if (size < this.settings.maxBytes) return
    try {
      fs.renameSync(file, `${file}.1`)
    } catch {
      // Another instance rotated first; the append continues on the fresh file.
    }
  }
}

/** A note that the user answered a prompt: approve once, approve for the session, reject. */
export function replyEntry(input: {
  sessionID: string
  reply: "once" | "always" | "reject"
  decisionID?: string
  commands: readonly string[]
  action: string
  outcome: DecisionOutcome
}): ReplyEntry {
  return {
    v: 1,
    type: "reply",
    id: randomUUID(),
    ts: new Date().toISOString(),
    sessionID: input.sessionID,
    reply: input.reply,
    ...(input.decisionID ? { decisionID: input.decisionID } : {}),
    commands: input.commands.map(normalizeCommand),
    action: input.action,
    outcome: input.outcome,
  }
}
/** A decision entry from the pieces the hook already has. */
export function decisionEntry(input: {
  sessionID: string
  action: string
  commands: readonly string[]
  outcome: DecisionOutcome
  gate: DecisionGate
  reason?: string
  mode: string
  agent?: string
  source: DecisionSource
  reviewer?: Readonly<Record<string, unknown>>
  directory?: string
}): DecisionEntry {
  return {
    v: 1,
    type: "decision",
    id: randomUUID(),
    ts: new Date().toISOString(),
    sessionID: input.sessionID,
    action: input.action,
    commands: input.commands.map(normalizeCommand),
    outcome: input.outcome,
    gate: input.gate,
    ...(input.reason ? { reason: input.reason } : {}),
    mode: input.mode,
    ...(input.agent ? { agent: input.agent } : {}),
    source: input.source,
    ...(input.reviewer ? { reviewer: input.reviewer } : {}),
    ...(input.directory ? { directory: input.directory } : {}),
  }
}
