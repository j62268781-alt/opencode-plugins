import { Plugin } from "@opencode/plugin"
import { PermissionModeCapsule, ModeSchema, type PermissionMode } from "./rpc.js"
import { presetRules, rulesFor } from "./core/presets.js"
import { memoryEntry } from "./core/trusted.js"
import { prefixRules } from "./core/rules.js"
import { scratchRoots } from "./core/paths.js"
import { classify, type DecisionSettings } from "./core/classify.js"
import {
  decisionEntry, DecisionLog, logSettings, normalizeCommand, replyEntry,
  type DecisionGate, type DecisionOutcome, type DecisionSource,
} from "./log.js"
import {
  DENIAL_GUIDANCE, consumePendingRetry, fallbackMessage, initialState,
  recordAllow, recordBlock, recordFallbackApprove, recordUnavailable,
  shouldFallback, unavailableMessage, type DenialState, type FallbackReason,
} from "./review/tracking.js"
import { review } from "./review/review.js"
import { projectUserContext, reviewerSettings } from "./review/reviewer.js"

type Context = Plugin.Context

const MODE_KEY = "permission/default-mode"
const META_KEY = "capsule.permissionMode"
/** Commands the user approved with "always" or by retrying, so a resumed session keeps them. */
const APPROVED_KEY = "capsule.permissionMode.approved"
const MAX_APPROVED = 50

function safe(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null"
  } catch {
    return String(value)
  }
}

/** The `autoMode` option group, as written, without validating it again. */
function autoModeOptions(options: unknown): Record<string, unknown> | undefined {
  const autoMode = (options as Record<string, unknown> | undefined)?.autoMode
  return autoMode !== null && typeof autoMode === "object" ? (autoMode as Record<string, unknown>) : undefined
}

/**
 * The prompt for a deterministic ask. The reason is logged on its own, so only
 * the gates whose message carries it repeat it here.
 */
function askMessage(gate: DecisionGate, reason: string, action: string): string {
  if (gate === "outside-write") {
    return action === "edit" || action === "write" || action === "patch"
      ? "Writing outside the workspace needs your approval"
      : `Writing outside the workspace needs your approval: ${reason}`
  }
  if (gate === "protected-write") {
    return action === "edit" || action === "write" || action === "patch"
      ? "Writing to a protected file needs your approval"
      : `Writing to a protected file needs your approval: ${reason}`
  }
  if (gate === "self-approval") {
    return "Changing the permission mode or approving a retry is your decision, not the agent's"
  }
  if (gate === "configured-rule") return `A configured rule requires your approval: "${reason}".`
  return reason
}

/** The denial shown to the agent; a rule block names the prefix it matched. */
function denyMessage(gate: DecisionGate, reason: string): string {
  if (gate === "configured-rule") return `Blocked by a configured rule: "${reason}".`
  if (gate === "sensitive-path") {
    return `Blocked: ${reason} holds a credential or a secret. Do not read it through another tool, another command, or a script.`
  }
  return reason
}

export default Plugin.define({
  id: "permission-mode",
  async setup(ctx) {
    // User-owned options only. Workspace config must never be able to widen these lists.
    const reviewConfig = reviewerSettings(ctx.options)
    const decisionSettings: DecisionSettings = {
      safeDelete: reviewConfig.safeDelete,
      // Writes under these roots cross the workspace boundary on purpose: build
      // output, a download, a temp file. Empty unless `autoMode.scratchPaths` names them.
      scratch: scratchRoots(autoModeOptions(ctx.options)?.scratchPaths),
      // Prefix rules with a decision, most restrictive wins.
      prefixRules: prefixRules(ctx.options),
      // `autoMode.inlineScripts: "read-only"` lets a `node -e` / `python -c` one-liner
      // whose code only reads skip the reviewer. Off by default: a write behind
      // indirection is invisible to the static check.
      readOnlyInlineScripts: autoModeOptions(ctx.options)?.inlineScripts === "read-only",
    }
    // `"debug": true` writes the decision path to the server log, so a surprising
    // ask or deny can be explained without reading the source.
    const debug = (ctx.options as Record<string, unknown> | undefined)?.debug === true
    const trace = (message: string, data?: unknown) => {
      if (debug) console.error(`[permission-mode] ${message}${data === undefined ? "" : ` ${safe(data)}`}`)
    }

    // The decision log and its retry list. Off by default; the user turns it on to
    // collect the data that decides which commands are worth trusting.
    const log = new DecisionLog(logSettings(ctx.options))
    const configuredDefault = ModeSchema.safeParse(
      (ctx.options as Record<string, unknown> | undefined)?.defaultMode,
    )

    const modes = new Map<string, PermissionMode>()
    const denial = new Map<string, DenialState>()
    /** Commands approved with "always" or by retry in this session, as prefixes. */
    const approved = new Map<string, string[][]>()
    /**
     * The same approvals for commands a prefix cannot express (`2>/dev/null`, `a | b`).
     * They are matched against the whole command line, never as a prefix.
     */
    const exactApproved = new Map<string, Set<string>>()
    /** The call handed to the user, awaiting their reply, and its log entry. */
    const pendingAsk = new Map<string, { resources: readonly string[]; entryID: string; action: string }>()

    let emit:
      | ((name: "changed", data: { sessionID: string; mode: PermissionMode }) => Promise<void>)
      | undefined

    const defaultMode = async (): Promise<PermissionMode> => {
      const stored = await ctx.storage.get(MODE_KEY)
      const parsed = ModeSchema.safeParse(stored)
      if (parsed.success) return parsed.data
      return configuredDefault.success ? configuredDefault.data : "auto"
    }

    /**
     * The mode's rules, with the session's agent rules kept in force, written to the session.
     *
     * One read and one write, with the agent list read before the snapshot: a host call in between makes
     * the snapshot stale, and writing a stale `metadata` back drops every key another writer (the
     * agent-teams member marker, a second plugin instance) stored meanwhile.
     *
     * `approvals`, when given, replaces the session's approval list in the same update: a mode switch
     * clears it, and a second write would double the window described above.
     */
    const writeRules = async (sessionID: string, mode: PermissionMode, approvals?: readonly string[]) => {
      const agents = await ctx.agent.list().catch(() => undefined)
      const session = await ctx.session.get({ sessionID })
      const agent = agents?.data.find((item) => item.id === session.agent)
      let permissions: ReturnType<typeof rulesFor> | undefined
      if (mode === "full") {
        // `full` is the user asking for no restrictions, not an agent default: it is written even when the
        // host cannot resolve the agent, because there is no agent `deny` to protect and skipping the write
        // would leave stricter rules than the mode the user picked. `rulesFor` states the same for `full`.
        permissions = rulesFor(mode, agent)
      } else if (agents === undefined || (session.agent !== undefined && agent === undefined)) {
        // A recorded agent the host cannot list — a fresh install, or a reload still in flight — may carry
        // deny/ask rules (`plan` denies writes). Writing the presets would erase them, and widening
        // permissions because a lookup failed is the one mistake this plugin must not make: keep the rules
        // the session already has.
        permissions = undefined
      } else {
        // A session that names no agent keeps its presets, as before.
        permissions = agent === undefined ? presetRules(mode) : rulesFor(mode, agent)
      }
      if (permissions === undefined) {
        trace("kept the session's rules: the host cannot resolve its agent", { sessionID, agent: session.agent })
      }
      await ctx.session.update({
        sessionID,
        ...(permissions === undefined ? {} : { permissions }),
        metadata: {
          ...(session.metadata ?? {}),
          [META_KEY]: mode,
          // Only a caller that owns the list writes this key: replaying a stale in-memory copy would drop
          // approvals another instance stored on the shared session record.
          ...(approvals === undefined ? {} : { [APPROVED_KEY]: [...approvals] }),
        },
      })
      modes.set(sessionID, mode)
      await emit?.("changed", { sessionID, mode })
    }

    /**
     * The approvals stored on the session, read fresh on every call.
     *
     * The session record is the shared copy: another plugin instance (a reload, a
     * second location) may have approved a retry, and a once-per-session cache
     * would keep gating with the approvals it saw first.
     */
    const loadApproved = (
      sessionID: string,
      session: { metadata?: Readonly<Record<string, unknown>> } | undefined,
    ) => {
      const stored = session?.metadata?.[APPROVED_KEY]
      if (!Array.isArray(stored)) return
      const entries: string[][] = []
      const exact = new Set<string>()
      for (const value of stored) {
        if (typeof value !== "string") continue
        const entry = memoryEntry(value)
        if (entry) entries.push(entry)
        else exact.add(normalizeCommand(value))
      }
      if (entries.length > 0) approved.set(sessionID, entries.slice(-MAX_APPROVED))
      else approved.delete(sessionID)
      if (exact.size > 0) exactApproved.set(sessionID, exact)
      else exactApproved.delete(sessionID)
    }

    const persistApproved = async (sessionID: string) => {
      const session = await ctx.session.get({ sessionID }).catch(() => undefined)
      if (!session) return
      const commands = [
        ...(approved.get(sessionID) ?? []).map((entry) => entry.join(" ")),
        ...(exactApproved.get(sessionID) ?? []),
      ].slice(-MAX_APPROVED)
      await ctx.session.update({
        sessionID,
        metadata: { ...(session.metadata ?? {}), [APPROVED_KEY]: commands },
      })
    }

    /** Record commands the user already approved, in this session and after a resume. */
    const rememberApproved = async (sessionID: string, commands: readonly string[]) => {
      const list = approved.get(sessionID) ?? []
      const exact = exactApproved.get(sessionID) ?? new Set<string>()
      for (const command of commands) {
        const entry = memoryEntry(command)
        if (entry) {
          if (!list.some((known) => known.join(" ") === entry.join(" "))) list.push(entry)
        } else {
          exact.add(normalizeCommand(command))
        }
      }
      approved.set(sessionID, list.slice(-MAX_APPROVED))
      exactApproved.set(sessionID, exact)
      await persistApproved(sessionID).catch(() => {})
      trace("approved for this session", { commands })
    }

    /** Switching modes invalidates the denial history and remembered approvals. */
    const apply = async (sessionID: string, mode: PermissionMode) => {
      denial.delete(sessionID)
      approved.delete(sessionID)
      exactApproved.delete(sessionID)
      pendingAsk.delete(sessionID)
      // The new rules and the cleared approvals land in one update: a separate write would take a second
      // snapshot, and two snapshots are two chances to overwrite a key another writer just stored.
      await writeRules(sessionID, mode, [])
    }

    /**
     * Mode recorded on the session, or undefined while it carries none.
     *
     * The session record is the source of truth, never the in-memory cache: another
     * plugin instance (a different location, or a reloaded plugin) may have switched
     * this session's mode through the RPC capsule, and a stale cache would keep
     * gating with the old mode until the server restarts.
     */
    const storedMode = async (sessionID: string): Promise<PermissionMode | undefined> => {
      const session = await ctx.session.get({ sessionID }).catch(() => undefined)
      if (session === undefined) return modes.get(sessionID)
      const parsed = ModeSchema.safeParse(session.metadata?.[META_KEY])
      if (!parsed.success) {
        modes.delete(sessionID)
        return undefined
      }
      modes.set(sessionID, parsed.data)
      return parsed.data
    }

    const readMode = async (sessionID: string): Promise<PermissionMode> =>
      (await storedMode(sessionID)) ?? (await defaultMode())

    const registration = await ctx.rpc.register(PermissionModeCapsule, {
      get: async ({ sessionID }) => {
        const known = await storedMode(sessionID)
        if (known) return known
        // A session this instance never initialised still runs on its old rules, so adopt it now.
        const mode = await defaultMode()
        await apply(sessionID, mode).catch(() => {})
        return mode
      },
      set: async ({ sessionID, mode }) => {
        await apply(sessionID, mode)
        return mode
      },
      default: async () => defaultMode(),
      setDefault: async ({ mode }) => {
        await ctx.storage.set(MODE_KEY, mode)
        return mode
      },
      recent: async ({ limit, denialsOnly }) => {
        const records = log.recent(limit ?? 50)
        const filtered = denialsOnly
          ? records.filter((record) => record.type === "reply" || record.outcome !== "allow")
          : records
        return filtered as unknown as Record<string, unknown>[]
      },
      stats: async ({ limit }) => {
        const stats = log.stats(limit ?? 5_000)
        return {
          total: stats.total,
          outcomes: { ...stats.outcomes },
          gates: { ...stats.gates },
          commands: [...stats.commands],
          candidates: [...stats.candidates],
        }
      },
      allowRetry: async ({ sessionID, id, command }) => {
        const entry = id ? log.find(id) : undefined
        // A destructive hard block and a `forbid` rule are guards, not reviews: they
        // are not approvable, so a retry of one stays blocked and approves nothing.
        if (entry && entry.type === "decision" && entry.outcome === "deny" && (entry.gate === "destructive" || entry.gate === "configured-rule" || entry.gate === "sensitive-path")) {
          return { commands: [] }
        }
        const commands = entry ? [...entry.commands] : command ? [command] : []
        if (commands.length === 0) return { commands: [] }
        const mode = (await storedMode(sessionID)) ?? (await defaultMode())
        await rememberApproved(sessionID, commands)
        log.record(decisionEntry({
          sessionID,
          action: entry?.action ?? "shell",
          commands,
          outcome: "allow",
          gate: "user-retry",
          reason: entry ? `approved decision ${entry.id}` : "approved by the user",
          mode,
          agent: entry?.agent,
          source: "user",
          directory: ctx.location.directory,
        }))
        return { commands }
      },
    })
    emit = registration.events.emit as typeof emit

    // The auto mode is a single gate before the tool body runs: `full` keeps its
    // allow-all native rules, `default` keeps its own, and only `auto` classifies.
    // A native deny or ask rule already decides a call, so it is never re-judged.
    const hook = await ctx.permission.hook("evaluate", async (event) => {
      const mode = await readMode(event.sessionID)
      if (mode !== "auto") return

      const sessionID = event.sessionID
      const session = await ctx.session.get({ sessionID }).catch(() => undefined)
      const root = ctx.location.directory
      const resources = event.resources
      trace("evaluate", { action: event.action, resources, effect: event.effect, agent: event.agent })

      if (event.effect !== "allow") return

      /**
       * One log line per decision. Best effort: the log never changes the decision,
       * and only a non-allow outcome reaches the file unless `log.includeAllowed`.
       */
      const commit = (
        outcome: DecisionOutcome, gate: DecisionGate, source: DecisionSource,
        reason?: string, reviewer?: Readonly<Record<string, unknown>>,
      ) =>
        decisionEntry({
          sessionID,
          action: event.action,
          commands: resources,
          outcome,
          gate,
          ...(reason ? { reason } : {}),
          mode,
          agent: event.agent,
          source,
          ...(reviewer ? { reviewer } : {}),
          directory: root,
        })

      /** The call is handed to the user; the reply is logged against this entry. */
      const ask = (
        gate: DecisionGate,
        message: string,
        options: {
          outcome?: DecisionOutcome; source?: DecisionSource
          reason?: string; reviewer?: Readonly<Record<string, unknown>>
        } = {},
      ) => {
        event.effect = "ask"
        event.message = message
        const entry = commit(options.outcome ?? "ask", gate, options.source ?? "deterministic", options.reason ?? message, options.reviewer)
        log.record(entry)
        // Remember what was asked so an "always" reply can approve this exact command.
        pendingAsk.set(sessionID, { resources, entryID: entry.id, action: event.action })
      }
      const deny = (
        gate: DecisionGate, message: string, reason: string | undefined,
        source: DecisionSource = "deterministic", reviewer?: Readonly<Record<string, unknown>>,
      ) => {
        event.effect = "deny"
        event.message = message
        log.record(commit("deny", gate, source, reason, reviewer))
      }
      const state = () => denial.get(sessionID) ?? initialState()
      const allow = (
        fingerprint: string, gate: DecisionGate, source: DecisionSource = "deterministic",
        reviewer?: Readonly<Record<string, unknown>>,
      ) => {
        denial.set(sessionID, recordAllow(state(), fingerprint))
        event.effect = "allow"
        log.record(commit("allow", gate, source, undefined, reviewer))
      }
      /** The call is handed to the user instead of spending a reviewer request. */
      const handOver = (reason: FallbackReason, next: DenialState, fingerprint: string, detail = "") => {
        denial.set(sessionID, next.pendingRetry === fingerprint ? consumePendingRetry(next) : next)
        ask("fallback", fallbackMessage(reason, detail), { source: "fallback", reason })
      }
      const unavailable = (detail: string) => {
        denial.set(sessionID, recordUnavailable(state()))
        ask("review-unavailable", unavailableMessage(detail), { outcome: "unavailable", reason: detail })
      }

      // The same action with the same arguments; retrying it exactly is how the agent asks for a review.
      const fingerprint = safe([event.action, resources, event.metadata ?? null])

      // Step 1 of the cascade: prove the call from the call itself. `unknown` is
      // the only verdict that costs a model request, and every other verdict is
      // final here. The session's answers are read fresh: another plugin instance
      // may have approved a retry, and a cache would keep gating with older ones.
      loadApproved(sessionID, session)
      const isShell = event.action === "shell" || event.action === "bash"
      // Only the destructive guard reads the user's latest turn here; the
      // reviewer reads its own context, so this is not shared with it.
      const context = isShell
        ? projectUserContext(
            (await ctx.session.context({ sessionID }).catch(() => undefined)) ?? [],
            reviewConfig.contextTurns,
          )
        : undefined
      const agentRules = await ctx.agent
        .list()
        .then((result) => result?.data.find((agent) => agent.id === event.agent)?.permissions)
        .catch(() => undefined)

      const verdict = classify({
        action: event.action,
        resources,
        root,
        agent: event.agent,
        metadata: event.metadata,
        rules: agentRules,
        settings: decisionSettings,
        approved: {
          prefixes: approved.get(sessionID) ?? [],
          exact: exactApproved.get(sessionID) ?? new Set<string>(),
        },
        latestUserTurn: context?.latest,
      })
      trace("classify", { effect: verdict.effect, gate: verdict.effect === "unknown" ? undefined : verdict.gate })

      if (verdict.effect === "allow") return allow(fingerprint, verdict.gate, verdict.source)
      if (verdict.effect === "ask") {
        ask(verdict.gate, askMessage(verdict.gate, verdict.reason, event.action), { reason: verdict.reason })
        return
      }
      if (verdict.effect === "deny") {
        // A credential path is a guard the user closed once and for all: it never
        // escalates to an approval and spends none of the denial budget, so three
        // blocked reads cannot turn the fourth call into a prompt.
        if (verdict.gate === "sensitive-path") {
          deny(verdict.gate, denyMessage(verdict.gate, verdict.reason), verdict.reason)
          return
        }
        // A guard is not approvable, but a session that keeps hitting it is handed
        // to the user instead of holding the line against a retry loop.
        const blocked = recordBlock(state(), fingerprint)
        const fallback = shouldFallback(blocked)
        if (fallback) return handOver(fallback, blocked, fingerprint, verdict.reason.split("\n")[0])
        denial.set(sessionID, blocked)
        deny(verdict.gate, denyMessage(verdict.gate, verdict.reason), verdict.reason)
        return
      }

      // Step 3 can start before step 2: a call the reviewer already denied and the
      // agent retried unchanged is the user's decision, not another model's.
      const armed = shouldFallback(state(), fingerprint)
      if (armed) return handOver(armed, state(), fingerprint)

      // Step 2: two-stage reviewer, reached only by `unknown`. Stage 1 is the fast
      // binary pass; a block gets one independent stage-2 review that may
      // downgrade. A stage-1 deadline gets one review from the session model, as
      // in Qwen; any other failure falls back to manual approval.
      const outcome = await review({
        ctx, sessionID, session,
        action: event.action, resources, agent: event.agent, metadata: event.metadata,
        settings: reviewConfig,
      })

      if (outcome.kind === "allow") return allow(fingerprint, "reviewer", "reviewer", outcome.reviewer)
      if (outcome.kind === "unavailable") return unavailable(outcome.detail)
      // A reviewer block counts like a guard block: a session that keeps retrying
      // the same call is handed to the user instead of the reviewer again.
      const blocked = recordBlock(state(), fingerprint)
      const fallback = shouldFallback(blocked)
      if (fallback) return handOver(fallback, blocked, fingerprint, outcome.reason)
      denial.set(sessionID, blocked)
      deny(
        "reviewer",
        outcome.reason
          ? `Blocked by auto mode policy: ${outcome.reason}\n${DENIAL_GUIDANCE}`
          : `Blocked by auto mode policy.\n${DENIAL_GUIDANCE}`,
        outcome.reason, "reviewer", outcome.reviewer,
      )
    })

    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.created", "session.agent.selected", "agent.updated", "permission.replied"],
          signal: controller.signal,
        })) {
          if (event.type === "permission.replied") {
            const repliedSession = event.data.sessionID
            const asked = pendingAsk.get(repliedSession)
            pendingAsk.delete(repliedSession)
            if (asked) {
              log.reply(replyEntry({
                sessionID: repliedSession,
                reply: event.data.reply,
                decisionID: asked.entryID,
                commands: asked.resources,
                action: asked.action,
                outcome: event.data.reply === "reject" ? "deny" : "allow",
              }))
            }
            // "always" remembers these exact commands for the rest of the session, and
            // after a resume, because the list is written to the session metadata.
            if (event.data.reply === "always" && asked && asked.resources.length > 0) {
              await rememberApproved(repliedSession, asked.resources)
            }
            // A rejection deliberately leaves the counters as they are.
            const current = denial.get(repliedSession)
            if (event.data.reply !== "reject" && current) {
              denial.set(repliedSession, recordFallbackApprove(current))
            }
          } else if (event.type === "agent.updated") {
            // Agent rules come from config, which reloads live.
            for (const [sessionID, mode] of [...modes]) await writeRules(sessionID, mode).catch(() => {})
          } else if (event.type === "session.agent.selected") {
            // Selecting an agent rewrites the session's rules.
            const mode = await storedMode(event.data.sessionID).catch(() => undefined)
            if (mode) await writeRules(event.data.sessionID, mode).catch(() => {})
          } else {
            const { sessionID, parentID } = event.data
            const mode = (parentID ? await storedMode(parentID) : undefined) ?? (await defaultMode())
            // Child sessions inherit the parent rules, but only this write keeps the recorded
            // mode — and so the selector and the auto reviewer — in sync.
            await apply(sessionID, mode).catch(() => {})
          }
        }
      } catch {
        // subscription ends on plugin unload
      }
    })()

    return () => {
      controller.abort()
      void hook.dispose()
      void registration.dispose()
    }
  },
})
