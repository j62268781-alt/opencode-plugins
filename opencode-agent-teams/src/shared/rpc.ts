/**
 * Typed RPC contract between the GUI part (Desktop panel) and the server part.
 * The server registers it via ctx.rpc.register; the panel calls
 * ctx.client.rpc(TeamsRpc). RPC events reach the bus as `rpc.agent-teams.<event>`.
 * `@opencode/plugin/rpc` (not the root) so the same contract file is loadable by the GUI bundle.
 */
import { Rpc } from "@opencode/plugin/rpc";
/** Summary row for the team picker. */
export interface TeamSummary {
  id: string;
  name: string;
  description?: string;
  captainSessionId: string;
  phase: "staged" | "running";
  halted?: boolean;
  active?: boolean;
  members: number;
  tasks: number;
  done: number;
  updatedAt: number;
}

const teamSummaryShape = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    description: { type: "string" },
    captainSessionId: { type: "string" },
    phase: { type: "string" },
    halted: { type: "boolean" },
    active: { type: "boolean" },
    members: { type: "number" },
    tasks: { type: "number" },
    done: { type: "number" },
    updatedAt: { type: "number" },
  },
  required: ["id", "name", "captainSessionId", "phase", "members", "tasks", "done", "updatedAt"],
} as const;

const inputTeamId = {
  type: "object",
  properties: { teamId: { type: "string" } },
  required: ["teamId"],
  additionalProperties: false,
} as const;

/** Panel-facing contract. `state` returns the raw durable team.json record. */
export const TeamsRpc = Rpc.define({
  id: "agent-teams",
  methods: {
    /** Teams known to this location, including archived records when requested. */
    list: {
      input: { type: "object", properties: { includeArchived: { type: "boolean" } }, additionalProperties: false },
      output: { type: "object", properties: { teams: { type: "array", items: teamSummaryShape } }, required: ["teams"] },
    },
    /** Full durable state of one team. */
    state: { input: inputTeamId, output: { type: "object", properties: { team: { type: "object" } }, required: ["team"] } },
    /** Recent mailbox traffic for one team (panel feed). */
    mail: { input: inputTeamId, output: { type: "object", properties: { messages: { type: "array", items: { type: "object" } } }, required: ["messages"] } },
    /** Approve a staged plan (panel Approve & Run). */
    approve: { input: inputTeamId, output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } },
  },
  events: {
    /** Emitted after every durable state write: { teamId, kind }. */
    changed: { schema: { type: "object", properties: { teamId: { type: "string" }, kind: { type: "string" } }, required: ["teamId", "kind"] } },
  },
});

export type TeamsRpcDefinition = typeof TeamsRpc;
