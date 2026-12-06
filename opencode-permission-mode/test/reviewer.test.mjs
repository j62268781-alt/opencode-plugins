import assert from "node:assert/strict"
import test from "node:test"
import {
  isSystemOneModel,
  parseReviewResult,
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

test("the two deadlines default to 30 seconds and 10 seconds", () => {
  assert.equal(reviewerSettings(undefined).timeoutMs, 30_000)
  assert.equal(reviewerSettings(undefined).stage1TimeoutMs, 10_000)
  const settings = reviewerSettings({
    autoMode: { classifier: { timeouts: { stage1Ms: "5s", stage2Ms: 45_000 } } },
  })
  assert.equal(settings.stage1TimeoutMs, 5_000)
  assert.equal(settings.timeoutMs, 45_000)
  // A tiny timeout is clamped to a usable minimum, but there is no upper clamp.
  assert.equal(
    reviewerSettings({ autoMode: { classifier: { timeouts: { stage2Ms: 1 } } } }).timeoutMs,
    100,
  )
})

test("the legacy reviewer timeout and guardian keys are ignored", () => {
  const settings = reviewerSettings({
    reviewer: { timeoutMs: 1_000, stage1TimeoutMs: 1_000, guardian: { allow: ["build"] } },
  })
  assert.equal(settings.timeoutMs, 30_000)
  assert.equal(settings.stage1TimeoutMs, 10_000)
  assert.deepEqual(settings.guardian.allow, [])
})

test("autoMode is the Qwen-aligned hints block", () => {
  const settings = reviewerSettings({
    autoMode: {
      hints: {
        allow: ["build"],
        softDeny: ["force push"],
        hardDeny: ["send secrets"],
      },
      environment: ["registry.npmjs.org"],
      classifyAllShell: true,
      classifier: { timeouts: { stage1Ms: "5s", stage2Ms: 45_000 } },
    },
  })
  assert.deepEqual(settings.guardian, {
    environment: ["registry.npmjs.org"],
    allow: ["build"],
    softDeny: ["force push"],
    hardDeny: ["send secrets"],
  })
  assert.equal(settings.classifyAllShell, true)
  assert.equal(settings.stage1TimeoutMs, 5_000)
  assert.equal(settings.timeoutMs, 45_000)
})

test("autoMode hints use Qwen's caps", () => {
  const allow = Array.from({ length: 60 }, (_, index) => `${index}-${"x".repeat(300)}`)
  const environment = Array.from({ length: 30 }, (_, index) => `env-${index}`)
  const settings = reviewerSettings({ autoMode: { hints: { allow }, environment } })
  assert.equal(settings.guardian.allow.length, 50)
  assert.ok(settings.guardian.allow.every((entry) => entry.length <= 200))
  assert.equal(settings.guardian.environment.length, 20)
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
      hints: "  prefer staging  ",
    },
  })
  assert.deepEqual(settings.stage2, chat)
  assert.deepEqual(settings.stage1, decision)
  assert.equal(settings.contextTurns, 3)
  assert.equal(settings.hints, "prefer staging")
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
  assert.equal(settings.hints, "")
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

test("guardian lists are trimmed, filtered and appended with precedence", () => {
  const settings = reviewerSettings({
    autoMode: {
      hints: {
        allow: ["push to origin feature branches"],
        softDeny: ["force push"],
        hardDeny: ["disable git hooks"],
      },
      environment: ["  registry.npmjs.org  ", "", 42],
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
    autoMode: { environment, hints: { hardDeny: ["disable git hooks"] } },
  })
  assert.deepEqual(settings.guardian.hardDeny, ["disable git hooks"])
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

test("a policy preset adds blocks under the user's own lists", () => {
  const strict = reviewerSettings({ autoMode: { policy: "strict", hints: { allow: ["run the tests"] } } })
  assert.ok(strict.guardian.softDeny.includes("writing outside build artifacts"))
  assert.deepEqual(strict.guardian.allow, ["run the tests"])
  assert.ok(strict.guardian.hardDeny.includes("destructive git operations"))

  const permissive = reviewerSettings({ autoMode: { policy: "permissive" } })
  assert.ok(!permissive.guardian.softDeny.includes("writing outside build artifacts"))
  assert.ok(permissive.guardian.softDeny.includes("destroying infrastructure"))

  // An unknown name changes nothing.
  assert.equal(reviewerSettings({ autoMode: { policy: "nonsense" } }).guardian.softDeny.length, 0)
  // No preset unless asked.
  assert.equal(reviewerSettings({ autoMode: { hints: { allow: ["x"] } } }).guardian.softDeny.length, 0)
})
