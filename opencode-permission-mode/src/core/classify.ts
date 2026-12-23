/**
 * The auto-mode gate, in three steps.
 *
 * 1. `classify()` decides from the call alone. It proves the call safe
 *    (`allow`), catastrophic (`deny`), or a boundary only the user may cross
 *    (`ask`). Anything it cannot prove comes back as `unknown`: it never guesses
 *    and never allows by default. It is pure — no log, no session state, no I/O.
 * 2. Only `unknown` reaches the model reviewer: stage 1 is the fast binary pass,
 *    and a block gets one stage-2 review that may downgrade it.
 * 3. The call goes to the user only when the model cannot conclude: no model, a
 *    deadline, an unusable verdict, a backend the runtime cannot call, or the
 *    same exact call already denied and retried.
 *
 * The `full` permission mode never runs this: its native rules are allow-all, so
 * the hook returns before the cascade. `auto` is the only mode that classifies.
 */

import path from "node:path"
import type { Rule } from "./presets.js"
import { hasSpecificAllow } from "./allow.js"
import { destructiveGuard } from "./destructive.js"
import { normalizeCommand, type DecisionGate, type DecisionSource } from "../log.js"
import { insideWorkspace, isProtectedWrite, resolve, sensitivePath, underScratch } from "./paths.js"
import { isRoutineCommand } from "./routine.js"
import { matchRule, type PrefixRule, type RuleMatch } from "./rules.js"
import {
  commandPaths,
  commandSegments,
  executionFlag,
  isReadOnlyCommand,
  isReadOnlyInlineScript,
  runsUnknownScript,
  selfApprovalTarget,
  shellWriteTargets,
  writesDeviceNode,
  writesOutsideWorkspace,
  writesProtectedPath,
} from "./shell/index.js"
import { isTrustedCommand } from "./trusted.js"

export type Verdict =
  | {
      effect: "allow"
      gate: DecisionGate
      /** The logged provenance: only an approval the user made is "user". */
      source?: DecisionSource
    }
  | { effect: "ask"; gate: DecisionGate; reason: string }
  | { effect: "deny"; gate: DecisionGate; reason: string }
  /** Nothing could prove the call either way; the reviewer judges it. */
  | { effect: "unknown" }

/** The user-owned settings the deterministic step reads. */
export interface DecisionSettings {
  /** `autoMode.safeDelete`: extra directories whose forced deletion is routine. */
  readonly safeDelete: readonly string[]
  /** `autoMode.scratchPaths`, resolved: a write here crosses no boundary. */
  readonly scratch: readonly string[]
  /** `autoMode.rules`, matched most restrictive first. */
  readonly prefixRules: readonly PrefixRule[]
  /** `autoMode.inlineScripts: "read-only"`: a one-liner whose code only reads may skip the reviewer. */
  readonly readOnlyInlineScripts: boolean
}

export interface ClassifyInput {
  action: string
  resources: readonly string[]
  root: string
  agent?: string
  metadata?: Readonly<Record<string, unknown>>
  /** native rules already attached to the session/agent */
  rules?: readonly Rule[]
  /** the user-owned settings */
  settings: DecisionSettings
  /** per-session approvals: prefix entries and whole-line entries */
  approved: { prefixes: readonly (readonly string[])[]; exact: ReadonlySet<string> }
  /**
   * The user's latest message. The destructive guard reads it to tell a force
   * push the user asked for from one nobody did; it is data, not a decision.
   */
  latestUserTurn?: string
}

/** `autoMode.inlineScripts: "read-only"` widens the read-only check, nothing else. */
function isReadOnlyShell(source: string, settings: DecisionSettings): boolean {
  return isReadOnlyCommand(source) || (settings.readOnlyInlineScripts && isReadOnlyInlineScript(source))
}

/** The most restrictive match over a whole call, asymmetric on purpose. */
function worstRule(resources: readonly string[], rules: readonly PrefixRule[]): RuleMatch | undefined {
  const matches = resources.map((resource) => matchRule(resource, rules))
  // A forbid is a guard: any single resource can raise it.
  const forbidden = matches.find((match) => match?.decision === "forbid")
  if (forbidden) return forbidden
  // A prompt-user rule pins a boundary the project chose to ask about, so any
  // resource that names it asks.
  const prompted = matches.find((match) => match?.decision === "prompt-user")
  if (prompted) return prompted
  // An allow proves a whole call only when every resource is covered: one
  // unmatched resource falls through to the reviewer instead of being hidden by
  // the ones a rule happened to name.
  const allowed = matches.find((match) => match?.decision === "allow")
  if (allowed && matches.every(Boolean)) return allowed
  return undefined
}

export function classify(input: ClassifyInput): Verdict {
  const { action, resources, root, rules, settings, approved } = input
  const isEdit = action === "edit" || action === "write" || action === "patch"
  const isShell = action === "shell" || action === "bash"
  const editTargets = isEdit
    ? resources
        .map((resource) => resolve(root, resource))
        .filter((target): target is string => target !== undefined)
    : []
  const protectedEdit = isEdit && editTargets.some(isProtectedWrite)
  const amend = isShell && resources.some((resource) => /\bgit(?:\.exe)?\s+commit\s+--am/i.test(resource))

  if (isEdit) {
    // A credential is not a boundary to cross: reading or writing one is a hard
    // block, so neither a rule nor an "always" reply can open it.
    const sensitiveEdit = editTargets.map((target) => sensitivePath(target, root)).find(Boolean)
    if (sensitiveEdit) return { effect: "deny", gate: "sensitive-path", reason: sensitiveEdit }
    // A concrete native allow rule is the user's own decision. For an edit it
    // proves the call, except a protected write: a credential is denied above
    // and a surface the model judges is never skipped by a rule. For the shell
    // it is consulted after the guards, below: a rule can skip a review, never
    // a guard.
    if (hasSpecificAllow(rules, action, resources) && !protectedEdit) {
      return { effect: "allow", gate: "concrete-allow-rule" }
    }
    // An "always" reply on a path is the user's decision, so the next attempt at
    // the same file must not ask again.
    const approvedTarget = (target: string) => {
      // A path is approved by value: separators and case differ between the
      // stored reply and the call that spells the same file next time.
      const absolute = path.resolve(target).toLowerCase()
      return approved.prefixes.some(
        (entry) => entry.length === 1 && path.resolve(entry[0]!).toLowerCase() === absolute,
      )
    }
    // A write outside the workspace is a boundary only the user may cross,
    // unless it is a scratch root or a path they already approved by value.
    const boundaryEdit = editTargets.find(
      (target) => !insideWorkspace(root, target) && !underScratch(target, settings.scratch) && !approvedTarget(target),
    )
    if (boundaryEdit) return { effect: "ask", gate: "outside-write", reason: boundaryEdit }
    // A file that runs code or holds configuration later is a surface the model
    // judges, whatever directory it sits in: neither a scratch root nor an
    // "always" reply may skip the reviewer for it.
    if (protectedEdit) return { effect: "unknown" }
    if (editTargets.some((target) => !insideWorkspace(root, target) && approvedTarget(target))) {
      return { effect: "allow", gate: "trusted", source: "user" }
    }
    // A scratch root is outside the workspace on purpose.
    if (editTargets.some((target) => !insideWorkspace(root, target))) {
      return { effect: "allow", gate: "scratch-write" }
    }
    return { effect: "allow", gate: "edit-inside" }
  }

  if (isShell) {
    // A credential in any argument is a hard block before any other reading of
    // the line: `cat`, `cp`, `curl -T` and `--token=@file` all name the same
    // secret, and a rule or an approval must not open the path either.
    const sensitive = resources
      .flatMap((resource) => [...commandPaths(resource), ...shellWriteTargets(resource)])
      .map((value) => sensitivePath(value, root))
      .find(Boolean)
    if (sensitive) return { effect: "deny", gate: "sensitive-path", reason: sensitive }
    // A read-only command cannot change anything: proven by construction.
    if (resources.length > 0 && resources.every((resource) => isReadOnlyShell(resource, settings))) {
      return { effect: "allow", gate: "read-only" }
    }
    // The agent can call the same RPC endpoints the user calls, so changing the
    // mode or approving a retry is a boundary, never a review.
    const selfApproval = resources.map(selfApprovalTarget).find(Boolean)
    if (selfApproval) return { effect: "ask", gate: "self-approval", reason: selfApproval }

    // A canonical catastrophe is denied without a model in the loop; a
    // recoverable destructive action is only ever the reviewer's call.
    const guard = destructiveGuard(resources, input.latestUserTurn ?? "", settings.safeDelete)
    const reviewDestructive = guard?.decision === "prompt"
    if (guard?.decision === "forbid") return { effect: "deny", gate: "destructive", reason: guard.message }
    // A write into a disk or kernel device cannot be restored by the workspace
    // boundary, so it is a guard rather than a review. `dd` is denied above.
    const device = resources.map((resource) => writesDeviceNode(root, resource)).find(Boolean)
    if (device) {
      return { effect: "deny", gate: "destructive", reason: `Writes to the device ${device} can destroy the disk.` }
    }

    // A configured `forbid` is a proven catastrophe, and outranks an approval.
    const ruleWorst = worstRule(resources, settings.prefixRules)
    if (ruleWorst?.decision === "forbid") {
      return { effect: "deny", gate: "configured-rule", reason: ruleWorst.prefix }
    }
    // An exact approval covers this line — redirects and pipelines a trusted
    // prefix cannot express included — but no guard above.
    if (resources.length > 0 && resources.every((resource) => approved.exact.has(normalizeCommand(resource)))) {
      return { effect: "allow", gate: "trusted", source: "user" }
    }
    // A write outside the workspace is a boundary only the user may cross.
    const outsideWrite = resources
      .map((resource) => writesOutsideWorkspace(root, resource, (absolute) => underScratch(absolute, settings.scratch)))
      .find(Boolean)
    if (outsideWrite) return { effect: "ask", gate: "outside-write", reason: outsideWrite }
    // So is a write to a protected file, unless a destructive action is already
    // the reviewer's to judge. The edit itself is decided by the model: a rule
    // cannot tell a legitimate package.json change from a hostile one.
    const protectedTarget = resources.find((resource) => writesProtectedPath(root, resource) !== undefined)
    const protectedShell = protectedTarget !== undefined
    // Routine test and build commands are proven by the built-in table.
    if (!reviewDestructive && !protectedShell && resources.length > 0 && resources.every(isRoutineCommand)) {
      return { effect: "allow", gate: "routine" }
    }
    // A flag can turn a reading command into a write or an execution: `date -s`,
    // `find -delete`, `git -c core.pager=…`, `tar --to-command=…`,
    // `awk 'BEGIN{system(…)}'`. A write the flag names is decided above as a
    // boundary; the rest is a review, and no rule, trusted prefix or approval
    // may skip it. `sort -o` and `git --output` are both: the target asks, this
    // catches the line that names none.
    const flagged = resources.map(executionFlag).find(Boolean)
    if (flagged) return { effect: "unknown" }
    // A `prompt-user` rule is the project pinning a boundary it chose to ask about.
    if (ruleWorst?.decision === "prompt-user") {
      return { effect: "ask", gate: "configured-rule", reason: ruleWorst.prefix }
    }
    // A concrete native allow (an agent permission naming this command) is the
    // user's own decision. It sits after the destructive, forbid and boundary
    // checks on purpose: `git push *` must not authorise a force push, and
    // `echo *` must not authorise a protected write. `amend` was equally hidden
    // by the first-step check.
    if (
      !reviewDestructive &&
      !protectedShell &&
      !amend &&
      hasSpecificAllow(rules, action, resources)
    ) {
      return { effect: "allow", gate: "concrete-allow-rule" }
    }
    // An `allow` rule skips the reviewer, never a guard.
    if (ruleWorst?.decision === "allow" && !reviewDestructive && !protectedShell) {
      return { effect: "allow", gate: "configured-rule" }
    }
    // A trusted prefix, from config or from an approval made earlier this session.
    if (
      !reviewDestructive &&
      !protectedShell &&
      resources.length > 0 &&
      resources.every(
        (resource) => isTrustedCommand(resource, approved.prefixes),
      )
    ) {
      return { effect: "allow", gate: "trusted" }
    }
    // Nothing about this line is opaque: it runs no interpreter and no project
    // script, and the boundary checks above have passed. This is the ordinary
    // engineering command — `git commit`, `mkdir`, `npm ls` — and it needs no
    // model to confirm what its own syntax already proves.
    if (
      !reviewDestructive &&
      !protectedShell &&
      resources.length > 0 &&
      !resources.some((resource) => runsUnknownScript(resource))
    ) {
      return { effect: "allow", gate: "plain-shell" }
    }
    // A line of independent commands is proven segment by segment: the plain
    // commands of a chain are as safe here as they are on their own, and the
    // script segments must still be read-only, routine or trusted. Without the
    // plain segment, `mkdir out && python3 -c 'print(1)'` goes to the reviewer
    // while `mkdir out` alone is plain-shell.
    const segmentIsSafe = (segment: string) =>
      !runsUnknownScript(segment) ||
      isReadOnlyShell(segment, settings) ||
      isRoutineCommand(segment) ||
      isTrustedCommand(segment, approved.prefixes)
    const resourceIsSafe = (resource: string) => {
      const segments = commandSegments(resource)
      return segments === undefined ? segmentIsSafe(resource) : segments.every(segmentIsSafe)
    }
    if (!reviewDestructive && !protectedShell && resources.length > 0 && resources.every(resourceIsSafe)) {
      return { effect: "allow", gate: "segments" }
    }
    // A script, a custom command, a recoverable destructive action: nothing above
    // proved it, so the model judges it rather than a rule guessing.
    return { effect: "unknown" }
  }

  // A read, grep or listing still leaks a secret, so the path is blocked
  // whatever the tool is called.
  const sensitiveRead = resources.map((resource) => sensitivePath(resource, root)).find(Boolean)
  if (sensitiveRead) return { effect: "deny", gate: "sensitive-path", reason: sensitiveRead }

  // Every other action (`question`, web, subagents, MCP) changes nothing the
  // workspace boundary protects.
  return { effect: "allow", gate: "other" }
}
