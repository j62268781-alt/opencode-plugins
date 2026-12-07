/** Shared runtime handle threaded through the server part (typed against @opencode/plugin 2.4.x). */
import type { Plugin } from "@opencode/plugin";
import type { Workspace } from "./state.ts";
import type { PluginConfig } from "./config.ts";

export type ServerCtx = Plugin.Context;

/** Tool execute context fields we rely on (subset of Tool.Context). */
export interface ToolContext {
  sessionID: string;
  agent: string;
  messageID: string;
  signal?: AbortSignal;
}

export interface ServerRuntime {
  ctx: ServerCtx;
  location: string;
  workspace: Workspace;
  options: PluginConfig;
  /** Permission rules applied to member sessions at creation (opencode `{action, resource, effect}`). */
  memberPermissions: { action: string; resource: string; effect: "allow" | "deny" | "ask" }[];
  /** member sessionID → team member marker (null = resolved as not-a-member). */
  markerCache: Map<string, { teamId: string; member: string } | null>;
  /** member sessionID → live execution state, rebuilt from the bus. */
  live: Map<string, "running" | "idle">;
  /** True until the first live edge proves this process observes current state. */
  cold: boolean;
  /** Set when members fell back to the default agent (install pending / host restart needed). */
  memberAgentHint: string | undefined;
  rpcEvents: { emit(name: "changed", data: unknown): Promise<void> } | undefined;
  /** Diagnostics ring buffer (plugins must stay silent in the TUI); read via the `diag` RPC-less dump in README. */
  log(message: string): void;
  readonly diag: string[];
}
