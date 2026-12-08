import assert from "node:assert/strict"
import test from "node:test"
import { matchRule, prefixRules } from "../dist-test/core/rules.js"

test("rules use the permissions shape and match by whole-word prefix", () => {
  const rules = prefixRules({
    autoMode: {
      rules: [
        { resource: "npm test", effect: "allow" },
        { resource: "git push", effect: "prompt-user" },
        { resource: "terraform destroy", effect: "forbid" },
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
        { resource: "git", effect: "allow" },
        { resource: "git push", effect: "prompt-user" },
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
        { resource: "python", effect: "allow" },
        { resource: "sudo", effect: "forbid" },
      ],
    },
  })
  assert.deepEqual(rules, [{ prefix: ["sudo"], decision: "forbid" }])
})

test("action is optional and a native entry may carry it", () => {
  const rules = prefixRules({
    autoMode: {
      rules: [
        { action: "shell", resource: "docker compose up", effect: "allow" },
        { action: "bash", resource: "make test", effect: "allow" },
        { action: "*", resource: "go test", effect: "allow" },
        { action: "edit", resource: "package.json", effect: "allow" },
        { action: "read", resource: "src/a.ts", effect: "allow" },
      ],
    },
  })
  assert.deepEqual(rules.map((rule) => rule.prefix.join(" ")), ["docker compose up", "make test", "go test"])
})

test("a trailing wildcard is the native way to say arguments may follow", () => {
  const rules = prefixRules({
    autoMode: { rules: [{ resource: "docker compose up *", effect: "allow" }] },
  })
  assert.deepEqual(rules, [{ prefix: ["docker", "compose", "up"], decision: "allow" }])
  assert.equal(matchRule("docker compose up -d", rules)?.decision, "allow")
  // `git *` is the same statement about the whole tool; the guards still run.
  assert.deepEqual(prefixRules({ autoMode: { rules: [{ resource: "git *", effect: "allow" }] } }), [
    { prefix: ["git"], decision: "allow" },
  ])
})

test("a wildcard anywhere else is refused, as are other unsafe entries", () => {
  const rules = prefixRules({
    autoMode: {
      rules: [
        { resource: "*", effect: "allow" },
        { resource: "* foo", effect: "allow" },
        { resource: "git push*", effect: "allow" },
        { resource: "npm test; rm -rf /", effect: "allow" },
        { resource: "npm $(whoami)", effect: "allow" },
        { resource: "a b c d e f g", effect: "allow" },
        { resource: "", effect: "allow" },
        { resource: "npm test", effect: "deny" },
        { resource: "npm test", effect: "ask" },
        { resource: 42, effect: "allow" },
        { effect: "allow" },
      ],
    },
  })
  assert.deepEqual(rules, [])
})
