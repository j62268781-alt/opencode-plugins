/**
 * Denial tracking for auto mode (Qwen's state machine).
 *
 * Protects the user from loops when the reviewer keeps blocking or keeps
 * failing. The session stays in auto; only the offending call is handed to the
 * user. Block and unavailable counters cross-reset; totals are cumulative for
 * the session so alternating failures cannot avoid the cap.
 */
export interface Limits {
  readonly maxConsecutiveBlock: number
  readonly maxConsecutiveUnavailable: number
  readonly maxTotalDenials: number
}

export const LIMITS: Limits = { maxConsecutiveBlock: 3, maxConsecutiveUnavailable: 2, maxTotalDenials: 20 }

export type FallbackReason = "classifier_blocked_retry" | "consecutive_block" | "consecutive_unavailable" | "total_denial"

export interface DenialState {
  consecutiveBlock: number
  consecutiveUnavailable: number
  totalBlock: number
  totalUnavailable: number
  /** The action a reviewer block last refused; retrying exactly that is handed to the user once. */
  pendingRetry?: string
}

export const initialState = (): DenialState => ({ consecutiveBlock: 0, consecutiveUnavailable: 0, totalBlock: 0, totalUnavailable: 0 })

const atTotalCap = (state: DenialState, limits: Limits) => state.totalBlock + state.totalUnavailable >= limits.maxTotalDenials

/** A successful decision. Resets both consecutive counters. */
export function recordAllow(state: DenialState, fingerprint?: string): DenialState {
  const clearsRetry = fingerprint !== undefined && state.pendingRetry === fingerprint
  if (state.consecutiveBlock === 0 && state.consecutiveUnavailable === 0 && !clearsRetry) return state
  const next = { ...state, consecutiveBlock: 0, consecutiveUnavailable: 0 }
  if (clearsRetry) delete next.pendingRetry
  return next
}

/** A reviewer or guard block. Cross-resets the unavailable counter. */
export function recordBlock(state: DenialState, fingerprint?: string): DenialState {
  return {
    ...state,
    consecutiveBlock: state.consecutiveBlock + 1,
    consecutiveUnavailable: 0,
    totalBlock: state.totalBlock + 1,
    ...(fingerprint ? { pendingRetry: fingerprint } : {}),
  }
}

/** The reviewer could not respond. Cross-resets the block counter. */
export function recordUnavailable(state: DenialState): DenialState {
  return {
    ...state,
    consecutiveBlock: 0,
    consecutiveUnavailable: state.consecutiveUnavailable + 1,
    totalUnavailable: state.totalUnavailable + 1,
  }
}

/** Why a call skips the reviewer, or undefined when the reviewer may run. */
export function shouldFallback(state: DenialState, fingerprint?: string, limits: Limits = LIMITS): FallbackReason | undefined {
  if (atTotalCap(state, limits)) return "total_denial"
  if (state.consecutiveBlock >= limits.maxConsecutiveBlock) return "consecutive_block"
  if (state.consecutiveUnavailable >= limits.maxConsecutiveUnavailable) return "consecutive_unavailable"
  if (fingerprint !== undefined && state.pendingRetry === fingerprint) return "classifier_blocked_retry"
  return undefined
}

/** Consume the one-shot retry before its confirmation is shown. */
export function consumePendingRetry(state: DenialState): DenialState {
  if (state.pendingRetry === undefined) return state
  const next = { ...state }
  delete next.pendingRetry
  return next
}

/** The user approved a call handed to them: the reviewer is engaged again. */
export function recordFallbackApprove(state: DenialState, limits: Limits = LIMITS): DenialState {
  if (atTotalCap(state, limits)) return initialState()
  if (state.consecutiveBlock === 0 && state.consecutiveUnavailable === 0) return state
  return { ...state, consecutiveBlock: 0, consecutiveUnavailable: 0 }
}

export const DENIAL_GUIDANCE =
  "Do not try to complete the denied action through another tool, shell indirection, generated script, alias, symlink, config change, hook, command file, MCP configuration, encoded payload, or equivalent path. To request manual approval for this exact action, retry the same tool call without changing its arguments. You may continue with unrelated safe work or a genuinely safer alternative that does not accomplish the denied action."

export function fallbackMessage(reason: FallbackReason, detail = ""): string {
  const suffix = detail ? ` (${detail})` : ""
  switch (reason) {
    case "classifier_blocked_retry":
      return "Auto mode previously blocked this exact action. Review it manually."
    case "consecutive_block":
      return `Auto mode reached its consecutive denial limit on this action${suffix}. Review it manually.`
    case "consecutive_unavailable":
      return "Auto mode could not classify consecutive actions. Review this action manually."
    case "total_denial":
      return `Auto mode reached its session denial limit${suffix}. Review it manually.`
  }
}

export function unavailableMessage(detail: string): string {
  return `Auto Mode couldn't classify this action${detail ? ` (${detail})` : ""}. Review it manually. Switching to Default Mode is recommended if you want to continue without the classifier.`
}
