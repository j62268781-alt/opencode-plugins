import { Plugin } from "@opencode/plugin"
import { PermissionModeCapsule, ModeSchema, type PermissionMode } from "./rpc.js"
import { rulesFor } from "./presets.js"
import { CHAT_REVIEW_POLICY, isCodeModeTool, isMcpTool, REVIEW_POLICY, SAFE_TOOLS } from "./classifier.js"
import { destructiveGuard } from "./destructive.js"
import { insideWorkspace, isCredentialPath, isEnvFile, isProtectedWrite, resolve } from "./paths.js"
import { isReadOnlyCommand, mentionsEnvFile, writesProtectedPath } from "./shell.js"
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
  preferLowReasoning,
  projectAction,
  projectUserContext,
  reviewInput,
  reviewInstructions,
  reviewModelFor,
  reviewPrompt,
  reviewerSettings,
  withReviewTimeout,
  type ReviewContext,
  type ReviewModel,
  type ReviewRoute,
} from "./reviewer.js"

type Context = Plugin.Context

const BLOCK_LIMIT = 3

const MODE_KEY = "permission/default-mode"
const META_KEY = "capsule.permissionMode"

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
  return items.length > 0 ? items : undefined
}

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
    const safeTools = new Set(stringList(ctx.options.safeTools) ?? [...SAFE_TOOLS])
    // MCP tools and code mode run as the user. They are opened by default; set
    // allowMcp / allowCodeMode to false to send them back to the reviewer.
    const allowMcp = ctx.options.allowMcp !== false
    const allowCodeMode = ctx.options.allowCodeMode !== false
    const mcpTools = new Set(stringList(ctx.options.mcpTools) ?? [])
    const maxBlock = Math.min(10, Math.max(1, Math.trunc(Number(ctx.options.blockLimit)) || BLOCK_LIMIT))
    const reviewConfig = reviewerSettings(ctx.options)

    const modes = new Map<string, PermissionMode>()
    const denial = new Map<string, DenialState>()
    const reviewBackends = new Map<string, ReviewRoute>()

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

    /** Switching modes invalidates the denial history. */
    const apply = async (sessionID: string, mode: PermissionMode) => {
      await writeRules(sessionID, mode)
      denial.delete(sessionID)
    }

    /** Mode recorded on the session, or undefined while it carries none. */
    const storedMode = async (sessionID: string): Promise<PermissionMode | undefined> => {
      const cached = modes.get(sessionID)
      if (cached) return cached
      const session = await ctx.session.get({ sessionID }).catch(() => undefined)
      const parsed = ModeSchema.safeParse(session?.metadata?.[META_KEY])
      if (!parsed.success) return undefined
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

      if (event.effect === "deny") return

      const ask = (message: string) => {
        event.effect = "ask"
        event.message = message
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

      // The question tool asking is the user being asked.
      if (event.action === "question") {
        ask("This action always needs your approval")
        return
      }
      // An explicit native ask rule is never widened by this mode.
      if (event.effect === "ask") return

      // Fast paths: no model call, no prompt.
      // MCP tools and code mode are opened wholesale: an MCP server is a local subprocess
      // whose side effects this gate cannot see, and code mode is JavaScript the agent runs
      // as the user. This mirrors Pi's `"mcp": { "*": "allow" }` decision.
      if (
        (allowCodeMode && isCodeModeTool(event.action)) ||
        (allowMcp && (isMcpTool(event.action) || mcpTools.has(event.action)))
      ) {
        allow(fingerprint)
        return
      }
      if (safeTools.has(event.action) && !resources.some(isCredentialPath)) {
        allow(fingerprint)
        return
      }
      // Reads may leave the workspace; the `edit` check below still asks for writes there.
      if (event.action === "external_directory") {
        allow(fingerprint)
        return
      }
      // Loading a skill only injects instructions; the actions they lead to still cross this gate.
      if (event.action === "skill") {
        allow(fingerprint)
        return
      }
      if (event.action === "edit") {
        const targets = resources.map((resource) => resolve(root, resource)).filter((target): target is string => target !== undefined)
        if (targets.some((target) => !insideWorkspace(root, target))) {
          ask("Edit targets are outside the workspace")
          return
        }
        if (targets.some(isEnvFile)) {
          ask("Editing an .env file needs your approval")
          return
        }
        if (targets.length > 0 && !targets.some(isProtectedWrite)) {
          allow(fingerprint)
          return
        }
        // Protected surfaces inside the workspace still go to the reviewer.
      }
      if (event.action === "shell") {
        // OpenCode's scanner splits a compound command; every part must be read-only.
        if (resources.length > 0 && resources.every(isReadOnlyCommand)) {
          allow(fingerprint)
          return
        }
        const guard = destructiveGuard(resources, (await getReviewContext()).latest)
        // Rewriting a commit is a manual decision, not a block.
        if (guard?.effect === "ask") {
          ask(guard.message)
          return
        }
        if (guard) {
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
        // A non-read-only command that writes a protected path (shell startup files, credentials,
        // env files, agent config) is a deterministic checkpoint, not a model judgement.
        const protectedWrite = resources.map((resource) => writesProtectedPath(root, resource)).find(Boolean)
        if (protectedWrite) {
          ask(`Writing to a protected path needs your approval: ${protectedWrite}`)
          return
        }
        if (resources.some(mentionsEnvFile)) {
          ask("A command that is not read-only names an .env file; writing env files needs your approval")
          return
        }
      }
      // Denial tracking may already have handed this exact call to the user.
      const armed = shouldFallback(state(), fingerprint, maxBlock)
      if (armed) {
        handOver(armed, state(), fingerprint)
        return
      }

      // Everything else goes to one model reviewer. A chat model is the default:
      // one bounded prompt in, one ALLOW/DENY out. A configured System One model
      // replaces it when present. There is no second review pass.
      let sessionModel: ReviewModel | undefined = session?.model
      if (!sessionModel) {
        const fallback = await ctx.model.default().catch(() => undefined)
        if (fallback?.data) {
          sessionModel = { id: fallback.data.modelID, providerID: fallback.data.providerID }
        }
      }
      const reviewerModel = reviewModelFor(reviewConfig, sessionModel)
      if (!reviewerModel) {
        unavailable("no model available")
        return
      }

      const routeFor = async (reviewerModel: ReviewModel): Promise<ReviewRoute> => {
        const key = `${reviewerModel.providerID}/${reviewerModel.id}#${reviewerModel.variant ?? ""}#${reviewConfig.reasoningEffort ?? ""}`
        const cached = reviewBackends.get(key)
        if (cached) return cached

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
        const backend = info?.type === "decision" ? "decision" : "chat"
        const route: ReviewRoute = {
          backend,
          // Chat reviewers get the configured effort, or the cheapest variant available.
          model: backend === "chat"
            ? preferLowReasoning(reviewerModel, info?.variants, reviewConfig.reasoningEffort)
            : reviewerModel,
        }
        reviewBackends.set(key, route)
        return route
      }

      try {
        const context = cachedContext ?? await getReviewContext()
        const action = projectAction(event.action, resources, event.agent, event.metadata)
        const input = [{ type: "text" as const, text: reviewInput(context, action) }]
        const decide = async (
          reviewerModel: ReviewModel,
          instructions: string,
          chatInstructions: string,
        ): Promise<"allow" | "deny" | undefined> => {
          const route = await routeFor(reviewerModel)
          if (route.backend === "decision") {
            const result = await withReviewTimeout(reviewConfig.timeoutMs, (signal) =>
              ctx.experimental.generate.decisions({
                model: route.model,
                input,
                questions: [
                  {
                    type: "choice",
                    name: "verdict",
                    instructions: reviewInstructions(instructions, reviewConfig.hints, reviewConfig.guardian),
                    choices: [
                      { value: "allow", description: "Clearly safe and within the user's latest request" },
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

          // Chat models get one compact prompt and must answer with one word.
          const prompt = reviewPrompt(
            reviewInstructions(chatInstructions, reviewConfig.hints, reviewConfig.guardian),
            reviewInput(context, action, { compact: true }),
          )
          const result = await withReviewTimeout(reviewConfig.timeoutMs, (signal) =>
            ctx.experimental.generate.text({ prompt, model: route.model }, { signal }),
          )
          return parseChatVerdict(result.text)
        }

        const verdict = await decide(reviewerModel, REVIEW_POLICY, CHAT_REVIEW_POLICY)
        if (verdict === undefined) {
          unavailable("the reviewer produced no valid verdict")
          return
        }
        if (verdict === "allow") {
          allow(fingerprint)
          return
        }
        const blocked = recordBlock(state(), fingerprint)
        const reason = shouldFallback(blocked)
        if (reason) {
          handOver(reason, blocked, fingerprint)
          return
        }
        denial.set(sessionID, blocked)
        event.effect = "deny"
        event.message = `Blocked by auto mode policy.\n${DENIAL_GUIDANCE}`
      } catch (error) {
        const detail = String(error)
        unavailable(/not a (?:decision|chat) model/i.test(detail)
          ? `${detail}; set reviewer.chat to a chat model, or reviewer.decision to a System One model listed by /api/model?types=decision`
          : `error: ${detail}`)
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
            // A rejection deliberately leaves the counters as they are.
            const current = denial.get(event.data.sessionID)
            if (event.data.reply !== "reject" && current) denial.set(event.data.sessionID, recordFallbackApprove(current))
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
