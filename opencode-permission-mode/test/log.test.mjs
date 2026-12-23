import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import {
  commandPrefix,
  DecisionLog,
  decisionEntry,
  logSettings,
  readLog,
  replyEntry,
  statsFor,
} from "../dist-test/log.js"

const SESSION = "ses_test"

function workspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "permission-log-"))
  return { base, file: path.join(base, "state", "decisions.jsonl") }
}

function entry(outcome, commands, gate = "reviewer", extra = {}) {
  return decisionEntry({
    sessionID: SESSION,
    action: "shell",
    commands,
    outcome,
    gate,
    mode: "auto",
    source: outcome === "allow" ? "deterministic" : "reviewer",
    ...extra,
  })
}

test("log settings are opt-in and bounded", () => {
  const off = logSettings(undefined)
  assert.equal(off.enabled, false)
  assert.equal(off.includeAllowed, false)
  assert.match(off.path, /decisions\.jsonl$/)

  const on = logSettings({
    log: { enabled: true, includeAllowed: true, path: "~/decisions.jsonl", maxBytes: 1024, ringSize: 999_999 },
  })
  assert.equal(on.enabled, true)
  assert.equal(on.includeAllowed, true)
  assert.equal(on.maxBytes, 1024)
  assert.equal(on.ringSize, 5_000)
  assert.match(on.path, /decisions\.jsonl$/)
})

test("allowed decisions stay in memory unless includeAllowed is set", () => {
  const { file } = workspace()
  const log = new DecisionLog(logSettings({ log: { enabled: true, path: file } }))
  const allowed = entry("allow", ["npm test"])
  const denied = entry("deny", ["rm -rf src"])

  log.record(allowed)
  log.record(denied)

  const written = readLog(file)
  assert.equal(written.length, 1)
  assert.equal(written[0].outcome, "deny")

  // The file is the record once it exists; the allowed call is not part of it.
  assert.deepEqual(log.recent().map((record) => record.outcome), ["deny"])
})

test("an allow the reviewer produced is written, a deterministic one is not", () => {
  const { file } = workspace()
  const log = new DecisionLog(logSettings({ log: { enabled: true, path: file } }))
  // A model request is the expensive decision, so it is the one the file keeps.
  log.record(entry("allow", ["node -e '...'"], "reviewer", { source: "reviewer" }))
  const deterministic = entry("allow", ["ls -la"], "read-only")
  log.record(deterministic)
  log.record(entry("allow", ["npm run build"], "routine"))

  const written = readLog(file)
  assert.equal(written.length, 1)
  assert.equal(written[0].gate, "reviewer")
  assert.equal(written[0].source, "reviewer")

  // The in-memory ring still holds the fast-path decision, so a retry can name it.
  assert.ok(log.find(deterministic.id))
})

test("includeAllowed writes every decision", () => {
  const { file } = workspace()
  const log = new DecisionLog(logSettings({ log: { enabled: true, includeAllowed: true, path: file } }))
  log.record(entry("allow", ["npm test"], "routine"))
  log.record(entry("ask", ["node app.js"]))
  assert.deepEqual(readLog(file).map((record) => record.outcome), ["allow", "ask"])
})

test("the log keeps one previous generation when it grows past maxBytes", () => {
  const { file } = workspace()
  const log = new DecisionLog(logSettings({ log: { enabled: true, path: file, maxBytes: 1 } }))

  log.record(entry("deny", ["rm -rf src"]))
  log.record(entry("deny", ["rm -rf dist"]))

  assert.ok(fs.existsSync(file))
  assert.ok(fs.existsSync(`${file}.1`))
  assert.equal(readLog(file).length, 1)
  assert.equal(readLog(`${file}.1`).length, 1)
})

test("a logged decision can be found by id, in the file after a reload", () => {
  const { file } = workspace()
  const first = new DecisionLog(logSettings({ log: { enabled: true, path: file } }))
  const denied = entry("deny", ["node app.js"])
  first.record(denied)

  const reloaded = new DecisionLog(logSettings({ log: { enabled: true, path: file } }))
  const found = reloaded.find(denied.id)
  assert.equal(found?.id, denied.id)
  assert.deepEqual(found?.commands, ["node app.js"])
})

test("stats group by command and name the commands that were asked and approved", () => {
  const records = [
    entry("ask", ["npm install left-pad --save"]),
    replyEntry({ sessionID: SESSION, reply: "always", commands: ["npm install left-pad --save"], action: "shell", outcome: "allow" }),
    entry("deny", ["rm -rf src"]),
    entry("allow", ["npm test"], "routine"),
  ]
  const stats = statsFor(records)

  assert.equal(stats.total, 3)
  assert.equal(stats.outcomes.ask, 1)
  assert.equal(stats.outcomes.deny, 1)
  assert.equal(stats.outcomes.allow, 1)
  assert.equal(stats.gates.routine, 1)

  const install = stats.commands.find((command) => command.prefix === "npm install")
  assert.equal(install?.ask, 1)
  assert.equal(install?.approved, 1)
  // Asked, approved, never denied: a candidate for `autoMode.rules`.
  assert.deepEqual(stats.candidates.map((command) => command.prefix), ["npm install"])

  const remove = stats.commands.find((command) => command.prefix === "rm -rf")
  assert.equal(remove?.deny, 1)
  assert.equal(remove?.approved, 0)
})

test("stats keep non-shell actions in totals but out of command candidates", () => {
  const edit = decisionEntry({
    sessionID: SESSION,
    action: "edit",
    commands: ["/Users/me/.config/opencode/opencode.jsonc"],
    outcome: "ask",
    gate: "edit-inside",
    mode: "auto",
    source: "deterministic",
  })
  const reply = replyEntry({
    sessionID: SESSION,
    reply: "always",
    commands: ["/Users/me/.config/opencode/opencode.jsonc"],
    action: "edit",
    outcome: "allow",
  })
  const stats = statsFor([edit, reply])

  assert.equal(stats.total, 1)
  assert.equal(stats.gates["edit-inside"], 1)
  assert.deepEqual(stats.commands, [])
  assert.deepEqual(stats.candidates, [])
})

test("a prefix is the first two words of the first simple command", () => {
  assert.equal(commandPrefix("npm   install left-pad"), "npm install")
  assert.equal(commandPrefix("FOO=1 node app.js && npm test"), "node app.js")
  assert.equal(commandPrefix("git commit -m 'x' | tee out.txt"), "git commit")
  assert.equal(commandPrefix("Unzip archive.zip"), "Unzip archive.zip")
  assert.equal(commandPrefix("   "), "(empty)")
})
