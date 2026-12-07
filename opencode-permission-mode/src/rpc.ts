import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"

/** Two modes: full auto review and yolo (`full`). */
export const MODES = ["auto", "full"] as const
export const ModeSchema = z.enum(MODES)
export type PermissionMode = z.infer<typeof ModeSchema>

const SessionInput = z.object({ sessionID: z.string() })
const ModeInput = SessionInput.extend({ mode: ModeSchema })

const DecisionRecord = z.record(z.string(), z.unknown())
const CommandStatSchema = z.object({
  prefix: z.string(),
  allow: z.number(),
  ask: z.number(),
  deny: z.number(),
  unavailable: z.number(),
  approved: z.number(),
  rejected: z.number(),
  lastSeen: z.string(),
})
const RecentInput = z.object({
  limit: z.number().optional(),
  denialsOnly: z.boolean().optional(),
})
const StatsInput = z.object({
  limit: z.number().optional(),
  /** Read the last decisions again instead of the cached stats. */
  refresh: z.boolean().optional(),
})
const StatsOutput = z.object({
  total: z.number(),
  outcomes: z.record(z.string(), z.number()),
  gates: z.record(z.string(), z.number()),
  commands: z.array(CommandStatSchema),
  candidates: z.array(CommandStatSchema),
})
const RetryInput = z.object({
  sessionID: z.string(),
  /** A decision id from `recent`, or an explicit command. */
  id: z.string().optional(),
  command: z.string().optional(),
})
const RetryOutput = z.object({ commands: z.array(z.string()) })

export const PermissionModeCapsule = Rpc.define({
  id: "permission-mode",
  methods: {
    /** Current mode for a session; the server adopts a default for sessions that have none. */
    get: { input: SessionInput, output: ModeSchema },
    set: { input: ModeInput, output: ModeSchema },
    /** Default used for new sessions. */
    default: { input: z.object({}), output: ModeSchema },
    setDefault: { input: z.object({ mode: ModeSchema }), output: ModeSchema },
    /** The tail of the decision log, newest last, so the user can pick one to approve. */
    recent: { input: RecentInput, output: z.array(DecisionRecord) },
    /** Grouped counts: which commands keep asking, and which ones look safe to trust. */
    stats: { input: StatsInput, output: StatsOutput },
    /** Allow the exact commands of a logged decision for the rest of the session. */
    allowRetry: { input: RetryInput, output: RetryOutput },
  },
  events: {
    changed: {
      schema: z.object({ sessionID: z.string(), mode: ModeSchema }),
    },
  },
})
