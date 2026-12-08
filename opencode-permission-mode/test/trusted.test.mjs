import assert from "node:assert/strict"
import test from "node:test"
import { isTrustedCommand, memoryEntry } from "../dist-test/core/trusted.js"

const entries = (...commands) => commands.map((command) => memoryEntry(command)).filter(Boolean)

test("an approved command is a whole-word prefix", () => {
  const trusted = entries("python scripts/build.py", "npm test")
  assert.equal(trusted.length, 2)
  assert.equal(isTrustedCommand("python scripts/build.py --fast", trusted), true)
  assert.equal(isTrustedCommand('python -c "import os"', trusted), false)
  assert.equal(isTrustedCommand("npm test -- --watch", trusted), true)
  assert.equal(isTrustedCommand("npm testx", trusted), false)
  assert.equal(isTrustedCommand("npm", trusted), false)
})

test("an entry that runs whatever it is given is dropped", () => {
  const trusted = entries("python", "npm", "rm", "bash", "ls")
  assert.deepEqual(trusted, [["ls"]])
})

test("shell syntax and a leading flag are not a command entry", () => {
  const trusted = entries("npm test; rm -rf /", "npm test && ls", "-rf", "node app.js", 42)
  assert.deepEqual(trusted, [["node", "app.js"]])
})
