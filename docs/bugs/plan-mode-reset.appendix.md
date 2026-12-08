# 附录：本仓库插件侧取证结论（独立议题，与本 bug 无因果关系）

> 本文档不是 `plan-mode-reset` 的成因。取证（t2）已判定：本仓库两个插件**都不写"会话 agent"**，也没有能让 GUI 重建 composer 的写入点落在本 bug 的复现路径上（`@opencode/client` 的 `SessionUpdateInput` 只接受 `sessionID/title?/metadata?/permissions?/archived?`，改 agent 必须走 `session.switchAgent` 并伴随 `session.agent.selected`）。
>
> 但取证过程中查出**四组独立问题**（安全 / 丢更新 / 写放大 / 隐式重载）。以下均为"问题 + 证据 + 建议修法"，**本次未修改任何代码**，是否落地由 captain 决定。

---

## P1（安全相关）agent 查不到时 `rulesFor` 返回 allow-all，会覆盖 agent 自身的 deny/ask

> **状态：已修（t5 初修 + t10 补齐 full 语义）**。`auto` 下 `rulesFor` 在 agent 未知时返回 `[]`，`writeRules` 于是不写 `permissions`（保持会话既有规则）；`full` 是用户显式选择、没有要保护的 agent `deny`，**t10 起即使 agent 不可解析也写 `RULES.full`（allow-all）**，与 `presets.ts` 的 full 分支一致。回归用例：`test/hook.test.mjs`「an agent the host cannot list keeps the session's rules instead of allow-all」「a failed agent list leaves the session's rules alone」「full access is written even when the host cannot resolve the agent」。

**位置**：`opencode-permission-mode/src/core/presets.ts:43-49`

```ts
export function rulesFor(mode: PermissionMode, agent?: { permissions?: readonly Rule[] }): Rule[] {
  if (mode === "full" || !agent?.permissions) return RULES[mode]
  const kept = live(agent.permissions).filter(...)
  return [...RULES[mode], ...kept.map(...)]
}
```

**问题**：`auto` 模式的 `RULES.auto` 是 `[{ action: "*", resource: "*", effect: "allow" }]`（`presets.ts:18`），而会话规则排在 agent 规则之后、**后者覆盖前者**（见 `presets.ts:38-42` 注释）。`rulesFor` 只有在 `agent?.permissions` 存在时才会把 agent 的 `deny`/`ask` 重新追加回去。于是当：

- `agent.list()` 失败（`index.ts:130` 已是 `.catch(() => undefined)`），或
- 会话的 `session.agent` 在 `ctx.agent.list()` 里找不到（agent 被改名/删除/插件首次加载时 host 还没列出打包 agent），

`rulesFor(mode, undefined)` 会直接返回 allow-all，**把该 agent 原本的 `deny`（例如 plan agent 的写文件 deny）与 `ask` 全部抹掉**。这是"权限放大"，方向与插件的安全目标相反。

**触发条件不苛刻**：`agent-teams` 首次加载会安装 `agents/agent-teams-member.md` 并 `ctx.agent.reload()`（见 P4），host 的 agent 列表在 reload 完成前是旧的；`index.ts:498-501` 的 `agent.updated` 分支又会对所有已知会话重写规则，正好落在这个窗口里。另外 `index.ts:232-239` 的 RPC `get` 在会话没有记录时会主动 `apply()`，同样会写一次。

**建议修法（最小）**：

```ts
export function rulesFor(mode: PermissionMode, agent?: { permissions?: readonly Rule[] }): Rule[] {
  // Never fall back to allow-all when the session's agent is unknown: an unread agent's deny/ask rules
  // would be silently erased (plan's write deny, custom ask rules). Returning the mode presets raises
  // permissions, so the caller must skip the write instead of widening it. See writeRules in index.ts.
  if (!agent) return []
  ...
}
```

配套：`index.ts:128-138` 的 `writeRules` 在拿不到 agent 时**不要 update**（保持会话既有规则），仅在能证明 agent 时才写；`agent.list()` 失败应视为"未知"而不是"没有规则"。

**验收**：正常路径（`agent` 存在）输出必须与修复前**逐字节一致**（现有 `test/hook.test.mjs:1100-1117` 已断言 agent 规则被保留，可直接作为回归门）。

---

## P2 `session.metadata` 整对象读改写，丢更新竞态（可能吞掉 agent-teams 的 member marker）

> **状态：已部分修复（t5）**。`writeRules` 改为"先读 agent 列表、再取会话快照"（快照不再跨 await），且模式切换的规则与审批列表合并为**一次** `session.update`。回归用例：「a rule rewrite keeps a metadata key another writer stored while the agent list loaded」「switching modes writes the session once」。剩余风险：`metadata` 是整字段替换，读与写之间仍有微秒级窗口（无 CAS/版本号可用），彻底消除需要 `session.update` 支持部分字段合并。

**位置**：`opencode-permission-mode/src/index.ts:128-138`（`writeRules`）与 `:167-178`（`persistApproved`）

```ts
// writeRules
const session = await ctx.session.get({ sessionID })
await ctx.session.update({ sessionID, permissions, metadata: { ...(session.metadata ?? {}), [META_KEY]: mode } })

// persistApproved
const session = await ctx.session.get({ sessionID }).catch(() => undefined)
await ctx.session.update({ sessionID, metadata: { ...(session.metadata ?? {}), [APPROVED_KEY]: commands } })
```

**问题**：两处都是"先读整个 `metadata`、再整对象写回"。两次读之间若有别的写者更新了同一个 `metadata`（`@opencode/client` 的 `session.update` 对 `metadata` 是**整字段替换**，不是 deep merge），后写者会覆盖前写者：

- `agent-teams` 把成员身份写在 `metadata["agent-teams"] = { teamId, member }`（`opencode-agent-teams/src/server/members.ts:64`，读取见 `:36-39`）；
- 同期若 `permission-mode` 的 `writeRules` / `persistApproved` 用读到旧快照的 `metadata` 覆盖，member marker 会**消失**，后果是 `isMemberSession` 返回 undefined → 该成员会话失去"只有 4 个成员工具"的过滤、`memberMaxDepth` 委派限制与成员权限 hook 全部失效（`opencode-agent-teams/src/server/index.ts:127-151`）。
- 反向也一样：`agent-teams` 写 marker 时可能覆盖掉 `capsule.permissionMode` / `capsule.permissionMode.approved`。

**概率**：两者都在同一会话的事件密集期（`session.created`、`session.agent.selected`、`permission.replied`）读写同一字段，属于真实可达的竞态，不只是理论问题。

**建议修法**：

1. `writeRules` 与 `persistApproved` 合并成**一次** `ctx.session.update`（当前 `apply()` 里 `writeRules` 之后紧跟 `persistApproved`，两次读改写可压成一次）。
2. 每次写都基于**同一次刚读到的**快照，读与写之间不做任何 `await`（现在 `writeRules` 里 `await ctx.agent.list()` 就在读与写之间，快照会过期）：

```ts
const writeRules = async (sessionID: string, mode: PermissionMode) => {
  const session = await ctx.session.get({ sessionID })
  const agents = await ctx.agent.list().catch(() => undefined)   // 注意：读快照要放在这里之后重新 get
  const fresh = await ctx.session.get({ sessionID }).catch(() => session)
  const metadata = { ...(fresh?.metadata ?? {}), [META_KEY]: mode, ...this.approvedOf(sessionID) }
  await ctx.session.update({ sessionID, permissions, metadata })
}
```

3. 补一个回归用例（沿用 `test/hook.test.mjs:54-62` 的 patch 语义 fake ctx）：在 `session.get` 与 `session.update` 之间插入一次"外部写"（模拟 `agent-teams` 写 marker），断言写回后 marker 仍在。当前 fake ctx 的 `update` 已按 patch 语义实现，扩一个并发写钩子即可。

---

## P3 `agent.updated` 写放大 / RPC `get` 有副作用

**位置**：`opencode-permission-mode/src/index.ts:498-501`、`:232-239`

```ts
} else if (event.type === "agent.updated") {
  // Agent rules come from config, which reloads live.
  for (const [sessionID, mode] of [...modes]) await writeRules(sessionID, mode).catch(() => {})
}
```

```ts
get: async ({ sessionID }) => {
  const known = await storedMode(sessionID)
  if (known) return known
  const mode = await defaultMode()
  await apply(sessionID, mode).catch(() => {})   // 读接口里有写
  return mode
}
```

**问题**：

- 任何一次 `agent.updated`（配置热重载、`agent.reload()`，见 P4）都会对 `modes` 里**所有**会话串行 `writeRules`，每次都是一个 `session.update` → 一次 `session.updated` 广播。会话多时是明显的写风暴，且每次都触发 P2 的丢更新窗口。
- RPC `get` 是 GUI 每次挂载 `HeaderMenu` 都会调的接口（`opencode-permission-mode/src/gui/menu.tsx:17-35` 的 `createKeyed` → `client().get(...)`）。它作为"读"却会 `apply()` 写盘 + 广播 `changed`，属于隐式写；路由切换时就会触发。

**建议修法**：

- `agent.updated`：只对"agent 相关的规则确实变了"的会话重写（缓存上一份 `permissions` 的指纹做 diff），或统一去抖（例如 100ms 合并成一次批量）；至少不要 `await` 串行。
- RPC `get`：改为纯读（返回 `defaultMode()` 但不落盘），把"采纳默认模式"留给 `session.created` 事件（`:505-511` 已经有对应逻辑）。

> 与 `plan-mode-reset` 的关系：这两点会让 `session.updated` 更频繁，但**不构成本 bug 的成因**——草稿态没有 server sessionID，插件的写路径根本触达不到它（见主文档第 1 节）。

---

## P4 `agent-teams` 首次加载安装 agent 文件会触发 `agent.reload()`（隐式全局副作用）

**位置**：`opencode-agent-teams/src/server/members.ts:236-251`（`ensureShippedAgent`）、`:215-233`（`effectiveMemberAgent`）；调用点 `src/server/index.ts:60`（`resolveMemberAgent`）、`:64`（`resolveLeaderAgent`）、`:65`（`retireLegacyLeader`）

```ts
export async function ensureShippedAgent(rt: Rt, id: string): Promise<void> {
  ...
  await writeFile(file, shipped, { flag: "wx" })
  ...
  await rt.ctx.agent.reload()
}
```

**问题**：

- 插件 `setup()` 阶段（服务端启动、每次 reload）就可能改写用户目录 `~/.config/opencode/agent/*.md` 并调用**全局** `ctx.agent.reload()`。`defaultMode` 下 `installAgents` 默认为 `true`（`src/server/config.ts:54`），即默认开启。
- `agent.reload()` 会让 host 重新枚举 agent 并广播 `agent.updated` —— 于是 `permission-mode` 的 P3 写放大被连锁触发；反过来在 host 列表刷新完成之前，`permission-mode` 又可能读到"agent 不存在"而命中 P1 的 allow-all 兜底。
- 对用户而言这是"插件在启动时改我的配置文件并重载 agent 列表"，属于需要被告知的副作用（虽然用的是 `wx` 不覆盖已存在文件，且是本插件的既定设计）。

**建议**：

- 把 `agent.reload()` 从 `setup()` 的**必经路径**挪到"确实新建了文件"之后（现在已经是 EEXIST 容忍，但没有"本进程只 reload 一次"的门闩）；
- 或在 `installAgents` 的文档/日志里明确写出"首次加载会写入 `<config>/agent/*.md` 并重载 agent 列表"；
- 至少避免在 `retireLegacyLeader` / `resolveLeaderAgent` / `resolveMemberAgent` 三处各触发一次 reload（同一进程内合并）。

---

## 结论汇总

| 编号 | 类型 | 是否本 bug 成因 | 建议 |
|---|---|---|---|
| P1 | 安全（权限放大） | 否 | 建议修：`rulesFor` 不再 allow-all 兜底 + `writeRules` 跳过未知 agent |
| P2 | 数据（丢更新竞态） | 否 | 建议修：合并为一次 update、基于最新快照、补并发回归用例 |
| P3 | 性能/隐式写 | 否 | 可记录，后续去抖 + `get` 改纯读 |
| P4 | 隐式全局副作用 | 否 | 可记录，reload 加门闩 + 文档说明 |

修复优先级建议：**P1 > P2 > P4 > P3**（P1 是安全方向错误，P2 会造成跨插件功能静默失效）。

---

## 残余风险最终清单（t5/t6/t10/t11 定稿）

> 以下是经过 t5 / t6 / t10 / t11 修复与独立验证后，插件侧**仍然存在**的问题，按时间线收敛为最终状态。三项均由 t6 验证时列出，t11 逐项确认。

| # | 议题 | 最终状态 | 残留说明 / 建议 |
|---|---|---|---|
| R1 | `full` 模式 + agent 不可解析 | **已修（t10）** | t6 时代码会连 `permissions` 一起跳过，导致 `full` 不生效（比用户所选更严）。t10 起 `writeRules` 对 `mode==="full"` 直接写 `rulesFor(mode, agent)=RULES.full`（allow-all），与 `presets.ts` 的 full 分支一致、无死代码。t11 独立 harness 实测：full + 榜上无名 / full + list 抛错 → 均写出 `[{action:"*",resource:"*",effect:"allow"}]`。 |
| R2 | `session.metadata` 跨进程非原子写 | **部分修复（t5）** | 已消除"本地 `agent.list()` await 期间取到过期快照再写回"的窗口（现为 `agent.list()`→`get`→`update`，get 与 update 间无 await），并把模式切换合并为单次 update。但 `metadata` 仍是**整字段替换、无 CAS/版本号**，客户端 `get` 与 `update` 之间的 HTTP 往返/跨进程写仍有微秒级窗口。彻底消除需 `session.update` 支持按 key 合并（部分字段 patch）。 |
| R3 | `persistApproved`（`rememberApproved` 路径）读改写 | **未修** | 与 R2 同型的 `get`→`update` 整对象写，未纳入本次合并（t5 只合并了模式切换的 `apply` 路径）。触发于"always/retry 记住审批"时，与 agent-teams 写 marker 同会话并发仍可能互相覆盖。建议后续把审批写入也改为"基于最新快照的单次 update"或等服务端 CAS。 |

**结论**：与权限放大直接相关、影响安全方向的问题（P1 / R1）已闭合；跨插件丢更新（P2 / R2）已把本地窗口收敛到"仅剩服务端非原子 API 固有的窗口"，R3 为同类遗留，均属**非阻断**的后续加固项，不影响本次 `plan-mode-reset` 结论与 permission-mode 正常路径语义。
