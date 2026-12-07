/**
 * Step 2 of the auto-mode cascade: the two-stage model reviewer.
 *
 * Reached only for a `unknown` verdict. Stage 1 is the fast binary pass; a
 * block gets one independent stage-2 review that may downgrade it. A stage-1
 * deadline gets one review from the session model, as in Qwen; any other
 * failure comes back as `unavailable`, and the caller hands the call to the
 * user. This module owns every model request and the route it picks; the
 * decision counters, the log and the hook stay in `index.ts`.
 */

import type { Plugin } from "@opencode/plugin"
import { CHAT_REVIEW_POLICY, REVIEW_POLICY, STAGE1_SUFFIX, STAGE2_SUFFIX } from "./prompts.js"
import {
  isSystemOneModel,
  parseChatVerdict,
  parseReviewResult,
  preferLowReasoning,
  projectAction,
  projectUserContext,
  ReviewTimeoutError,
  reviewInput,
  reviewPrompt,
  reviewPromptDetailed,
  withReviewTimeout,
  type ReviewContext,
  type ReviewModel,
  type ReviewResult,
  type ReviewRoute,
  type ReviewerSettings,
} from "./reviewer.js"

export interface ReviewRequest {
  readonly ctx: Plugin.Context
  readonly sessionID: string
  readonly session?: { model?: ReviewModel }
  readonly action: string
  readonly resources: readonly string[]
  readonly agent?: string
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly settings: ReviewerSettings
}

export type ReviewOutcome =
  | { kind: "allow"; reviewer?: Readonly<Record<string, unknown>> }
  | { kind: "deny"; reason: string; reviewer?: Readonly<Record<string, unknown>> }
  | { kind: "unavailable"; detail: string }

function safe(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null"
  } catch {
    return String(value)
  }
}

/** User turns only: assistant and tool messages can never authorize an action. */
async function recentUserContext(ctx: Plugin.Context, sessionID: string, maxTurns: number): Promise<ReviewContext> {
  const messages = await ctx.session.context({ sessionID }).catch(() => undefined)
  return projectUserContext(messages ?? [], maxTurns)
}

/**
 * Routes are keyed by stage and model, not by session: the backend a model
 * speaks is a property of the model, so the catalog is consulted once per
 * model and the answer is reused for every later call of that stage. The cache
 * lives on the plugin context, so a reload or a second instance resolves again.
 */
const routeCaches = new WeakMap<Plugin.Context, Map<string, ReviewRoute>>()

function routeCache(ctx: Plugin.Context): Map<string, ReviewRoute> {
  let cache = routeCaches.get(ctx)
  if (!cache) {
    cache = new Map()
    routeCaches.set(ctx, cache)
  }
  return cache
}

function routeKey(stage: "stage1" | "stage2", model: ReviewModel): string {
  return `${stage}:${model.providerID}/${model.id}#${model.variant ?? ""}#${model.reasoningEffort ?? ""}`
}

/** The backend follows the model, never the config key it was named under. */
async function routeUncached(
  ctx: Plugin.Context,
  reviewerModel: ReviewModel,
  stage: "stage1" | "stage2",
): Promise<ReviewRoute> {
  const key = routeKey(stage, reviewerModel)

  if (isSystemOneModel(reviewerModel)) {
    const route: ReviewRoute = { backend: "decision", model: reviewerModel }
    routeCache(ctx).set(key, route)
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
  routeCache(ctx).set(key, route)
  return route
}

export async function review(request: ReviewRequest): Promise<ReviewOutcome> {
  const { ctx, sessionID, session, action, resources, agent, metadata, settings } = request
  // `"debug": true` writes the decision path to the server log, so a surprising
  // ask or deny can be explained without reading the source.
  const debug = (ctx.options as Record<string, unknown> | undefined)?.debug === true
  const trace = (message: string, data?: unknown) => {
    if (debug) console.error(`[permission-mode] ${message}${data === undefined ? "" : ` ${safe(data)}`}`)
  }

  let sessionModel: ReviewModel | undefined = session?.model
  if (!sessionModel) {
    const fallback = await ctx.model.default().catch(() => undefined)
    if (fallback?.data) {
      sessionModel = { id: fallback.data.modelID, providerID: fallback.data.providerID }
    }
  }
  // stage1 is the fast first pass when configured; stage2 is the review that
  // can produce a reason and downgrade a block.
  const stage1Model = settings.stage1 ?? settings.stage2 ?? sessionModel
  const stage2Model = settings.stage2 ?? sessionModel ?? settings.stage1
  if (!stage1Model) {
    return { kind: "unavailable", detail: "no model available" }
  }

  const routeFor = async (reviewerModel: ReviewModel, stage: "stage1" | "stage2"): Promise<ReviewRoute> => {
    const cached = routeCache(ctx).get(routeKey(stage, reviewerModel))
    if (cached) return cached
    const route = await routeUncached(ctx, reviewerModel, stage)
    trace("reviewer route", { stage, model: route.model, backend: route.backend })
    return route
  }

  /**
   * Which model said what, keyed by the stage that said it. The returned object
   * is a snapshot: a stage-2 log still carries the stage-1 verdict that sent it
   * there, so a decision model's own judgement stays visible afterwards.
   */
  const reviewStages: Record<string, { verdict: "allow" | "deny"; model: string }> = {}
  const reviewerInfo = (stage: "session" | "stage1" | "stage2", verdict: "allow" | "deny", model: ReviewModel) => {
    reviewStages[stage] = {
      verdict,
      model: `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`,
    }
    return { ...reviewStages }
  }

  let cachedContext: ReviewContext | undefined
  const getReviewContext = async () => {
    cachedContext ??= await recentUserContext(ctx, sessionID, settings.contextTurns)
    return cachedContext
  }

  const contextText = await getReviewContext()
  const projected = projectAction(action, resources, agent, metadata)
  const decisionInput = [{ type: "text" as const, text: reviewInput(contextText, projected) }]
  const compactInput = reviewInput(contextText, projected, { compact: true })

  const decideStage1 = async (model: ReviewModel): Promise<"allow" | "deny" | undefined> => {
    const route = await routeFor(model, "stage1")
    if (route.backend === "decision") {
      const result = await withReviewTimeout(settings.stage1TimeoutMs, (signal) =>
        ctx.experimental.generate.decisions({
          model: route.model,
          input: decisionInput,
          questions: [
            {
              type: "choice",
              name: "verdict",
              instructions: `${REVIEW_POLICY}${STAGE1_SUFFIX}`,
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
    const prompt = reviewPrompt(`${CHAT_REVIEW_POLICY}${STAGE1_SUFFIX}`, compactInput)
    const result = await withReviewTimeout(settings.stage1TimeoutMs, (signal) =>
      ctx.experimental.generate.text({ prompt, model: route.model }, { signal }),
    )
    return parseChatVerdict(result.text)
  }

  const decideStage2 = async (model: ReviewModel): Promise<ReviewResult | undefined> => {
    const route = await routeFor(model, "stage2")
    if (route.backend === "decision") {
      const result = await withReviewTimeout(settings.timeoutMs, (signal) =>
        ctx.experimental.generate.decisions({
          model: route.model,
          input: decisionInput,
          questions: [
            {
              type: "choice",
              name: "verdict",
              instructions: `${REVIEW_POLICY}${STAGE2_SUFFIX}`,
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
    const prompt = reviewPromptDetailed(`${CHAT_REVIEW_POLICY}${STAGE2_SUFFIX}`, compactInput)
    const result = await withReviewTimeout(settings.timeoutMs, (signal) =>
      ctx.experimental.generate.text({ prompt, model: route.model }, { signal }),
    )
    return parseReviewResult(result.text)
  }

  const sameModel = (a: ReviewModel, b: ReviewModel) =>
    a.providerID === b.providerID && a.id === b.id && a.variant === b.variant

  /** The runtime has no API for this model (a decision model on a provider without one). */
  const unsupportedBackend = (error: unknown) =>
    /no decision API|chat model, not a decision model|not a decision model|model unavailable|no-route|model not found/i.test(String(error))

  const unavailableFrom = (error: unknown): ReviewOutcome => {
    const detail = error instanceof ReviewTimeoutError
      ? "timed out"
      : /not a (?:decision|chat) model/i.test(String(error))
        ? `${String(error)}; set reviewer.stage2 to a chat model, or reviewer.stage1 to a System One model listed by /api/model?types=decision`
        : `error: ${String(error)}`
    trace("reviewer unavailable", detail)
    return { kind: "unavailable", detail }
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
        return unavailableFrom(fallbackError)
      }
    } else if (error instanceof ReviewTimeoutError && sessionModel && !sameModel(sessionModel, stage1Model)) {
      // Only a stage-1 deadline gets the distinct session-model review, as in Qwen.
      try {
        const result = await decideStage2(sessionModel)
        if (!result) {
          return { kind: "unavailable", detail: "the session-model review produced no valid verdict" }
        }
        if (result.verdict === "allow") {
          return { kind: "allow", reviewer: reviewerInfo("session", "allow", sessionModel) }
        }
        return { kind: "deny", reason: result.reason, reviewer: reviewerInfo("session", "deny", sessionModel) }
      } catch (fallbackError) {
        return unavailableFrom(fallbackError)
      }
    } else {
      return unavailableFrom(error)
    }
  }

  if (first === undefined) {
    trace("reviewer: no verdict from stage 1")
    return { kind: "unavailable", detail: "the first pass produced no valid verdict" }
  }
  trace("reviewer verdict", { stage1: first })
  reviewerInfo("stage1", first, stage1Model)
  if (first === "allow") {
    return { kind: "allow", reviewer: reviewerInfo("stage1", "allow", stage1Model) }
  }
  if (!stage2Model) {
    return {
      kind: "deny",
      reason: "A fast first pass flagged this action, and no review model is available.",
      reviewer: reviewerInfo("stage1", "deny", stage1Model),
    }
  }
  try {
    const second = await decideStage2(stage2Model)
    if (!second) {
      return { kind: "unavailable", detail: "the second review produced no valid verdict" }
    }
    if (second.verdict === "allow") {
      return { kind: "allow", reviewer: reviewerInfo("stage2", "allow", stage2Model) }
    }
    return { kind: "deny", reason: second.reason, reviewer: reviewerInfo("stage2", "deny", stage2Model) }
  } catch (error) {
    return unavailableFrom(error)
  }
}
