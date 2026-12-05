import assert from "node:assert/strict"
import test from "node:test"
import {
  preferLowReasoning,
  reviewInstructions,
  reviewModelFor,
  reviewerSettings,
} from "../dist-test/reviewer.js"

const chatConfig = { provider: "test", id: "chat-reviewer" }
const chat = { providerID: "test", id: "chat-reviewer" }
const decisionConfig = { provider: "opencode", id: "jev-1.13" }
const decision = { providerID: "opencode", id: "jev-1.13" }
const session = { providerID: "test", id: "session-model" }

test("reviewer settings default to a 30 second timeout and no size ceiling", () => {
  assert.equal(reviewerSettings(undefined).timeoutMs, 30_000)
  assert.equal(reviewerSettings({ reviewer: { timeoutMs: 600_000 } }).timeoutMs, 600_000)
  assert.equal(reviewerSettings({ reviewer: { timeoutMs: "45s" } }).timeoutMs, 45_000)
  assert.equal(reviewerSettings({ reviewer: { timeoutMs: "45000ms" } }).timeoutMs, 45_000)
  // A tiny timeout is clamped to a usable minimum, but there is no upper clamp.
  assert.equal(reviewerSettings({ reviewer: { timeoutMs: 1 } }).timeoutMs, 100)
})

test("reviewer accepts chat, decision, reasoning effort and provider names", () => {
  const settings = reviewerSettings({
    reviewer: {
      chat: chatConfig,
      decision: decisionConfig,
      timeoutMs: 12_000,
      contextTurns: 3,
      hints: "  prefer staging  ",
      reasoningEffort: " LOW ",
    },
  })
  assert.deepEqual(settings.chat, chat)
  assert.deepEqual(settings.decision, decision)
  assert.equal(settings.timeoutMs, 12_000)
  assert.equal(settings.contextTurns, 3)
  assert.equal(settings.hints, "prefer staging")
  assert.equal(settings.reasoningEffort, "low")
})

test("old top-level reviewer keys are ignored", () => {
  const settings = reviewerSettings({
    reviewModel: decisionConfig,
    fastModel: chatConfig,
    reviewTimeoutMs: 1_000,
    reviewContextTurns: 8,
    reviewerHints: "old",
  })
  assert.equal(settings.chat, undefined)
  assert.equal(settings.decision, undefined)
  assert.equal(settings.timeoutMs, 30_000)
  assert.equal(settings.contextTurns, 5)
  assert.equal(settings.hints, "")
})

test("one review call prefers decision, then chat, then the session model", () => {
  assert.deepEqual(
    reviewModelFor(reviewerSettings({ reviewer: { chat: chatConfig, decision: decisionConfig } }), session),
    decision,
  )
  assert.deepEqual(reviewModelFor(reviewerSettings({ reviewer: { chat: chatConfig } }), session), chat)
  assert.deepEqual(reviewModelFor(reviewerSettings({ reviewer: { decision: decisionConfig } }), session), decision)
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

test("guardian lists are trimmed, filtered and appended with precedence", () => {
  const settings = reviewerSettings({
    reviewer: {
      guardian: {
        environment: ["  registry.npmjs.org  ", "", 42],
        allow: ["push to origin feature branches"],
        softDeny: ["force push"],
        hardDeny: ["disable git hooks"],
      },
    },
  })
  assert.deepEqual(settings.guardian, {
    environment: ["registry.npmjs.org"],
    allow: ["push to origin feature branches"],
    softDeny: ["force push"],
    hardDeny: ["disable git hooks"],
  })

  const instructions = reviewInstructions("BASE POLICY", "prefer staging", settings.guardian)
  assert.match(instructions, /^BASE POLICY/)
  assert.match(instructions, /prefer staging/)
  assert.match(instructions, /User-defined trusted infrastructure/)
  assert.match(instructions, /configuration, not action data/)
  assert.match(instructions, /Precedence: hard deny > soft deny/)
  assert.match(instructions, /registry\.npmjs\.org/)
  assert.match(instructions, /push to origin feature branches/)
  assert.match(instructions, /force push/)
  assert.match(instructions, /disable git hooks/)
})

test("guardian entries never turn into an allow when the lists are empty", () => {
  const instructions = reviewInstructions("BASE POLICY", "", reviewerSettings({}).guardian)
  assert.equal(instructions, "BASE POLICY")
})

test("hard-deny entries are kept even when earlier lists consume the budget", () => {
  const environment = Array.from({ length: 100 }, (_, index) => `env-${index}-${"x".repeat(1000)}`)
  const settings = reviewerSettings({
    reviewer: { guardian: { environment, hardDeny: ["disable git hooks"] } },
  })
  assert.deepEqual(settings.guardian.hardDeny, ["disable git hooks"])
})
