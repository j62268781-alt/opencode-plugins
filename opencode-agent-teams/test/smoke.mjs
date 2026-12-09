// Engine smoke test against the built server part with a fake host ctx (no model, no opencode).
// Run: node test/smoke.mjs   (after `npm run build:server`)
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const ws = await mkdtemp(join(tmpdir(), "agent-teams-smoke-"));
const sessions = new Map();
const prompts = [];
const synthetics = [];
const events = [];
const tools = new Map();
const commands = new Map();
const agentSwitches = [];
const sessionHooks = new Map();
const toolHooks = new Map();
let seq = 0;
let rpcHandlers;
let switchError;
let rejectAgentOnce = false;

const registration = { dispose: async () => {} };
const ctx = {
  location: { directory: ws },
  // Never touch the real user config dir from the smoke test.
  options: { installAgents: false },
  agent: { async get() { throw new Error("no such agent"); }, async reload() {} },
  session: {
    async switchAgent(input) {
      if (switchError) throw switchError;
      agentSwitches.push(input);
      sessions.get(input.sessionID).agent = input.agent;
    },
    async create(input) {
      if (rejectAgentOnce && input.agent) { rejectAgentOnce = false; throw new Error("unsupported agent binding"); }
      const id = `s${++seq}`; sessions.set(id, { id, ...input }); return { id };
    },
    async get({ sessionID }) { return sessions.get(sessionID); },
    async prompt(input) { prompts.push(input); return { messageID: `m${prompts.length}` }; },
    async synthetic(input) { synthetics.push(input); return { data: { id: input.id ?? `y${synthetics.length}` } }; },
    async interrupt() { return {}; },
    async hook(name, hook) { sessionHooks.set(name, hook); return registration; },
  },
  event: { subscribe() { return { [Symbol.asyncIterator]() { return { next: () => new Promise(() => {}) }; } }; } },
  tool: { async transform(cb) { cb({ add(tool) { tools.set(tool.name, tool); } }); return registration; }, async hook(name, hook) { toolHooks.set(name, hook); return registration; } },
  permission: { async hook() { return registration; } },
  rpc: { async register(_def, handlers) { rpcHandlers = handlers; return { events: { async emit(name, data) { events.push([name, data]); } } }; } },
  command: { async transform(cb) { cb({ add(command) { commands.set(command.name, command); } }); return registration; } },
};

const plugin = (await import("../dist/server/index.js")).default;
const cleanup = await plugin.setup(ctx);
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

async function call(name, sessionID, input = {}) {
  const tool = tools.get(name);
  assert.ok(tool, `tool ${name} registered`);
  const result = await tool.execute(input, { sessionID, agent: "build", messageID: "m0" });
  return JSON.parse(result.content);
}
const team = async () => JSON.parse(await readFile(join(ws, ".agent-teams", "demo", "team.json"), "utf8"));
const memberSession = (name) => [...sessions.values()].find((s) => s.metadata?.["agent-teams"]?.member === name)?.id;
// Assignments now arrive as synthetic notices; older hosts get them as plain prompts.
const assignmentsTo = (sessionID) =>
  [...synthetics, ...prompts].filter((p) => p.sessionID === sessionID && p.text?.startsWith("AgentTeams task assignment"));
const rpcCtx = () => ({ signal: new AbortController().signal, error: {} });

sessions.set("cap", { id: "cap", agent: "build" });
const entry = commands.get("agent-teams");
assert.ok(entry);
switchError = new Error("leader unavailable");
await assert.rejects(entry.execute({ sessionID: "cap", prompt: { text: "Build a login page" } }), /leader unavailable/);
assert.equal(prompts.length, 0, "do not deliver the team goal when the agent switch fails");
switchError = undefined;
await entry.execute({ sessionID: "cap", prompt: { text: "Build a login page" } });
assert.equal(sessions.get("cap").agent, "team-leader");
assert.match(prompts[0].text, /Build a login page/);

// 1. captain drafts a team (gate chain seeded) --------------------------------
const created = await call("agent_teams_create", "cap", { name: "demo", description: "Build a login page", members: [{ name: "frontend" }, { name: "backend" }, { name: "reviewer" }], approval: "required" });
assert.equal(created.phase, "staged");
assert.deepEqual(created.tasks.map((t) => t.kind), ["requirements", "implementation", "verification", "review", "integration"]);
assert.equal(created.tasks[4].assignee, "captain");

// one team per captain
await assert.rejects(call("agent_teams_create", "cap", { name: "other", description: "x", members: [{ name: "a" }] }), /already leads/);

// only participants may use member tools
await assert.rejects(call("agent_teams_claim_task", "stranger", { teamId: "demo", taskId: "t1" }), /does not participate/);

// 2. approve spawns members and dispatches the first ready task -----------------
rejectAgentOnce = true;
const approved = await call("agent_teams_approve", "cap", {});
assert.equal(approved.ok, true);
assert.equal(approved.spawned.length, 3);
assert.ok(approved.spawned.every((m) => m.sessionID));
assert.equal(sessions.get(approved.spawned[0].sessionID).parentID, "cap", "agent fallback retains captain parent link");
await tick();
let state = await team();
assert.equal(state.phase, "running");
assert.equal(state.tasks[0].status, "claimed", "t1 dispatched by the scheduler");
assert.equal(state.tasks[0].assignee, "frontend");
const frontend = memberSession("frontend");
assert.equal(assignmentsTo(frontend).length, 1);
assert.match(assignmentsTo(frontend)[0].text, /```agent-teams-task/);
assert.match(assignmentsTo(frontend)[0].text, /"taskId": "t1"/);
assert.match(assignmentsTo(frontend)[0].text, /"attemptId": "/);
// The assignment is a timeline label, not a user bubble holding the machine-readable fence.
const assignment = synthetics.find((p) => p.sessionID === frontend && p.text?.startsWith("AgentTeams task assignment"));
assert.ok(assignment, "assignment woken with a timeline notice");
assert.equal(assignment.description, `AgentTeams · assign t1 · ${state.tasks[0].subject.replace(/\s+/g, " ").trim()}`);
assert.equal(assignment.delivery, "steer");
assert.match(assignment.id, /^msg_at_demo_t1_a\d+$/);
assert.equal(assignment.metadata.source, "agent-teams");
assert.equal(assignment.metadata.teamId, "demo");
assert.equal(assignment.metadata.taskId, "t1");
assert.equal(assignment.metadata.attemptId, state.tasks[0].attemptId);
assert.ok(!prompts.some((p) => p.sessionID === frontend && p.text?.includes("```agent-teams-task")), "no user bubble carries the assignment fence");
assert.equal((await rpcHandlers.list({}, rpcCtx())).teams[0].active, true);

// stale attempt fencing
await assert.rejects(call("agent_teams_update_task", frontend, { teamId: "demo", taskId: "t1", attemptId: "bogus", status: "in_progress" }), /stale attempt/);

// 3. drive the chain: requirements → implementation → verification (fails) -------
const attempt = state.tasks[0].attemptId;
await call("agent_teams_update_task", frontend, { teamId: "demo", taskId: "t1", attemptId: attempt, status: "in_progress" });
await assert.rejects(call("agent_teams_update_task", frontend, { teamId: "demo", taskId: "t1", attemptId: attempt, status: "completed", output: "done" }), /verdict=pass/);
await call("agent_teams_update_task", frontend, { teamId: "demo", taskId: "t1", attemptId: attempt, status: "completed", output: "spec", verdict: "pass" });
await tick();
state = await team();
assert.equal(state.tasks[1].status, "claimed", "implementation dispatched after requirements completed");
const impl = state.tasks[1];
const implSession = memberSession(impl.assignee);
await call("agent_teams_update_task", implSession, { teamId: "demo", taskId: "t2", attemptId: impl.attemptId, status: "in_progress" });
await call("agent_teams_update_task", implSession, { teamId: "demo", taskId: "t2", attemptId: impl.attemptId, status: "completed", output: "implemented", changedPaths: ["src/a.ts"] });
await tick();
state = await team();
assert.equal(state.tasks[2].status, "claimed", "verification dispatched");
const ver = state.tasks[2];
await call("agent_teams_update_task", memberSession(ver.assignee), { teamId: "demo", taskId: "t3", attemptId: ver.attemptId, status: "in_progress" });
await call("agent_teams_update_task", memberSession(ver.assignee), { teamId: "demo", taskId: "t3", attemptId: ver.attemptId, status: "failed", output: "tests fail", findings: [{ id: "T-1", severity: "high", problem: "login test fails", requiredFix: "fix the selector" }] });
await tick();
state = await team();
assert.equal(state.tasks[2].status, "failed");
const repair = state.tasks.find((t) => t.kind === "repair");
const rerun = state.tasks.find((t) => t.kind === "verification" && t.round === 2);
assert.ok(repair, "repair task spawned");
assert.ok(rerun, "verification re-run spawned");
assert.ok(!repair.dependencies.includes("t3"), "repair never depends on the failed gate");
assert.deepEqual(rerun.dependencies, [repair.id]);
assert.ok(state.tasks[3].dependencies.includes(rerun.id), "review re-pointed to the re-run");
assert.ok(!state.tasks[3].dependencies.includes("t3"));

// 4. repair → re-run passes → review passes → captain integrates -----------------
assert.equal(repair.status, "claimed", "repair dispatched immediately");
await call("agent_teams_update_task", memberSession(repair.assignee), { teamId: "demo", taskId: repair.id, attemptId: repair.attemptId, status: "in_progress" });
await call("agent_teams_update_task", memberSession(repair.assignee), { teamId: "demo", taskId: repair.id, attemptId: repair.attemptId, status: "completed", output: "fixed" });
await tick();
state = await team();
const rerun2 = state.tasks.find((t) => t.id === rerun.id);
assert.equal(rerun2.status, "claimed", "re-run dispatched after repair");
await call("agent_teams_update_task", memberSession(rerun2.assignee), { teamId: "demo", taskId: rerun2.id, attemptId: rerun2.attemptId, status: "in_progress" });
await call("agent_teams_update_task", memberSession(rerun2.assignee), { teamId: "demo", taskId: rerun2.id, attemptId: rerun2.attemptId, status: "completed", output: "green", verdict: "pass" });
await tick();
state = await team();
const review = state.tasks.find((t) => t.kind === "review");
assert.equal(review.status, "claimed", "review dispatched");
await call("agent_teams_update_task", memberSession(review.assignee), { teamId: "demo", taskId: review.id, attemptId: review.attemptId, status: "in_progress" });
await call("agent_teams_update_task", memberSession(review.assignee), { teamId: "demo", taskId: review.id, attemptId: review.attemptId, status: "completed", output: "approved", verdict: "pass" });
await tick();
state = await team();
const integration = state.tasks.find((t) => t.kind === "integration");
assert.equal(integration.status, "pending");
assert.equal(integration.assignee, "captain");
await call("agent_teams_claim_task", "cap", { teamId: "demo", taskId: integration.id });
state = await team();
const integrationAttempt = state.tasks.find((t) => t.id === integration.id).attemptId;
await call("agent_teams_update_task", "cap", { teamId: "demo", taskId: integration.id, attemptId: integrationAttempt, status: "in_progress" });
await call("agent_teams_update_task", "cap", { teamId: "demo", taskId: integration.id, attemptId: integrationAttempt, status: "completed", output: "shipped" });
await tick();

// 5. mailbox: member → captain report lands and is read ----------------------------
const sent = await call("agent_teams_send_message", frontend, { teamId: "demo", to: "captain", content: "frontend reporting in" });
const inbox = await readFile(join(ws, ".agent-teams", "demo", "inbox", "captain.jsonl"), "utf8");
assert.match(inbox, /frontend reporting in/);
const captainNotice = synthetics.find((p) => p.sessionID === "cap");
assert.ok(captainNotice, "captain woken with a timeline notice, not a user bubble");
assert.equal(captainNotice.description, "AgentTeams · frontend");
assert.equal(captainNotice.delivery, "steer");
assert.equal(captainNotice.id, `msg_at_demo_${sent.messageId}`);
assert.match(captainNotice.text, /AgentTeams inbox delivery/);
assert.match(captainNotice.text, /frontend reporting in/);
assert.equal(captainNotice.metadata.teamId, "demo");
assert.equal(captainNotice.metadata.from, "frontend");
assert.equal(captainNotice.metadata.to, "captain");
assert.ok(!prompts.some((p) => p.sessionID === "cap" && p.text?.includes("frontend reporting in")), "no user bubble for mail");

// captain → member mail uses the same notice shape with the task id when present
await call("agent_teams_send_message", "cap", { teamId: "demo", to: "backend", content: "check the API", taskId: "t2" });
const backendNotice = synthetics.find((p) => p.sessionID === memberSession("backend") && p.text?.includes("check the API"));
assert.ok(backendNotice, "member woken with a timeline notice");
assert.equal(backendNotice.description, "AgentTeams · captain · t2");
assert.equal(backendNotice.metadata.from, "captain");

// older hosts without synthetic still get the mail, as a plain prompt
const syntheticFn = ctx.session.synthetic;
delete ctx.session.synthetic;
await call("agent_teams_send_message", frontend, { teamId: "demo", to: "captain", content: "fallback path" });
ctx.session.synthetic = syntheticFn;
assert.ok(prompts.some((p) => p.sessionID === "cap" && p.text?.includes("fallback path")), "falls back to prompt when synthetic is missing");

// the revoke notice keeps the same one-line shape
const { revocationNotice } = await import("../dist/server/members.js");
const revoked = revocationNotice({ teamId: "demo", taskId: "t2" });
assert.equal(revoked.description, "AgentTeams · attempt revoked · t2");
assert.deepEqual(revoked.metadata, { source: "agent-teams", teamId: "demo", taskId: "t2" });

// 6. RPC surface used by the panel ------------------------------------------------
// completed = requirements, implementation, repair, verification re-run, review, integration (t3 stays failed)
const list = await rpcHandlers.list({}, rpcCtx());
assert.equal(list.teams.length, 1);
assert.equal(list.teams[0].done, 6);
assert.equal(list.teams[0].active, false);
const st = await rpcHandlers.state({ teamId: "demo" }, rpcCtx());
assert.equal(st.team.tasks.filter((t) => t.status === "completed").length, 6);
assert.equal(st.team.tasks.filter((t) => t.status === "failed").length, 1);
assert.ok(events.some(([name, data]) => name === "changed" && data.kind === "settled"), "settled event emitted");

// 7. delete archives and frees the captain -----------------------------------------
const del = await call("agent_teams_delete", "cap", {});
assert.equal(del.archived, true);
assert.equal((await rpcHandlers.list({}, rpcCtx())).teams.length, 0);
assert.equal(sessions.get("cap").agent, "team-leader");
assert.deepEqual(agentSwitches, [{ sessionID: "cap", agent: "team-leader" }]);
const again = await call("agent_teams_create", "cap", { name: "demo2", description: "next", members: [{ name: "a" }] });
assert.equal(again.phase, "running", "approval=automatic (the default) starts the team in the same call");
assert.ok(again.members.every((m) => m.sessionID), "members spawned without a manual approve");
assert.match(again.message, /created and running/);
// the panel still sees a running team and the approve RPC is a no-op on it
assert.equal((await rpcHandlers.list({}, rpcCtx())).teams[0].phase, "running");
assert.equal((await rpcHandlers.approve({ teamId: "demo2" }, rpcCtx())).ok, true);
await tick();

await cleanup();

// Entry compatibility is enforced by both the context hooks and the execution veto.
const oldLeader = "agent-teams-leader";
const newLeader = "team-leader";
const { resolveConfig } = await import("../dist/server/config.js");
const { resolveLeaderAgent, retireLegacyLeader } = await import("../dist/server/members.js");
assert.equal(resolveConfig().leaderAgent, newLeader);
sessions.set("entry", { id: "entry", agent: "build" });

async function checkEntry({ configured, registered = [], expectedSwitch, allowed }) {
  const dispose = await plugin.setup({
    ...ctx,
    options: { installAgents: false, memberAgent: "build", leaderAgent: configured, stateDir: ".entry-test" },
    agent: { async get({ agentID }) {
      if (!registered.includes(agentID)) throw new Error("no such agent");
      return { id: agentID };
    } },
  });
  try {
    for (const agent of [oldLeader, newLeader, "custom", "build"]) {
      const event = { sessionID: "entry", agent, tool: "agent_teams_status" };
      for (const name of ["context", "compaction", "generate"]) {
        const shaped = { ...event, system: [], tools: { agent_teams_status: {} } };
        await sessionHooks.get(name)(shaped);
        assert.equal("agent_teams_status" in shaped.tools, allowed.includes(agent));
      }
      const execute = toolHooks.get("execute.before");
      if (allowed.includes(agent)) await execute(event);
      else await assert.rejects(execute(event), /team tools belong to/);
    }
    const switchCount = agentSwitches.length;
    await commands.get("agent-teams").execute({ sessionID: "entry", prompt: { text: "" } });
    assert.deepEqual(agentSwitches.slice(switchCount), expectedSwitch ? [{ sessionID: "entry", agent: expectedSwitch }] : []);
  } finally {
    await dispose();
  }
}

await checkEntry({ registered: [oldLeader], expectedSwitch: newLeader, allowed: [newLeader, oldLeader] });
await checkEntry({ configured: oldLeader, registered: [oldLeader, newLeader], expectedSwitch: oldLeader, allowed: [oldLeader] });
await checkEntry({ configured: oldLeader, registered: [newLeader], expectedSwitch: newLeader, allowed: [newLeader, oldLeader] });
await checkEntry({ configured: "custom", expectedSwitch: "custom", allowed: ["custom"] });
await checkEntry({ configured: "any", allowed: [newLeader, oldLeader, "custom", "build"] });

// Installation preserves both registered agent definitions and existing Markdown.
const configDir = join(ws, "config");
const firstConfigDir = process.env.OPENCODE_CONFIG_DIR;
const oldFile = join(configDir, "agent", `${oldLeader}.md`);
const newFile = join(configDir, "agent", `${newLeader}.md`);
let reloads = 0;
const registeredLeaders = new Set();
const leaderRuntime = (options) => ({
  options: resolveConfig(options),
  ctx: { agent: {
    async get({ agentID }) {
      if (!registeredLeaders.has(agentID)) throw new Error("no such agent");
      return { id: agentID };
    },
    async reload() { reloads++; },
  } },
  log() {},
});
try {
  process.env.OPENCODE_CONFIG_DIR = configDir;
  await mkdir(join(configDir, "agent"), { recursive: true });
  await writeFile(oldFile, "user's legacy agent");
  registeredLeaders.add(newLeader);
  assert.equal(await resolveLeaderAgent(leaderRuntime()), newLeader);
  assert.equal(reloads, 0);
  await assert.rejects(readFile(newFile), { code: "ENOENT" });

  registeredLeaders.clear();
  assert.equal(await resolveLeaderAgent(leaderRuntime({ installAgents: false })), newLeader);
  assert.equal(reloads, 0);
  await assert.rejects(readFile(newFile), { code: "ENOENT" });
  assert.equal(await resolveLeaderAgent(leaderRuntime()), newLeader);
  assert.deepEqual(await readFile(newFile), await readFile(new URL("../agents/team-leader.md", import.meta.url)));
  assert.equal(reloads, 1);

  await writeFile(newFile, "user's current agent");
  assert.equal(await resolveLeaderAgent(leaderRuntime()), newLeader);
  assert.equal(await readFile(newFile, "utf8"), "user's current agent");
  assert.equal(await readFile(oldFile, "utf8"), "user's legacy agent");
  assert.equal(reloads, 2);

  // The legacy leader file is retired only while it is still the shipped copy.
  await retireLegacyLeader(leaderRuntime());
  assert.equal(await readFile(oldFile, "utf8"), "user's legacy agent", "a locally edited legacy agent is kept");
  assert.equal(reloads, 2);

  await writeFile(oldFile, await readFile(new URL("../agents/legacy/agent-teams-leader.md", import.meta.url)));
  await retireLegacyLeader(leaderRuntime({ installAgents: false }));
  assert.equal(await readFile(oldFile, "utf8").then((v) => v.length > 0), true, "installAgents=false leaves the file alone");
  await retireLegacyLeader(leaderRuntime());
  await assert.rejects(readFile(oldFile), { code: "ENOENT" }, "the untouched legacy agent file is removed");
  assert.equal(reloads, 3);
} finally {
  if (firstConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
  else process.env.OPENCODE_CONFIG_DIR = firstConfigDir;
}

await rm(ws, { recursive: true, force: true });
console.log("SMOKE OK — tools registered:", tools.size, "| prompts:", prompts.length, "| rpc events:", events.length);
