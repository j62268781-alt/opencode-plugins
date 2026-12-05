import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"

/** Two modes: full auto review and yolo (`full`). */
export const MODES = ["auto", "full"] as const
export const ModeSchema = z.enum(MODES)
export type PermissionMode = z.infer<typeof ModeSchema>

const SessionInput = z.object({ sessionID: z.string() })
const ModeInput = SessionInput.extend({ mode: ModeSchema })

export const PermissionModeCapsule = Rpc.define({
  id: "permission-mode",
  methods: {
    /** Current mode for a session; the server adopts a default for sessions that have none. */
    get: { input: SessionInput, output: ModeSchema },
    set: { input: ModeInput, output: ModeSchema },
    /** Default used for new sessions. */
    default: { input: z.object({}), output: ModeSchema },
    setDefault: { input: z.object({ mode: ModeSchema }), output: ModeSchema },
  },
  events: {
    changed: {
      schema: z.object({ sessionID: z.string(), mode: ModeSchema }),
    },
  },
})
