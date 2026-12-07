import assert from "node:assert/strict"
import test from "node:test"
import { hasSpecificAllow, isDangerousAllow } from "../dist-test/core/allow.js"

const allow = (action, resource) => ({ action, resource, effect: "allow" })

test("a concrete allow is safe; a broad or interpreter allow is not", () => {
  assert.equal(isDangerousAllow(allow("shell", "node app.js")), false)
  assert.equal(isDangerousAllow(allow("shell", "git push origin main")), false)
  assert.equal(isDangerousAllow(allow("shell", "*")), true)
  assert.equal(isDangerousAllow(allow("shell", "node *")), true)
  assert.equal(isDangerousAllow(allow("shell", "python:*")), true)
  assert.equal(isDangerousAllow(allow("shell", "python")), true)
  assert.equal(isDangerousAllow(allow("agent", "*")), true)
  assert.equal(isDangerousAllow(allow("skill", "pdf")), true)
  assert.equal(isDangerousAllow(allow("*", "src/**")), true)
})

test("specific allows must be concrete and cover every resource", () => {
  const rules = [allow("*", "*"), allow("shell", "node app.js")]
  assert.equal(hasSpecificAllow(rules, "shell", ["node app.js"]), true)
  assert.equal(hasSpecificAllow(rules, "shell", ["node other.js"]), false)
  assert.equal(hasSpecificAllow(rules, "shell", ["node app.js", "node other.js"]), false)
  // A broad rule does not count as a specific one.
  assert.equal(hasSpecificAllow([allow("shell", "*")], "shell", ["node app.js"]), false)
  // An agent allow never bypasses, even with a concrete-looking specifier.
  assert.equal(hasSpecificAllow([allow("agent", "coder")], "agent", ["coder"]), false)
  // No rules or no resources never bypass.
  assert.equal(hasSpecificAllow(undefined, "shell", ["node app.js"]), false)
  assert.equal(hasSpecificAllow(rules, "shell", []), false)
})
