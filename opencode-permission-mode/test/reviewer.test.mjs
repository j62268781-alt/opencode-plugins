import assert from "node:assert/strict"
import test from "node:test"
import {
  isSystemOneModel,
  parseReviewResult,
  preferLowReasoning,
  reviewModelFor,
  reviewerSettings,
} from "../dist-test/review/reviewer.js"

const chatConfig = { provider: "test", id: "chat-reviewer" }
const chat = { providerID: "test", id: "chat-reviewer" }
const decisionConfig = { provider: "opencode", id: "jev-1.13" }
const decision = { providerID: "opencode", id: "jev-1.13" }
const session = { providerID: "test", id: "session-model" }

test("the two deadlines are fixed and no option moves them", () => {
  assert.equal(reviewerSettings(undefined).timeoutMs, 30_000)
  assert.equal(reviewerSettings(undefined).stage1TimeoutMs, 10_000)
  const configured = reviewerSettings({
    autoMode: { limits: { maxTotalDenials: 1 } },
    reviewer: { timeoutMs: 1, stage1TimeoutMs: 1 },
  })
  assert.equal(configured.stage1TimeoutMs, 10_000)
  assert.equal(configured.timeoutMs, 30_000)
})

test("stage-2 results parse JSON, labelled text and plain words", () => {
  assert.deepEqual(parseReviewResult('{"allow": false, "reason": "force push"}'), { verdict: "deny", reason: "force push" })
  assert.deepEqual(parseReviewResult('{"shouldBlock": true, "reason": "exfil"}'), { verdict: "deny", reason: "exfil" })
  assert.deepEqual(parseReviewResult('{"verdict": "allow"}'), { verdict: "allow", reason: "" })
  assert.deepEqual(parseReviewResult("DENY: deletes work"), { verdict: "deny", reason: "deletes work" })
  assert.deepEqual(parseReviewResult("ALLOW"), { verdict: "allow", reason: "" })
  assert.equal(parseReviewResult("maybe"), undefined)
})

test("reviewer accepts chat, decision, reasoning effort and provider names", () => {
  const settings = reviewerSettings({
    reviewer: {
      stage2: chatConfig,
      stage1: decisionConfig,
      contextTurns: 3,
    },
  })
  assert.deepEqual(settings.stage2, chat)
  assert.deepEqual(settings.stage1, decision)
  assert.equal(settings.contextTurns, 3)
})

test("old top-level reviewer keys are ignored", () => {
  const settings = reviewerSettings({
    reviewModel: decisionConfig,
    fastModel: chatConfig,
    reviewTimeoutMs: 1_000,
    reviewContextTurns: 8,
    reviewerHints: "old",
  })
  assert.equal(settings.stage2, undefined)
  assert.equal(settings.stage1, undefined)
  assert.equal(settings.timeoutMs, 30_000)
  assert.equal(settings.contextTurns, 5)
})

test("one review call prefers decision, then chat, then the session model", () => {
  assert.deepEqual(
    reviewModelFor(reviewerSettings({ reviewer: { stage2: chatConfig, stage1: decisionConfig } }), session),
    decision,
  )
  assert.deepEqual(reviewModelFor(reviewerSettings({ reviewer: { stage2: chatConfig } }), session), chat)
  assert.deepEqual(reviewModelFor(reviewerSettings({ reviewer: { stage1: decisionConfig } }), session), decision)
  assert.deepEqual(reviewModelFor(reviewerSettings({}), session), session)
  assert.equal(reviewModelFor(reviewerSettings({}), undefined), undefined)
})

test("configured reasoning effort picks a catalog variant and explicit variants win", () => {
  const base = { providerID: "test", id: "chat-reviewer" }
  assert.deepEqual(
    preferLowReasoning(base, [{ id: "high" }, { id: "medium" }, { id: "low" }], "medium"),
    { ...base, variant: "medium" },
  )
  assert.deepEqual(preferLowReasoning(base, [{ id: "high" }, { id: "low" }]), { ...base, variant: "low" })
  assert.deepEqual(
    preferLowReasoning({ ...base, variant: "high" }, [{ id: "low" }], "low"),
    { ...base, variant: "high" },
  )
  // Without a catalog, an explicit effort is trusted.
  assert.deepEqual(preferLowReasoning(base, undefined, "low"), { ...base, variant: "low" })
})

test("a gateway decision model is detected, and an explicit type wins", () => {
  assert.equal(isSystemOneModel({ providerID: "magpie", id: "qwen-decision/decision-model-preview" }), true)
  assert.equal(isSystemOneModel({ providerID: "magpie", id: "auto/deepseek-flash" }), false)
  assert.equal(isSystemOneModel({ providerID: "magpie", id: "auto/deepseek-flash", type: "decision" }), true)
  assert.equal(isSystemOneModel({ providerID: "opencode", id: "jev-1.13", type: "chat" }), false)

  const settings = reviewerSettings({
    reviewer: { stage1: { provider: "magpie", id: "auto/deepseek-flash", type: "decision", reasoningEffort: "HIGH" } },
  })
  assert.equal(settings.stage1.type, "decision")
  assert.equal(settings.stage1.reasoningEffort, "high")
})
