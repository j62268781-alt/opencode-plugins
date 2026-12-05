import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import plugin from "../dist-test/index.js"

const MODE_KEY = "capsule.permissionMode"
const SESSION = "ses_test"
const WORKSPACE = "D:/proj"

/** Lets the plugin's event handlers finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

/**
 * Minimal OpenCode context. The only thing under test is the permission hook,
 * so every other domain is an in-memory stub.
 */
async function setup(mode = "auto", { decisions = [], options = {}, noModel = false, messages = [], directory = WORKSPACE, agents = [], events = [], decisionBehavior } = {}) {
  const queued = [...events]
  let wake
  const sessions = new Map([
    [
      SESSION,
      {
        metadata: { [MODE_KEY]: mode },
        model: noModel ? null : { id: "reviewer", providerID: "test" },
        permissions: [],
      },
    ],
  ])
  const calls = { decisions: [], requestOptions: [] }
  let hook

  const ctx = {
    options,
    location: { directory },
    storage: { get: async () => undefined, set: async () => {} },
    agent: { list: async () => ({ data: agents }) },
    session: {
      // A session the plugin adopts has no record yet.
      get: async ({ sessionID }) => sessions.get(sessionID) ?? { agent: agents[0]?.id, metadata: {} },
      update: async ({ sessionID, permissions, metadata }) => {
        sessions.set(sessionID, { ...(sessions.get(sessionID) ?? {}), permissions, metadata })
      },
      context: async () => messages,
    },
    rpc: {
      register: async () => ({
        events: { emit: async () => {} },
        dispose() {},
      }),
    },
    permission: {
      hook: async (_domain, handler) => {
        hook = handler
        return { dispose() {} }
      },
    },
    model: {
      default: async () => (noModel ? undefined : { data: { modelID: "reviewer", providerID: "test" } }),
    },
    experimental: {
      generate: {
        decisions: async (request, requestOptions) => {
          calls.decisions.push(request)
          calls.requestOptions.push(requestOptions)
          if (decisionBehavior) return decisionBehavior(request, requestOptions)
          const next = decisions.length > 0 ? decisions.shift() : "allow"
          return {
            answers: [
              {
                name: "verdict",
                type: "choice",
                choice: next === "invalid" ? "???" : next,
              },
            ],
          }
        },
      },
    },
    event: {
      // Events pushed by a test are delivered to the plugin's subscription.
      subscribe: async function* ({ types, signal }) {
        for (;;) {
          const index = queued.findIndex((event) => types.includes(event.type))
          if (index < 0) {
            await new Promise((resolve) => {
              wake = resolve
              signal?.addEventListener("abort", resolve, { once: true })
            })
            if (signal?.aborted) return
            continue
          }
          yield queued.splice(index, 1)[0]
        }
      },
    },
  }

  await plugin.setup(ctx)
  assert.ok(hook, "permission.evaluate hook was not registered")
  return { hook, calls, sessions, push: (event) => void (queued.push(event), wake?.()) }
}

function event(action, resources = ["*"], effect = "allow", metadata = {}) {
  return { sessionID: SESSION, action, resources, agent: "build", metadata, source: undefined, effect }
}

async function outcome(hook, action, resources = ["*"], effect = "allow", metadata = {}) {
  const input = event(action, resources, effect, metadata)
  await hook(input)
  return input
}

/** "reviewer" when the model was called, otherwise the effect the hook settled on. */
async function reviewed(hook, calls, action, resources = ["*"], effect = "allow") {
  const before = calls.decisions.length
  const input = await outcome(hook, action, resources, effect)
  return calls.decisions.length > before ? "reviewer" : input.effect
}

test("read-only tools and workspace edits skip the reviewer", async () => {
  const { hook, calls } = await setup()
  assert.equal(await reviewed(hook, calls, "read", ["src/a.ts"]), "allow")
  assert.equal(await reviewed(hook, calls, "glob", ["src/**"]), "allow")
  assert.equal(await reviewed(hook, calls, "grep", ["TODO"]), "allow")
  assert.equal(await reviewed(hook, calls, "edit", ["src/a.ts"]), "allow")
  assert.equal(calls.decisions.length, 0)
})

test("only read-only commands skip the reviewer", async () => {
  const { hook, calls } = await setup()
  for (const command of [
    "ls -la",
    "git status --short",
    "git log --oneline -n 5",
    "git diff",
    "git blame src/a.ts",
    "git remote -v",
    "git branch --list",
    'find . -name "*.ts"',
    'grep -rn "foo" src',
    "rg pattern src",
    "sort -u",
    "sort Length",
    "Get-ChildItem -Recurse -File",
    'cat "C:\\Program Files\\x\\README.md"',
    "echo done",
    "tail -n 20 log",
    "ls 2>&1",
    "dir",
    // Forms only PowerShell has.
    ...(process.platform === "win32" ? ["cat x 2>$null", "gci -Recurse -File", "sls pattern src", "measure Length"] : []),
  ]) {
    assert.equal(await reviewed(hook, calls, "shell", [command]), "allow", command)
  }
  for (const command of [
    "npm test",
    "cargo build",
    "pytest",
    "git push",
    "git commit -m x",
    "git checkout main",
    "git branch feature",
    "git remote add origin x",
    "git log --output=out.txt",
    "find . -delete",
    "find . -exec rm {} +",
    "rg --pre ./x.sh foo",
    "sort -o out.txt",
    "tail -f log",
    "cat file > out",
    "ls ; rm -rf ~",
    "cat $(whoami)",
    'bash -c "ls"',
    "node -e 1",
    "ls //evil.example/share",
    '""rm -rf ~',
    "cat \\' ; rm -rf ~ ; echo \\'",
    "printenv",
    "Get-ChildItem Env:",
    "cat ~/.ssh/id_rsa",
    "cat ~/.aws/credentials",
    "ls ~/.ssh",
    "cat server.pem",
    "cat credentials",
    "ls 2>err.txt",
  ]) {
    assert.equal(await reviewed(hook, calls, "shell", [command]), "reviewer", command)
  }
})

test("a compound command needs every part to be read-only", async () => {
  const { hook, calls } = await setup()
  assert.equal(await reviewed(hook, calls, "shell", ["git status", "git diff"]), "allow")
  assert.equal(await reviewed(hook, calls, "shell", ["ls", "rm -rf ~"]), "reviewer")
  assert.equal(await reviewed(hook, calls, "shell", ["ls", "echo x > package.json"]), "reviewer")
})

test("protected paths go to the reviewer", async () => {
  const { hook, calls } = await setup()
  for (const file of [
    ".git/config",
    "AGENTS.md",
    "CLAUDE.md",
    "package.json",
    ".opencode/settings.json",
    ".opencode/agents/reviewer.md",
    ".opencode/plugins/x/index.ts",
    ".claude/skills/x/SKILL.md",
    "justfile",
    "opencode.json",
  ]) {
    assert.equal(await reviewed(hook, calls, "edit", [file]), "reviewer", file)
  }
  assert.equal(await reviewed(hook, calls, "edit", ["src/a.ts"]), "allow")
})

test("the global config directory is protected inside the workspace", async () => {
  const previous = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = `${WORKSPACE}/.config`
  try {
    const { hook, calls } = await setup()
    assert.equal(await reviewed(hook, calls, "edit", [".config/opencode/opencode.json"]), "reviewer")
    assert.equal(await reviewed(hook, calls, "edit", [".config/opencode/agents/reviewer.md"]), "reviewer")
    assert.equal(await reviewed(hook, calls, "edit", [".config/opencode/notes.txt"]), "allow")
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
  }
})

test("edit targets are checked by what their symlinks resolve to", async () => {
  const base = path.join(process.env.LOCALAPPDATA ?? os.tmpdir(), "Temp", "opencode", `permission-mode-${process.pid}-${Date.now()}`)
  const root = path.join(base, "proj")
  fs.mkdirSync(path.join(root, "real"), { recursive: true })
  fs.mkdirSync(path.join(root, ".opencode", "agents"), { recursive: true })
  fs.mkdirSync(path.join(base, "outside"), { recursive: true })
  const link = (target, at) => fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir")
  try {
    // A protected directory under an innocent name, and a way out of the workspace.
    link(path.join(root, ".opencode", "agents"), path.join(root, "alias"))
    link(path.join(base, "outside"), path.join(root, "link"))
    const { hook, calls } = await setup("auto", { directory: root })
    assert.equal(await reviewed(hook, calls, "edit", ["alias/reviewer.md"]), "reviewer")
    assert.equal(await reviewed(hook, calls, "edit", ["link/a.ts"]), "ask")
    assert.equal(await reviewed(hook, calls, "edit", ["real/a.ts"]), "allow")
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("env files: reads pass, writes ask", async () => {
  const { hook, calls } = await setup()
  for (const file of [".env", "src/.env.local"]) {
    assert.equal(await reviewed(hook, calls, "read", [file]), "allow")
    assert.equal(await reviewed(hook, calls, "edit", [file]), "ask")
  }
  assert.equal(await reviewed(hook, calls, "edit", [".env.example"]), "allow")
  assert.equal(await reviewed(hook, calls, "shell", ["cat .env"]), "allow")
  assert.equal(await reviewed(hook, calls, "shell", ["cp .env.example .env"]), "ask")
  assert.equal(await reviewed(hook, calls, "shell", ["echo X=1 > .env"]), "ask")
  assert.equal(await reviewed(hook, calls, "shell", ["node --env-file=.env x.js"]), "ask")
  // Prose that merely mentions the name is not a write.
  assert.equal(await reviewed(hook, calls, "shell", ['git commit -m "load .env"']), "reviewer")
  assert.equal(await reviewed(hook, calls, "shell", ["cp .env.example .env.example"]), "reviewer")
})

test("credential files are read under review", async () => {
  const { hook, calls } = await setup()
  for (const file of ["~/.ssh/id_rsa", "~/.aws/credentials", "src/server.pem", "~/.kube/config"]) {
    assert.equal(await reviewed(hook, calls, "read", [file]), "reviewer", file)
  }
  assert.equal(await reviewed(hook, calls, "glob", ["~/.ssh/**"]), "reviewer")
  // `.env` and files outside the workspace stay readable without a prompt.
  assert.equal(await reviewed(hook, calls, "read", [".env"]), "allow")
  assert.equal(await reviewed(hook, calls, "read", ["D:/outside/a.ts"]), "allow")
})

test("outside the workspace: reads pass, writes ask", async () => {
  const { hook, calls } = await setup()
  assert.equal(await reviewed(hook, calls, "external_directory", ["D:/outside/*"]), "allow")
  assert.equal(await reviewed(hook, calls, "read", ["D:/outside/a.ts"]), "allow")
  assert.equal(await reviewed(hook, calls, "edit", ["../outside/a.ts"]), "ask")
  assert.equal(await reviewed(hook, calls, "edit", ["D:/outside/a.ts"]), "ask")
})

test("the question tool asks", async () => {
  const { hook, calls } = await setup()
  assert.equal(await reviewed(hook, calls, "question"), "ask")
})

test("destructive commands are blocked before the reviewer", async () => {
  for (const command of ["git reset --hard HEAD~1", "git checkout -- .", "git clean -fd", "git stash drop", 'bash -c "git reset --hard"', "terraform destroy"]) {
    const { hook, calls } = await setup()
    const input = await outcome(hook, "shell", [command])
    assert.equal(input.effect, "deny", command)
    assert.match(input.message, /stop and ask the user for explicit approval/)
    assert.equal(calls.decisions.length, 0, command)
  }
  const { hook, calls } = await setup()
  // A read-only command that merely mentions the pattern is not destructive.
  assert.equal(await reviewed(hook, calls, "shell", ['echo "git reset --hard"']), "allow")
})

test("destructive commands pass when the user already asked for them", async () => {
  const discard = await setup("auto", { messages: [{ type: "user", text: "discard the last commit" }] })
  assert.equal(await reviewed(discard.hook, discard.calls, "shell", ["git reset --hard HEAD~1"]), "reviewer")
  const stack = await setup("auto", { messages: [{ type: "user", text: "destroy the staging terraform stack" }] })
  assert.equal(await reviewed(stack.hook, stack.calls, "shell", ["terraform destroy"]), "reviewer")
})

test("git commit --amend asks the user", async () => {
  const { hook, calls } = await setup()
  for (const command of ["git commit --amend --no-edit", "git commit --am", "git com''mit --amend"]) {
    assert.equal(await reviewed(hook, calls, "shell", [command]), "ask", command)
  }
})

test("auto sends skills, MCP and code mode to the reviewer", async () => {
  const { hook, calls } = await setup()
  for (const input of [
    ["skill", ["review"]],
    ["magpie_call_tool", ["*"]],
    ["execute", ["*"]],
  ]) {
    assert.equal(await reviewed(hook, calls, input[0], input[1]), "reviewer")
  }
  assert.equal(calls.decisions.length, 3)
})

test("auto uses a second stage that can downgrade a block", async () => {
  const { hook, calls } = await setup("auto", { decisions: ["deny", "allow"] })
  assert.equal((await outcome(hook, "webfetch", ["https://example.com"])).effect, "allow")
  assert.equal(calls.decisions.length, 2)
})

test("the reviewer sees bounded user-only context and redacted tool arguments", async () => {
  const messages = [
    { type: "user", text: "Older request outside the configured context window" },
    { type: "assistant", content: [{ type: "text", text: "Assistant text is not authorization" }] },
    { type: "shell", text: "Tool output is not authorization" },
    { type: "user", text: "More relevant past context, token=turn-secret" },
    { type: "user", text: "Check this public endpoint" },
  ]
  const { hook, calls } = await setup("auto", { messages, options: { reviewContextTurns: 2 } })
  await outcome(
    hook,
    "webfetch",
    ["https://api.example.test/data?token=resource-secret"],
    "allow",
    { accessToken: "metadata-secret", note: "Authorization: Bearer bearer-secret; X-API-Key: header-secret" },
  )
  const input = calls.decisions[0].input[0].text
  assert.match(input, /Earlier user turn 1:\nMore relevant past context, token=\[REDACTED\]/)
  assert.match(input, /Latest user instruction[\s\S]*Check this public endpoint/)
  assert.doesNotMatch(input, /Older request outside the configured context window/)
  assert.doesNotMatch(input, /Assistant text is not authorization|Tool output is not authorization/)
  assert.match(input, /targets/)
  assert.match(input, /\[REDACTED\]/)
  assert.doesNotMatch(input, /resource-secret|metadata-secret|bearer-secret|header-secret|turn-secret/)
})

test("a configured fast model reviews first and the session model reviews a block", async () => {
  const { hook, calls } = await setup("auto", {
    decisions: ["deny", "allow"],
    options: {
      fastModel: { providerID: "fast-provider", id: "fast-reviewer" },
      reviewerHints: "Prefer explicit staging-only operations.",
    },
  })
  assert.equal((await outcome(hook, "webfetch", ["https://staging.example"])).effect, "allow")
  assert.deepEqual(calls.decisions.map((request) => request.model), [
    { providerID: "fast-provider", id: "fast-reviewer" },
    { providerID: "test", id: "reviewer" },
  ])
  assert.match(calls.decisions[0].questions[0].instructions, /Prefer explicit staging-only operations/)
  assert.match(calls.decisions[0].questions[0].instructions, /cannot authorize an action/)
  assert.equal(calls.requestOptions.length, 2)
  assert.ok(calls.requestOptions.every((request) => request.signal instanceof AbortSignal))
})

test("review requests time out and are handed to the user", async () => {
  const { hook, calls } = await setup("auto", {
    options: { reviewTimeoutMs: 100 },
    decisionBehavior: (_request, requestOptions) => new Promise((_resolve, reject) => {
      requestOptions.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
    }),
  })
  const input = await outcome(hook, "webfetch", ["https://slow.example"])
  assert.equal(input.effect, "ask")
  assert.match(input.message, /couldn't classify/)
  assert.equal(calls.decisions.length, 1)
})

test("an unavailable reviewer hands the call to the user at once", async () => {
  const { hook, calls } = await setup("auto", { decisions: ["invalid", "invalid"] })
  const first = await outcome(hook, "webfetch", ["https://a.example"])
  assert.equal(first.effect, "ask")
  assert.match(first.message, /couldn't classify/)
  assert.equal((await outcome(hook, "webfetch", ["https://b.example"])).effect, "ask")
  // Two in a row: the next call is handed over without spending a reviewer request.
  assert.equal((await outcome(hook, "webfetch", ["https://c.example"])).effect, "ask")
  assert.equal(calls.decisions.length, 2)
})

test("native ask rules are never widened by auto", async () => {
  const { hook, calls } = await setup()
  assert.equal(await reviewed(hook, calls, "shell", ["rm -rf ./tmp"], "ask"), "ask")
})

test("the third block in a row goes to the user", async () => {
  const { hook, calls } = await setup("auto", { decisions: ["deny", "deny", "deny", "deny", "deny", "deny"] })
  for (const host of ["a", "b"]) {
    const input = await outcome(hook, "webfetch", [`https://${host}.example`])
    assert.equal(input.effect, "deny", host)
    assert.match(input.message, /retry the same tool call/)
  }
  const third = await outcome(hook, "webfetch", ["https://c.example"])
  assert.equal(third.effect, "ask")
  assert.match(third.message, /consecutive denial limit/)
  assert.equal(calls.decisions.length, 6)
})

test("retrying a blocked action hands exactly that action to the user", async () => {
  const { hook, calls } = await setup("auto", { decisions: ["deny", "deny"] })
  assert.equal((await outcome(hook, "webfetch", ["https://a.example"])).effect, "deny")
  assert.equal(await reviewed(hook, calls, "webfetch", ["https://b.example"]), "reviewer")
  const retry = await outcome(hook, "webfetch", ["https://a.example"])
  assert.equal(retry.effect, "ask")
  assert.match(retry.message, /previously blocked this exact action/)
  assert.equal(calls.decisions.length, 3)
})

test("destructive blocks count towards the same limit", async () => {
  const { hook, calls } = await setup()
  assert.equal((await outcome(hook, "shell", ["git reset --hard"])).effect, "deny")
  assert.equal((await outcome(hook, "shell", ["git stash drop"])).effect, "deny")
  const third = await outcome(hook, "shell", ["git clean -fd"])
  assert.equal(third.effect, "ask")
  assert.equal(calls.decisions.length, 0)
})

test("twenty denials in a session hand every later call to the user", async () => {
  const decisions = Array.from({ length: 20 }, () => ["deny", "deny", "allow"]).flat()
  const { hook, calls } = await setup("auto", { decisions })
  for (let index = 0; index < 20; index++) {
    await outcome(hook, "webfetch", [`https://block-${index}.example`])
    await outcome(hook, "webfetch", [`https://ok-${index}.example`])
  }
  const final = await outcome(hook, "webfetch", ["https://final.example"])
  assert.equal(final.effect, "ask")
  assert.match(final.message, /session denial limit/)
  // The twentieth block is handed over once it is counted, and the call after it needs no request.
  assert.equal(calls.decisions.length, 59)
})

test("approving a handed-over call lets the reviewer run again", async () => {
  const { hook, calls, push } = await setup("auto", { decisions: ["invalid", "invalid", "allow"] })
  await outcome(hook, "webfetch", ["https://a.example"])
  await outcome(hook, "webfetch", ["https://b.example"])
  assert.equal(await reviewed(hook, calls, "webfetch", ["https://c.example"]), "ask")
  push({ type: "permission.replied", data: { sessionID: SESSION, requestID: "per_1", reply: "once" } })
  await settle()
  assert.equal(await reviewed(hook, calls, "webfetch", ["https://d.example"]), "reviewer")
  assert.equal(calls.decisions.length, 3)
})

test("a session keeps its agent's deny and ask rules", async () => {
  const agents = [
    {
      id: "build",
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "read", resource: "*.env", effect: "ask" },
        { action: "webfetch", resource: "*", effect: "deny" },
        { action: "shell", resource: "git push*", effect: "ask" },
        { action: "edit", resource: "build/*", effect: "deny" },
        { action: "edit", resource: "*", effect: "allow" },
      ],
    },
  ]
  const { sessions } = await setup("auto", { agents, events: [{ type: "session.created", data: { sessionID: "ses_child", parentID: SESSION } }] })
  await settle()
  assert.deepEqual(sessions.get("ses_child").permissions, [
    { action: "*", resource: "*", effect: "allow" },
    { action: "webfetch", resource: "*", effect: "deny" },
    { action: "shell", resource: "git push*", effect: "ask" },
  ])
})

test("a custom safeTools list replaces the built-in list", async () => {
  const { hook, calls } = await setup("auto", { options: { safeTools: ["glob"] } })
  assert.equal(await reviewed(hook, calls, "read", ["src/a.ts"]), "reviewer")
  assert.equal(await reviewed(hook, calls, "glob", ["src/**"]), "allow")
})

test("without a reviewer model the call goes to the user without a model call", async () => {
  const { hook, calls } = await setup("auto", { noModel: true })
  const input = await outcome(hook, "webfetch", ["https://x.example"])
  assert.equal(input.effect, "ask")
  assert.equal(calls.decisions.length, 0)
})
