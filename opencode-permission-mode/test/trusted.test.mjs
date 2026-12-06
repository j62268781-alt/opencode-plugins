import assert from "node:assert/strict"
import test from "node:test"
import { isTrustedCommand, trustedCommands } from "../dist-test/trusted.js"

test("trusted entries are command prefixes", () => {
  const trusted = trustedCommands({ autoMode: { trusted: ["python scripts/build.py", "npm test"] } })
  assert.equal(trusted.length, 2)
  assert.equal(isTrustedCommand("python scripts/build.py --fast", trusted), true)
  assert.equal(isTrustedCommand('python -c "import os"', trusted), false)
  assert.equal(isTrustedCommand("npm test -- --watch", trusted), true)
  assert.equal(isTrustedCommand("npm testx", trusted), false)
  assert.equal(isTrustedCommand("npm", trusted), false)
})

test("a single-word interpreter is a wildcard and is dropped", () => {
  const trusted = trustedCommands({ autoMode: { trusted: ["python", "npm", "rm", "bash", "ls"] } })
  assert.deepEqual(trusted, [["ls"]])
})

test("script syntax and flags are not entries", () => {
  const trusted = trustedCommands({
    autoMode: { trusted: ["npm test; rm -rf /", "npm test && ls", "-rf", "node app.js", 42] },
  })
  assert.deepEqual(trusted, [["node", "app.js"]])
})
