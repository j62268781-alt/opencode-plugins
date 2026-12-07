import assert from "node:assert/strict"
import test from "node:test"
import { matchRule, prefixRules } from "../dist-test/core/rules.js"

test("rules carry a decision and are matched by whole-word prefix", () => {
  const rules = prefixRules({
    autoMode: {
      rules: [
        { prefix: ["npm", "test"], decision: "allow" },
        { prefix: ["git", "push"], decision: "prompt-user" },
        { prefix: ["terraform", "destroy"], decision: "forbid" },
      ],
    },
  })
  assert.equal(rules.length, 3)
  assert.deepEqual(matchRule("npm test -- --watch", rules), { decision: "allow", prefix: "npm test" })
  assert.deepEqual(matchRule("git push --force origin main", rules), { decision: "prompt-user", prefix: "git push" })
  assert.deepEqual(matchRule("terraform destroy -auto-approve", rules), { decision: "forbid", prefix: "terraform destroy" })
  assert.equal(matchRule("npm testx", rules), undefined)
  assert.equal(matchRule("npm", rules), undefined)
})

test("the most restrictive matching rule wins", () => {
  const rules = prefixRules({
    autoMode: {
      rules: [
        { prefix: ["git"], decision: "allow" },
        { prefix: ["git", "push"], decision: "prompt-user" },
      ],
    },
  })
  assert.equal(matchRule("git push origin main", rules)?.decision, "prompt-user")
  assert.equal(matchRule("git status", rules)?.decision, "allow")
})

test("a bare interpreter is dropped from an allow rule but not from forbid", () => {
  const rules = prefixRules({
    autoMode: {
      rules: [
        { prefix: ["python"], decision: "allow" },
        { prefix: ["sudo"], decision: "forbid" },
      ],
    },
  })
  assert.deepEqual(rules, [{ prefix: ["sudo"], decision: "forbid" }])
})

test("the trusted shorthand becomes allow rules", () => {
  const rules = prefixRules({ autoMode: { trusted: ["npm run build"] } })
  assert.deepEqual(rules, [{ prefix: ["npm", "run", "build"], decision: "allow" }])
})
