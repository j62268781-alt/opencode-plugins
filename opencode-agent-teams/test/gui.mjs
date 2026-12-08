// GUI part contract test: loads the built ./gui-experimental bundle the way the
// Desktop host does and checks the registrations it contributes.
// Run: node test/gui.mjs   (after `npm run build:gui`)
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as gui from "@opencode/plugin/gui";
import * as rpc from "@opencode/plugin/rpc";
import server from "../dist/server/index.js";
import { workspaceOf, writeTeam } from "../dist/server/state.js";
import { CARD_LANGUAGE } from "../dist/shared/protocol.js";

const bundleUrl = new URL("../dist/gui-experimental.cjs", import.meta.url);
const code = await readFile(bundleUrl, "utf8");

// Node resolves solid-js to its server build; the app injects the client builds.
// Load those explicitly so the bundle sees the same API the browser host provides.
const nodeRequire = createRequire(import.meta.url);
const solid = nodeRequire("solid-js/dist/solid.cjs");
async function loadSolidClient(id) {
  const module = { exports: {} };
  const source = await readFile(nodeRequire.resolve(id), "utf8");
  new Function("require", "module", "exports", source)(
    (dependency) => dependency === "solid-js" ? solid : nodeRequire(dependency),
    module,
    module.exports,
  );
  return module.exports;
}
const solidStore = await loadSolidClient("solid-js/store/dist/store.cjs");
const solidWeb = await loadSolidClient("solid-js/web/dist/web.cjs");

// Exercise the panel's Solid updates without a DOM. Capture the picker handler
// and the text passed to the renderer so the test can select a persisted team.
const renderedText = new Set();
const changeHandlers = [];
const placeholder = {
  get firstChild() { return this; },
  get nextSibling() { return this; },
};
const web = new Proxy(solidWeb, {
  get(target, prop, receiver) {
    if (prop === "template") return () => () => Object.assign(Object.create(placeholder), {
      addEventListener(type, handler) {
        if (type === "change") changeHandlers.push(handler);
      },
    });
    if (prop === "insert") return (_node, value) => solid.createRenderEffect(() => {
      let content = value;
      while (typeof content === "function") content = content();
      if (typeof content === "string") renderedText.add(content);
    });
    if (["delegateEvents", "setAttribute", "setStyleProperty"].includes(prop)) return () => {};
    return Reflect.get(target, prop, receiver);
  },
});

// The host wraps the bundle in Function(require, module, exports, code) and maps
// the shared module ids to its own instances; anything else is a build mistake.
const shared = {
  "solid-js": solid,
  "solid-js/store": solidStore,
  "solid-js/web": web,
  "@opencode/plugin/gui": gui,
  "@opencode/plugin/rpc": rpc,
};
const module = { exports: {} };
new Function("require", "module", "exports", code)(
  (id) => {
    if (!(id in shared)) throw new Error(`bundle required a non-shared module: ${id}`);
    return shared[id];
  },
  module,
  module.exports,
);

const plugin = module.exports.default;
assert.equal(typeof plugin?.setup, "function", "bundle default-exports a Plugin.define (setup)");

// Fake host ctx: record every registration and back the RPC surface the panel uses.
const added = [];
const opened = [];
const locations = [];
const approvals = [];
let taskStatuses = ["completed", "claimed", "in_progress"];
const rpcImpl = {
  list: async (_input, options) => {
    locations.push(options.location.directory);
    return {
      teams: [{
        id: "demo",
        name: "Demo",
        captainSessionId: "ses_1",
        done: taskStatuses.filter((status) => status === "completed").length,
        tasks: taskStatuses.length,
        active: taskStatuses.some((status) => status === "claimed" || status === "in_progress"),
      }],
    };
  },
  state: async () => ({ team: undefined }),
  mail: async () => ({ messages: [] }),
  approve: async (input, options) => {
    approvals.push([input.teamId, options.location.directory]);
    return { ok: true };
  },
};
const session = {
  key: "srv\nses_1", id: "ses_1", directory: "/workspace",
  server: { client: { rpc: () => rpcImpl } },
};
const [current, setCurrent] = solid.createSignal(session);
const ctx = {
  id: "opencode-agent-teams",
  icons: { team: "agent-teams:team", activity: "agent-teams:activity" },
  locale: { locale: () => "zh-CN" },
  add(kind, value) {
    added.push([kind, value]);
  },
  client: {
    rpc() {
      throw new Error("team RPCs must use the session server");
    },
    event: {
      async *subscribe() {
        /* no live events in the contract test */
      },
    },
  },
  layout: {
    open(key, target) {
      opened.push([key, target]);
    },
  },
  appearance: { mode: () => "light" },
  sessions: {
    current,
  },
};

const dispose = solid.createRoot((disposeOwner) => {
  const cleanup = plugin.setup(ctx);
  solid.onCleanup(cleanup);
  return disposeOwner;
});
const find = (kind) => added.find(([k]) => k === kind)?.[1];

// side panel: closed until the user opens it — there is no pinned tab.
const panel = find(gui.Panel);
assert.ok(panel, "Panel registered");
assert.equal(panel.id, "agent-teams");
assert.equal(panel.region, "side");
assert.equal(panel.width, 420);
assert.equal(typeof panel.render, "function");
assert.equal(panel.list({ open: [] }).length, 0, "nothing shown in the strip while closed");
const tabs = panel.list({ open: ["main"] });
assert.equal(tabs.length, 1, "listed once opened");
const tab = tabs[0];
assert.equal(tab.id, "main");
assert.notEqual(tab.pinned, true, "tab must not be pinned");
assert.equal(tab.closable, "compact");
assert.equal(tab.fallback, true);
assert.equal(tab.title, "智能团队");
assert.equal(typeof tab.label, "function");

// entries that open it: the + menu and the palette command
const menu = find(gui.MenuItem);
assert.ok(menu, "session.panel MenuItem registered");
assert.equal(menu.menu, "session.panel");
assert.equal(menu.id, "open");
assert.equal(menu.icon, ctx.icons.team);
assert.equal(menu.title, tab.title);
menu.run();
assert.deepEqual(opened.at(-1), ["opencode-agent-teams:main", session]);

const command = find(gui.Command);
assert.ok(command, "Command registered");
assert.equal(command.id, "open");
command.run();
assert.deepEqual(opened.at(-1), ["opencode-agent-teams:main", session]);

// Native composer capsule follows the captain's session and opens its team.
const pill = find(gui.ComposerPill);
assert.equal(pill.id, "progress");
assert.equal(find(gui.Slot), undefined, "progress does not add a title-bar button");
await new Promise(setImmediate);
assert.deepEqual(locations, [session.directory]);
const running = pill.show({ session });
assert.equal(running.label, "智能团队 · 1/3");
assert.equal(running.icon, ctx.icons.activity);
assert.match(plugin.icons.activity, /<animate\b/);
running.run();
assert.deepEqual(opened.at(-1), ["opencode-agent-teams:main", session]);
assert.equal(pill.show({ session: { ...session, key: "other\nses_1" } }), undefined);
async function refreshProgress(statuses) {
  taskStatuses = statuses;
  setCurrent({ ...session });
  await new Promise(setImmediate);
  return pill.show({ session });
}
assert.equal((await refreshProgress(["completed", "pending"])).icon, ctx.icons.team);
assert.equal((await refreshProgress(["completed", "claimed"])).icon, ctx.icons.activity);
assert.equal((await refreshProgress(["completed", "in_progress"])).icon, ctx.icons.activity);
assert.equal((await refreshProgress(["completed", "failed", "cancelled"])).icon, ctx.icons.team);
assert.equal((await refreshProgress([])).label, "智能团队 · 0/0");
assert.equal(await refreshProgress(["completed", "completed"]), undefined);

// Both sidebar entry points still open the panel when the capsule disappears.
opened.length = 0;
menu.run();
command.run();
assert.deepEqual(opened, [
  ["opencode-agent-teams:main", current()],
  ["opencode-agent-teams:main", current()],
]);

// Start a fresh server part over an existing workspace, as on Desktop restart.
async function waitForText(text) {
  const deadline = Date.now() + 2_000;
  while (!renderedText.has(text) && Date.now() < deadline) await delay(10);
  assert.ok(renderedText.has(text), `panel displays ${text} (rendered ${[...renderedText].join(", ")})`);
}
const historyDirectory = await mkdtemp(join(tmpdir(), "agent-teams-gui-"));
let stopHistoryServer;
let stopHistoryPanel;
try {
  const workspace = workspaceOf(historyDirectory);
  const previousTeam = {
    id: "previous", name: "Prior archived team", captainSessionId: session.id,
    createdAt: 1, archivedAt: 2, halted: true, phase: "running", members: [], taskSeq: 1,
    tasks: [{ id: "t1", subject: "Persisted task", status: "completed", dependencies: [], output: "Recorded task result\nSecond line" }],
  };
  await writeTeam(workspace, previousTeam);
  await writeTeam(workspace, {
    ...previousTeam, id: "recent", name: "Recent completed team", captainSessionId: "ses_2",
    archivedAt: undefined, halted: false, tasks: [{ ...previousTeam.tasks[0], subject: "Recent task", output: undefined }],
  });
  let historyRpc;
  const hook = async () => {};
  stopHistoryServer = await server.setup({
    location: { directory: historyDirectory },
    options: { installAgents: false },
    agent: { get: hook },
    session: { hook },
    tool: { hook, transform: hook },
    permission: { hook },
    command: { transform: hook },
    event: { async *subscribe() {} },
    rpc: { async register(_definition, handlers) { historyRpc = handlers; return {}; } },
  });
  assert.deepEqual((await historyRpc.list({})).teams.map(({ id }) => id), ["recent"], "composer queries exclude archived teams");
  const historySession = { ...session, directory: historyDirectory, server: { client: { rpc: () => historyRpc } } };
  setCurrent(historySession);
  await new Promise(setImmediate);
  assert.equal(pill.show({ session: historySession }), undefined, "the archived team does not restore a composer pill");
  stopHistoryPanel = solid.createRoot((disposePanel) => {
    panel.render({ session: historySession });
    return disposePanel;
  });
  await waitForText("Recent completed team");
  await waitForText("Prior archived team");
  await waitForText("Recent task");
  renderedText.clear();
  assert.ok(changeHandlers.length > 0, "team picker handles selection changes");
  changeHandlers.at(-1)({ currentTarget: { value: previousTeam.id } });
  await waitForText("Recorded task result\nSecond line");
  assert.ok(renderedText.has("Persisted task"));
  // Task status pills are localized (the fake host locale is zh-CN), so the
  // contract is the zh label, not the raw "completed" token.
  assert.ok(renderedText.has("已完成"));
} finally {
  stopHistoryPanel?.();
  stopHistoryServer?.();
  setCurrent(session);
  await rm(historyDirectory, { force: true, recursive: true });
}

// transcript team card + its approve action
const block = find(gui.CodeBlock);
assert.ok(block, "CodeBlock registered");
assert.deepEqual([...block.languages], [CARD_LANGUAGE]);
assert.equal(typeof block.render, "function");

const action = find(gui.CodeBlockAction);
assert.ok(action, "CodeBlockAction registered");
assert.equal(action.id, "approve");
assert.equal(action.icon, "check");
assert.deepEqual([...action.languages], [CARD_LANGUAGE]);
assert.equal(typeof action.run, "function");
assert.equal(typeof action.title, "string");
await action.run({ code: '{"teamId":"draft","name":"Draft"}', session: { ...session, directory: "/draft-workspace" } });
assert.deepEqual(approvals, [["draft", "/draft-workspace"]]);

// theme stylesheet
const style = find(gui.Style);
assert.ok(style, "Style registered");
assert.match(String(style), /\.at-root/);
assert.match(String(style), /\.at-panel-card/);

dispose();
console.log("GUI OK — registrations:", added.length, "| open():", opened.length, "| tab listed when open:", tab.id);
