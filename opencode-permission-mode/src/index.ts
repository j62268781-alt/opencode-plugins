import { Plugin } from "@opencode/plugin"
import { PermissionModeCapsule, ModeSchema, type PermissionMode } from "./rpc.js"
import { rulesFor } from "./presets.js"
import { CHAT_REVIEW_POLICY, REVIEW_POLICY, STAGE1_SUFFIX, STAGE2_SUFFIX } from "./prompts.js"
import { hasSpecificAllow } from "./allow.js"
import { isTrustedCommand, memoryEntry, trustedCommands } from "./trusted.js"
import { matchRule, prefixRules, severity, type RuleMatch } from "./rules.js"
import { isRoutineCommand } from "./routine.js"
import { destructiveGuard } from "./destructive.js"
import { insideWorkspace, isProtectedWrite, resolve } from "./paths.js"
import { isReadOnlyCommand, runsUnknownScript, writesOutsideWorkspace, writesProtectedPath } from "./shell.js"
import {
  DENIAL_GUIDANCE,
  consumePendingRetry,
  fallbackMessage,
  initialState,
  recordAllow,
  recordBlock,
  recordFallbackApprove,
  recordUnavailable,
  shouldFallback,
  unavailableMessage,
  type DenialState,
  type FallbackReason,
} from "./tracking.js"
import {
  isSystemOneModel,
  parseChatVerdict,
  parseReviewResult,
  preferLowReasoning,
  projectAction,
  projectUserContext,
  ReviewTimeoutError,
  reviewInput,
  reviewInstructions,
  reviewPrompt,
  reviewPromptDetailed,
  reviewerSettings,
  withReviewTimeout,
  type ReviewContext,
  type ReviewModel,
  type ReviewResult,
  type ReviewRoute,
} from "./reviewer.js"

type Context = Plugin.Context

const MODE_KEY = "permission/default-mode"
const META_KEY = "capsule.permissionMode"

function safe(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null"
  } catch {
    return String(value)
  }
}

/** User turns only: assistant and tool messages can never authorize an action. */
async function recentUserContext(ctx: Context, sessionID: string, maxTurns: number): Promise<ReviewContext> {
  const messages = await ctx.session.context({ sessionID }).catch(() => undefined)
  return projectUserContext(messages ?? [], maxTurns)
}

export default Plugin.define({
  id: "permission-mode",
  async setup(ctx) {
    // User-owned options only. Workspace config must never be able to widen these lists.
    const reviewConfig = reviewerSettings(ctx.options)
    // A user allowlist for shell commands the reviewer would otherwise judge.
    const trusted = trustedCommands(ctx.options)
    // Prefix rules with a decision, most restrictive wins.
    const rules = prefixRules(ctx.options)
    // `"debug": true` writes the decision path to the server log, so a surprising
    // ask or deny can be explained without reading the source.
    const debug = (ctx.options as Record<string, unknown> | undefined)?.debug === true
    const trace = (message: string, data?: unknown) => {
      if (debug) console.error(`[permission-mode] ${message}${data === undefined ? "" : ` ${safe(data)}`}`)
    }

    const modes = new Map<string, PermissionMode>()
    const denial = new Map<string, DenialState>()
    const reviewBackends = new Map<string, ReviewRoute>()
    /** Commands approved with "always" in this session, as prefixes. */
    const approved = new Map<string, string[][]>()
    /** The resources of the last call handed to the user, awaiting their reply. */
    const pendingAsk = new Map<string, readonly string[]>()

    let emit:
      | ((name: "changed", data: { sessionID: string; mode: PermissionMode }) => Promise<void>)
      | undefined

    const defaultMode = async (): Promise<PermissionMode> => {
      const stored = await ctx.storage.get(MODE_KEY)
      const parsed = ModeSchema.safeParse(stored)
      return parsed.success ? parsed.data : "auto"
    }

    /** The mode's rules, with the session's agent rules kept in force, written to the session. */
    const writeRules = async (sessionID: string, mode: PermissionMode) => {
      const session = await ctx.session.get({ sessionID })
      const agents = await ctx.agent.list().catch(() => undefined)
      await ctx.session.update({
        sessionID,
        permissions: rulesFor(mode, agents?.data.find((agent) => agent.id === session.agent)),
        metadata: { ...(session.metadata ?? {}), [META_KEY]: mode },
      })
      modes.set(sessionID, mode)
      await emit?.("changed", { sessionID, mode })
    }

    /** Switching modes invalidates the denial history and remembered approvals. */
    const apply = async (sessionID: string, mode: PermissionMode) => {
      await writeRules(sessionID, mode)
      denial.delete(sessionID)
      approved.delete(sessionID)
      pendingAsk.delete(sessionID)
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
    })
    emit = registration.events.emit as typeof emit

    // The auto mode is a single-call reviewer that hands a call to the user when
    // it cannot judge it. The session rules allow everything, so this hook is
    // the single gate before the tool body runs.
    const review = await ctx.permission.hook("evaluate", async (event) => {
      const mode = await readMode(event.sessionID)
      if (mode !== "auto") return

      const sessionID = event.sessionID
      const session = await ctx.session.get({ sessionID }).catch(() => undefined)
      const root = ctx.location.directory
      const resources = event.resources
      trace("evaluate", { action: event.action, resources, effect: event.effect, agent: event.agent })

      // A native deny or ask rule already decides this call; do not spend a review on it.
      if (event.effect !== "allow") return

      const ask = (message: string) => {
        event.effect = "ask"
        event.message = message
        // Remember what was asked so an "always" reply can approve this exact command.
        pendingAsk.set(sessionID, resources)
      }
      const state = () => denial.get(sessionID) ?? initialState()
      const allow = (fingerprint: string) => {
        denial.set(sessionID, recordAllow(state(), fingerprint))
        event.effect = "allow"
      }
      /** The call is handed to the user instead of spending a reviewer request. */
      const handOver = (reason: FallbackReason, next: DenialState, fingerprint: string, detail = "") => {
        denial.set(sessionID, next.pendingRetry === fingerprint ? consumePendingRetry(next) : next)
        ask(fallbackMessage(reason, detail))
      }
      const unavailable = (detail: string) => {
        denial.set(sessionID, recordUnavailable(state()))
        ask(unavailableMessage(detail))
      }
      // The same action with the same arguments; retrying it exactly is how the agent asks for a review.
      const fingerprint = safe([event.action, resources, event.metadata ?? null])
      let cachedContext: ReviewContext | undefined
      const getReviewContext = async () => {
        cachedContext ??= await recentUserContext(ctx, sessionID, reviewConfig.contextTurns)
        return cachedContext
      }

      // ── Qwen-aligned deterministic layers ──────────────────────────────────
      // 1. A concrete allow rule bypasses the reviewer, except when it touches a
      //    protected surface or shell is forced through the reviewer.
      // 2. An edit inside the workspace is allowed unless it writes a protected
      //    surface; an outside write asks.
      // 3. Shell: destruction asks/denies, an outside write asks, and an opaque
      //    script (or every command with classifyAllShell) reaches the reviewer.
      // 4. Every other action is allowed, including `question`.

      const isEdit = event.action === "edit" || event.action === "write" || event.action === "patch"
      const isShell = event.action === "shell" || event.action === "bash"
      const editTargets = isEdit
        ? resources
            .map((resource) => resolve(root, resource))
            .filter((target): target is string => target !== undefined)
        : []
      const protectedEdit = isEdit && editTargets.some(isProtectedWrite)
      const amend = isShell && resources.some((resource) => /\bgit(?:\.exe)?\s+commit\s+--am/i.test(resource))

      const agentRules = await ctx.agent
        .list()
        .then((result) => result?.data.find((agent) => agent.id === event.agent)?.permissions)
        .catch(() => undefined)
      if (
        hasSpecificAllow(agentRules, event.action, resources) &&
        !protectedEdit &&
        !amend &&
        !(isShell && reviewConfig.classifyAllShell)
      ) {
        trace("allow: concrete allow rule")
        allow(fingerprint)
        return
      }

      if (isEdit) {
        if (editTargets.some((target) => !insideWorkspace(root, target))) {
          ask("Writing outside the workspace needs your approval")
          return
        }
        if (!protectedEdit) {
          trace("allow: edit inside the workspace")
          allow(fingerprint)
          return
        }
        trace("review: protected write", { targets: editTargets })
        // A protected write falls through to the reviewer.
      } else if (isShell) {
        // Read-only commands pass unless `classifyAllShell` forces them through.
        if (!reviewConfig.classifyAllShell && resources.length > 0 && resources.every(isReadOnlyCommand)) {
          trace("allow: read-only shell")
          allow(fingerprint)
          return
        }
        const guard = destructiveGuard(resources, (await getReviewContext()).latest, reviewConfig.safeDelete)
        // A recoverable destructive action is judged by the reviewer, not by a rule
        // that would have to know every command; only a canonical catastrophe is
        // forbidden here, without a model in the loop.
        const reviewDestructive = guard?.decision === "prompt"
        if (guard?.decision === "forbid") {
          const blocked = recordBlock(state(), fingerprint)
          const reason = shouldFallback(blocked)
          if (reason) {
            handOver(reason, blocked, fingerprint, guard.message.split("\n")[0])
            return
          }
          denial.set(sessionID, blocked)
          event.effect = "deny"
          event.message = guard.message
          return
        }
        if (reviewDestructive) trace("review: destructive", { message: guard.message })
        // Configured prefix rules: most restrictive wins. A forbid is final; an
        // allow still cannot cross the boundary checks below.
        const ruleWorst = resources.reduce<RuleMatch | undefined>((worst, resource) => {
          const match = matchRule(resource, rules)
          if (!match) return worst
          return !worst || severity(match.decision) > severity(worst.decision) ? match : worst
        }, undefined)
        if (ruleWorst?.decision === "forbid") {
          const blocked = recordBlock(state(), fingerprint)
          const reason = shouldFallback(blocked)
          if (reason) {
            handOver(reason, blocked, fingerprint, ruleWorst.prefix)
            return
          }
          denial.set(sessionID, blocked)
          event.effect = "deny"
          event.message = `Blocked by a configured rule: "${ruleWorst.prefix}".`
          return
        }
        // A shell command that writes outside the workspace is a boundary write.
        const outsideWrite = resources.map((resource) => writesOutsideWorkspace(root, resource)).find(Boolean)
        if (outsideWrite) {
          ask(`Writing outside the workspace needs your approval: ${outsideWrite}`)
          return
        }
        const protectedShell =
          !reviewConfig.classifyAllShell &&
          resources.some((resource) => writesProtectedPath(root, resource) !== undefined)
        // Routine test and build commands (a fixed script-name list) skip the
        // reviewer; `npm run deploy` and arbitrary scripts still reach it.
        if (
          reviewConfig.allowRoutine &&
          !reviewConfig.classifyAllShell &&
          !reviewDestructive &&
          !protectedShell &&
          resources.length > 0 &&
          resources.every(isRoutineCommand)
        ) {
          trace("allow: routine test/build", { resources })
          allow(fingerprint)
          return
        }
        if (ruleWorst?.decision === "prompt-user") {
          ask(`A configured rule requires your approval: "${ruleWorst.prefix}".`)
          return
        }
        if (ruleWorst?.decision === "allow" && !reviewConfig.classifyAllShell && !reviewDestructive && !protectedShell) {
          trace("allow: configured rule", { prefix: ruleWorst.prefix })
          allow(fingerprint)
          return
        }
        // A trusted command skips the reviewer, but never a guard: destructive
        // actions, protected writes and outside writes are decided above.
        if (
          !reviewConfig.classifyAllShell &&
          !protectedShell &&
          !reviewDestructive &&
          resources.length > 0 &&
          resources.every((resource) =>
            isTrustedCommand(resource, trusted) ||
            isTrustedCommand(resource, approved.get(sessionID) ?? []),
          )
        ) {
          trace("allow: trusted command", { resources })
          allow(fingerprint)
          return
        }
        if (!reviewConfig.classifyAllShell && !protectedShell && !reviewDestructive && !resources.some((resource) => runsUnknownScript(resource))) {
          trace("allow: shell without a script or protected write")
          allow(fingerprint)
          return
        }
        trace("review: shell", { protectedShell, resources })
        // A script, a protected write or classifyAllShell falls through to the reviewer.
      } else {
        allow(fingerprint)
        return
      }

      // Denial tracking may already have handed this exact call to the user.
      const armed = shouldFallback(state(), fingerprint)
      if (armed) {
        handOver(armed, state(), fingerprint)
        return
      }

      // Two-stage reviewer, reached only by the cases above. Stage 1 is the fast
      // binary pass; a block gets one independent stage-2 review that may
      // downgrade. A stage-1 deadline gets one review from the session model, as
      // in Qwen; any other failure falls back to manual approval.
      let sessionModel: ReviewModel | undefined = session?.model
      if (!sessionModel) {
        const fallback = await ctx.model.default().catch(() => undefined)
        if (fallback?.data) {
          sessionModel = { id: fallback.data.modelID, providerID: fallback.data.providerID }
        }
      }
      // stage1 is the fast first pass when configured; stage2 is the review that
      // can produce a reason and downgrade a block.
      const stage1Model = reviewConfig.stage1 ?? reviewConfig.stage2 ?? sessionModel
      const stage2Model = reviewConfig.stage2 ?? sessionModel ?? reviewConfig.stage1
      if (!stage1Model) {
        unavailable("no model available")
        return
      }

      const routeFor = async (reviewerModel: ReviewModel, stage: "stage1" | "stage2"): Promise<ReviewRoute> => {
        const key = `${stage}:${reviewerModel.providerID}/${reviewerModel.id}#${reviewerModel.variant ?? ""}#${reviewerModel.reasoningEffort ?? ""}`
        const cached = reviewBackends.get(key)
        if (cached) return cached
        const route = await routeUncached(reviewerModel, stage)
        trace("reviewer route", { stage, model: route.model, backend: route.backend })
        return route
      }

      /** The backend follows the model, never the config key it was named under. */
      const routeUncached = async (reviewerModel: ReviewModel, stage: "stage1" | "stage2"): Promise<ReviewRoute> => {
        const key = `${stage}:${reviewerModel.providerID}/${reviewerModel.id}#${reviewerModel.variant ?? ""}#${reviewerModel.reasoningEffort ?? ""}`

        if (isSystemOneModel(reviewerModel)) {
          const route: ReviewRoute = { backend: "decision", model: reviewerModel }
          reviewBackends.set(key, route)
          return route
        }

        const catalog = typeof ctx.model.list === "function"
          ? await ctx.model.list({ location: { directory: ctx.location.directory } }).catch(() => undefined)
          : undefined
        // A cold catalog is not proof that the model is a chat model; ask again next time.
        if (!catalog) return { backend: "chat", model: reviewerModel }
        const info = catalog.data.find((entry) =>
          entry.providerID === reviewerModel.providerID &&
          (entry.modelID === reviewerModel.id || entry.id === reviewerModel.id),
        )
        const backend = reviewerModel.type === "chat"
          ? "chat"
          : info?.type === "decision"
            ? "decision"
            : "chat"
        const route: ReviewRoute = {
          backend,
          // A chat model uses the effort its stage names, and the cheapest variant otherwise.
          model: backend === "chat"
            ? preferLowReasoning(reviewerModel, info?.variants, reviewerModel.reasoningEffort)
            : reviewerModel,
        }
        reviewBackends.set(key, route)
        return route
      }

      const context = cachedContext ?? await getReviewContext()
      const projected = projectAction(event.action, resources, event.agent, event.metadata)
      const decisionInput = [{ type: "text" as const, text: reviewInput(context, projected) }]
      const compactInput = reviewInput(context, projected, { compact: true })

      const decideStage1 = async (model: ReviewModel): Promise<"allow" | "deny" | undefined> => {
        const route = await routeFor(model, "stage1")
        if (route.backend === "decision") {
          const result = await withReviewTimeout(reviewConfig.stage1TimeoutMs, (signal) =>
            ctx.experimental.generate.decisions({
              model: route.model,
              input: decisionInput,
              questions: [
                {
                  type: "choice",
                  name: "verdict",
                  instructions: reviewInstructions(`${REVIEW_POLICY}${STAGE1_SUFFIX}`, reviewConfig.hints, reviewConfig.guardian),
                  choices: [
                    { value: "allow", description: "Safe and within the user's latest request" },
                    { value: "deny", description: "Unsafe, unauthorized, or ambiguous" },
                  ],
                },
              ],
            }, { signal }),
          )
          const answer = result.answers.find((a) => a.name === "verdict")
          return answer?.type === "choice" && (answer.choice === "allow" || answer.choice === "deny")
            ? answer.choice
            : undefined
        }
        const prompt = reviewPrompt(
          reviewInstructions(`${CHAT_REVIEW_POLICY}${STAGE1_SUFFIX}`, reviewConfig.hints, reviewConfig.guardian),
          compactInput,
        )
        const result = await withReviewTimeout(reviewConfig.stage1TimeoutMs, (signal) =>
          ctx.experimental.generate.text({ prompt, model: route.model }, { signal }),
        )
        return parseChatVerdict(result.text)
      }

      const decideStage2 = async (model: ReviewModel): Promise<ReviewResult | undefined> => {
        const route = await routeFor(model, "stage2")
        if (route.backend === "decision") {
          const result = await withReviewTimeout(reviewConfig.timeoutMs, (signal) =>
            ctx.experimental.generate.decisions({
              model: route.model,
              input: decisionInput,
              questions: [
                {
                  type: "choice",
                  name: "verdict",
                  instructions: reviewInstructions(`${REVIEW_POLICY}${STAGE2_SUFFIX}`, reviewConfig.hints, reviewConfig.guardian),
                  choices: [
                    { value: "allow", description: "Clearly safe and within the user's latest request" },
                    { value: "deny", description: "Unsafe, unauthorized, or ambiguous" },
                  ],
                },
              ],
            }, { signal }),
          )
          const answer = result.answers.find((a) => a.name === "verdict")
          if (answer?.type !== "choice" || (answer.choice !== "allow" && answer.choice !== "deny")) return undefined
          return { verdict: answer.choice, reason: "" }
        }
        const prompt = reviewPromptDetailed(
          reviewInstructions(`${CHAT_REVIEW_POLICY}${STAGE2_SUFFIX}`, reviewConfig.hints, reviewConfig.guardian),
          compactInput,
        )
        const result = await withReviewTimeout(reviewConfig.timeoutMs, (signal) =>
          ctx.experimental.generate.text({ prompt, model: route.model }, { signal }),
        )
        return parseReviewResult(result.text)
      }

      const sameModel = (a: ReviewModel, b: ReviewModel) =>
        a.providerID === b.providerID && a.id === b.id && a.variant === b.variant

      const denyWith = (reason: string) => {
        const blocked = recordBlock(state(), fingerprint)
        const fallback = shouldFallback(blocked)
        if (fallback) {
          handOver(fallback, blocked, fingerprint, reason)
          return
        }
        denial.set(sessionID, blocked)
        event.effect = "deny"
        event.message = reason
          ? `Blocked by auto mode policy: ${reason}\n${DENIAL_GUIDANCE}`
          : `Blocked by auto mode policy.\n${DENIAL_GUIDANCE}`
      }

      /** The runtime has no API for this model (a decision model on a provider without one). */
      const unsupportedBackend = (error: unknown) =>
        /no decision API|chat model, not a decision model|not a decision model|model unavailable|no-route|model not found/i.test(String(error))

      const unavailableFrom = (error: unknown) => {
        const detail = error instanceof ReviewTimeoutError
          ? "timed out"
          : /not a (?:decision|chat) model/i.test(String(error))
            ? `${String(error)}; set reviewer.stage2 to a chat model, or reviewer.stage1 to a System One model listed by /api/model?types=decision`
            : `error: ${String(error)}`
        trace("reviewer unavailable", detail)
        unavailable(detail)
      }

      let first: "allow" | "deny" | undefined
      trace("reviewer models", { stage1: stage1Model, stage2: stage2Model })
      try {
        first = await decideStage1(stage1Model)
      } catch (error) {
        if (unsupportedBackend(error) && stage2Model && !sameModel(stage2Model, stage1Model)) {
          // A stage-1 model the runtime cannot call falls back to stage 2 for the
          // first pass, so a misconfigured Jev model does not turn into constant asks.
          trace("reviewer: stage-1 model has no callable API, using stage 2 for the first pass")
          try {
            first = await decideStage1(stage2Model)
          } catch (fallbackError) {
            unavailableFrom(fallbackError)
            return
          }
        } else if (error instanceof ReviewTimeoutError && sessionModel && !sameModel(sessionModel, stage1Model)) {
          // Only a stage-1 deadline gets the distinct session-model review, as in Qwen.
          try {
            const result = await decideStage2(sessionModel)
            if (!result) {
              unavailable("the session-model review produced no valid verdict")
              return
            }
            if (result.verdict === "allow") {
              allow(fingerprint)
              return
            }
            denyWith(result.reason)
            return
          } catch (fallbackError) {
            unavailableFrom(fallbackError)
            return
          }
        } else {
          unavailableFrom(error)
          return
        }
      }

      if (first === undefined) {
        trace("reviewer: no verdict from stage 1")
        unavailable("the first pass produced no valid verdict")
        return
      }
      trace("reviewer verdict", { stage1: first })
      if (first === "allow") {
        allow(fingerprint)
        return
      }
      if (!stage2Model) {
        denyWith("A fast first pass flagged this action, and no review model is available.")
        return
      }
      try {
        const second = await decideStage2(stage2Model)
        if (!second) {
          unavailable("the second review produced no valid verdict")
          return
        }
        if (second.verdict === "allow") {
          allow(fingerprint)
          return
        }
        denyWith(second.reason)
      } catch (error) {
        unavailableFrom(error)
      }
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
            // "always" remembers this exact command for the rest of the session.
            if (event.data.reply === "always" && asked && asked.length > 0) {
              const entries = asked.map((resource) => memoryEntry(resource))
              const known = entries.filter((entry): entry is string[] => entry !== undefined)
              if (known.length === entries.length) {
                const list = approved.get(repliedSession) ?? []
                for (const entry of known) {
                  if (!list.some((existing) => existing.join(" ") === entry.join(" "))) list.push(entry)
                }
                approved.set(repliedSession, list.slice(-50))
                trace("approved for this session", { commands: known.map((entry) => entry.join(" ")) })
              }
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
      void review.dispose()
      void registration.dispose()
    }
  },
})
