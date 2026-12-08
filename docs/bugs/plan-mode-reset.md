# Bug：新会话草稿里选中的 agent（plan）在打开设置面板后回退为 build

- 状态：已定位根因（**桌面端渲染层**，非本仓库插件）
- 上游 issue：https://github.com/anomalyco/opencode/issues/69109
- 影响版本：OpenCode Desktop 2.4.6（`C:\Users\彭洪彬\AppData\Local\Programs\ai.opencode.desktop`）
- 结论一句话：**草稿（尚未发送、尚未创建 server session）的 agent 选择只存在于 `LocalProvider` 的一个内存 signal 里；`/settings` 与 `/new-session` 是同级路由，进入设置会卸载整个 `/new-session` 子树（含 `LocalProvider`），内存 signal 随之销毁，返回草稿页时按"默认 agent"重建 → 显示 `build`。**
- 附录（插件侧健壮性/安全议题，与本 bug 无因果关系）：见 `plan-mode-reset.appendix.md`

---

## 1. 现象与最小复现

**最小复现（必须满足"草稿未发送"）**

1. 打开桌面端，新建一个会话（`/new-session`，处于 draft 态，**还没有任何消息**）。
2. 在输入框里打一点文字（**不要发送**）。
3. 点右上角的 agent 选择器，选 `plan`。
4. 打开设置（进入 `/settings`）。
5. 返回刚才的草稿页。

**结果**：输入框里的文字还在、模型还是刚才选的，只有 agent 从 `plan` 变回 `build`。

**为什么不发消息就不行（这是复现的必要前提）**

- 草稿态没有 server session：`composer-adapter.ts:109` 在提交时才 `Session.ID.create()`，`composer-adapter.ts:205-216` 也只在提交时才 `session.create({ agent: selection.agent, ... })`。
- 所以此时"选了 plan"这个事实**没有任何服务端落点**，只是渲染进程内存里的一个值。

**发过消息就不复现**

- 有 session 之后，agent 有两条持久化路径：
  - 选择即写 workspace 级持久化：`providers/models/selection.tsx:169-174`（`persist.serverWorkspace(scope, directory, "model-selection")`），条目形如 `session[<sessionID>].agent`（schema 见 `selection.tsx:67-76`）。
  - 提交时落库：`composer/submit.ts:922-924` 的 `session.api.switchAgent({ sessionID, agent })`。
- 重新挂载后从这两处读回，因此"发过消息"的会话不会回退。

---

## 2. 根因机制（状态流）

```
选中 agent（草稿态）
  └─ LocalProvider.agent.set(name)                     selection.tsx:436-451
       └─ edit({ type: "agent", ... })                 selection.tsx:418-428
            ├─ 有 session → workspace().dispatch(...)   ← 写持久化（session 键）
            └─ 无 session → setDraft(...)               ← 只写内存 signal（selection.tsx:365）
                                                        ← 草稿态唯一落点，无持久化

进入设置
  └─ settings/surface.tsx:111-124  navigate("/settings")
       └─ routes.tsx:66  /settings  与  routes.tsx:85  /new-session  是同级 Route
            └─ /new-session 子树卸载 ⇒ LocalProvider 卸载
                 └─ createSignal<Selection>() 销毁，draft = undefined

返回草稿页
  └─ /new-session 重新挂载 ⇒ LocalProvider 重建 ⇒ draft = undefined
       └─ agent.current() = pickAgent(scope()?.agent ?? durable()?.agent ?? (agentsVisible() ? list()[0]?.name : "build"))
                                                        selection.tsx:433-435
             scope() = draft() = undefined，durable() = undefined（没有 session）
             ⇒ 回落到 "build"
```

关键点：`scope()` 在无 session 时**只**返回内存 `draft()`（`selection.tsx:387-391`），而 `durable()` 在无 session 时必然 `undefined`（`selection.tsx:412-416`，`data.session.get(session)` 拿不到东西）。所以草稿的 agent 既没有读源、也没有写源。

---

## 3. 证据（file:line）

> 以下路径均为渲染层源码路径（`packages/app/src/...`）。证据取自安装包 `resources/app.asar` → `out/renderer/assets/*.js.map` 的 `sourcesContent`，与上游 `dev` 分支文件**逐字节一致**（见第 7 节）。

| # | 位置 | 作用 |
|---|---|---|
| 1 | `providers/models/selection.tsx:365` | `const [draft, setDraft] = createSignal<Selection>()` —— 草稿选择只存在这个内存 signal |
| 2 | `providers/models/selection.tsx:418-428` | `edit()`：有 session 走 `workspace().dispatch({type:"edited"})`（持久化），无 session 只 `setDraft(...)` |
| 3 | `providers/models/selection.tsx:433-435` | `agent.current()` 的回落链：`scope()?.agent ?? durable()?.agent ?? … ?? "build"` |
| 4 | `providers/models/selection.tsx:387-391` | `scope()`：无 session 时 `return draft()` |
| 5 | `providers/models/selection.tsx:412-416` | `durable()`：无 session 时 `undefined` |
| 6 | `providers/models/selection.tsx:169-174` | 会话级 agent 的持久化目标：`Persist.serverWorkspace(..., "model-selection")`，schema 含 `agent`（`:67-76`），只在有 sessionID 时写入 |
| 7 | `shell/routes/routes.tsx:66` vs `:85` | `/settings` 与 `/new-session` 同级路由：切换即卸载草稿子树 |
| 8 | `settings/surface.tsx:111-124` | 打开设置 = `navigate(settingsViewUrl(view), ...)` |
| 9 | `new-session/route.tsx:93` | 草稿子树：`SessionUIProvider` → `DraftProviders`（`LocalProvider` 在 `SessionUIProvider` 内，见下条） |
| 10 | `shell/routes/session-ui-provider.tsx:260` | `<LocalProvider>` 的挂载点：**在 `/new-session` 子树内**，随路由卸载 |
| 11 | `new-session/composer-adapter.ts:109` | 提交时才 `Session.ID.create()`：草稿期没有 sessionID |
| 12 | `new-session/composer-adapter.ts:205-216` | 提交时才 `session.create({ agent: selection.agent, ... })` |
| 13 | `composer/submit.ts:922-924` | 有 session 时提交前 `switchAgent({ sessionID, agent })` 落库 |
| 14 | `composer/persistence.tsx:53` + `composer/state.ts:70-78` | 草稿 composer 状态的持久化目标是 `Persist.draft(draftID, "prompt")`：**按 draftID 持久化，所以文字/模型能活过路由切换** |
| 15 | `shell/tabs/schema.ts:17-25` | `DraftTab` = `{ type, draftID, server, directory, worktree?, branch?, mcp? }` —— **没有 agent 字段** |

### 3.1 为什么"文字和模型在、只有 agent 丢"

- 文字、模型属于**草稿 composer 状态**：`ComposerStore` 由 `createComposerState` 持久化到 `Persist.draft(draftID, "prompt")`（`composer/state.ts:70-78`、`composer/state.ts:232-253`；挂载点 `composer/persistence.tsx:53`）。草稿页卸载/重建后从这里 hydrate，所以文字与模型都回来。
- agent 不属于 composer 状态，也不在 `DraftTab`（`shell/tabs/schema.ts:17-25`）里，只属于 `LocalProvider` 的内存 signal（`selection.tsx:365`）。
- 于是同一个"来回切设置"的动作，只丢掉唯一没有持久化落点的那一项。

---

## 4. 建议补丁

**目标**：让草稿的 agent 和它的文字/模型一样有持久化落点，并且"选择即写、挂载即读"，不依赖 `LocalProvider` 的存活周期。

### 方案 A（推荐，改动最小，无需调整 Provider 顺序）

复用 **已存在**的会话选择持久化：`Persist.serverWorkspace(..., "model-selection")` 的 `session` 记录本身是"字符串键 → Selection"（`selection.tsx:67-76`、`:169-174`、`:283-307`），已有 `agent` 字段。给草稿一个稳定键 `draft:<draftID>` 即可，机器（`selection-machine.ts` 的 `edited` → `persist.write`）会照常落盘与 hydrate。

`packages/app/src/providers/models/selection.tsx`

```diff
@@
 export const { use: useLocal, provider: LocalProvider } = createSimpleContext({
   name: "Local",
   init: () => {
     const params = useParams()
+    const [search] = useSearchParams<{ draftId?: string }>()
     const sdk = useWorkspaceLocation()
@@
-    const id = createMemo(() => params.id || undefined)
+    const id = createMemo(() => params.id || undefined)
+    // A draft has no session, but the selection store is keyed by string: give the draft a stable key so its
+    // agent is persisted and hydrated like a session's, instead of living only in this provider's lifetime.
+    // This is what keeps a draft's `plan` choice across a route that unmounts /new-session (e.g. /settings).
+    const key = createMemo(() => id() ?? (search.draftId ? `draft:${search.draftId}` : undefined))
@@
     const scope = createMemo<Selection | undefined>(() => {
-      const session = id()
+      const session = key()
 
       return session ? selectSession(workspace().state(), session) : draft()
     })
@@
     const edit = (change: SelectionEdit) => {
-      const session = id()
+      const session = key()
 
       if (session) {
         workspace().dispatch({ type: "edited", sessionID: session, edit: change })
 
         return
       }
 
       setDraft((current) => editSelection(current, change))
     }
```

注意（必须保持不变）：

- `durable()`（`:412-416`）继续用 `id()` —— 草稿没有 server session，`data.session.get(...)` 必须继续拿不到东西。
- `createEffect(() => { const session = id(); if (session) onCleanup(workspace().view(session)) })`（`:358-362`）继续用 `id()` —— 只对真实会话计引用。
- 新增 import：`useSearchParams` 来自 `@solidjs/router`（该文件已 import `useParams`，同源加一个即可）。

**已知副作用（可接受，建议后续跟进）**：关闭草稿 tab 后 `session["draft:<id>"]` 这条记录会留在 `model-selection` 里（约百字节级）。跟进做法：在 `shell/tabs/tabs.tsx` 的关 tab 路径（`closeTab` → `removeDraftPersisted(draftID)` 附近，`tabs.tsx:207-215`）里顺带通知选择存储删除该键，或在 `selection-machine` 里加一个 `session.deleted` 的对称清理。

### 方案 B（= 需求里的 B2 形态：把 agent 并入"已持久化的草稿状态"）

草稿真正被持久化的容器有两个：草稿 composer store（`Persist.draft(draftID,"prompt")`）与草稿 tab（`DraftTab`，随 tabs store 持久化）。**推荐挂在 `DraftTab` 上**，因为：

- `useTabs()` 在 `LocalProvider` 之上（`session-ui-provider.tsx:44` 已用），读写不需要调整 Provider 顺序；
- 草稿 composer store 的 Provider（`ComposerPersistenceProvider`，`new-session/route.tsx:107-113`）在 `LocalProvider` **之下**，`LocalProvider` 读不到；若在 `LocalProvider` 里再 `persisted(Persist.draft(...))` 一次，会对同一个 key 产生**两个实例互相覆盖**，是错误做法。

`packages/app/src/shell/tabs/schema.ts:17-25`

```diff
 export const Draft = Persistence.struct({
   type: Schema.Literal("draft"),
   draftID: Schema.String,
   server: ServerKey,
   directory: Schema.String,
+  // A draft has no session record to hold its agent, so the tab carries it: this is what survives
+  // /new-session unmounting (settings round trip) before the first prompt creates a session.
+  agent: Persistence.optional(Schema.String),
   worktree: Persistence.optional(Schema.String),
   branch: Persistence.optional(Schema.String),
   mcp: Persistence.optional(Persistence.struct({ target: Schema.String, states: Persistence.record(Schema.Boolean) })),
 })
```

`packages/app/src/shell/tabs/tabs.tsx`（返回值里新增，紧邻 `state<T>()`，`:985-990`）

```diff
       state<T>(tab: Tab, name: string, init: () => T) {
         return memory.ensure(tabKey(tab), name, init)
       },
+      /** Remembers the agent a draft picked before its first prompt creates a session. */
+      setDraftAgent(draftID: string, agent: string | undefined) {
+        setStore(
+          produce((tabs) => {
+            const tab = tabs.find((item) => item.type === "draft" && item.draftID === draftID)
+
+            if (tab) tab.agent = agent
+          }),
+        )
+      },
```

`packages/app/src/providers/models/selection.tsx`

```diff
+    const tabs = useTabs()
+    // A draft's agent lives on its tab: this provider is unmounted whenever /new-session is, so an
+    // in-memory signal alone loses the choice on a settings round trip.
+    const draftTab = createMemo(() => {
+      const draftID = search.draftId
+
+      return draftID ? tabs.store.find((tab) => tab.type === "draft" && tab.draftID === draftID) : undefined
+    })
-    const [draft, setDraft] = createSignal<Selection>()
+    const [draft, setDraft] = createSignal<Selection>(draftTab()?.agent ? { agent: draftTab()?.agent } : undefined)
+
+    createEffect(() => {
+      const agent = draftTab()?.agent
+
+      if (agent) setDraft((current) => (current?.agent === agent ? current : editSelection(current, { type: "agent", agent })))
+    })
@@
     const edit = (change: SelectionEdit) => {
@@
       setDraft((current) => editSelection(current, change))
+      if (search.draftId && change.type === "agent") tabs.setDraftAgent(search.draftId, change.agent)
     }
```

方案 B 比方案 A 多一个文件、多一个 tabs API，但它的生命周期与草稿 tab 完全一致（关 tab 即随 tab 一起消失），不需要额外清理；方案 A 复用现成 schema、代码更少。两者都能解决本 bug，**二选一即可**。

### 4.1 补丁评审备注（独立复核）

- **方案 A 的键空间安全**：`model-selection` 的 session 记录是 `Schema.Record(Schema.String, ...)`（`selection.tsx:67-85`），`selection-machine` 的 `hydrate`（`:294-343`）与 `selectSession`（`:232-236`）都按任意字符串键索引；草稿键走 `edited` → `override` 相位，`settle`（`:334-337`）直接产 `persist.write`，不需要服务端 echo（ack 只用于 `commit.tracked`/`awaiting-ack`），因此 `draft:<id>` 不会被"等 ack"卡住。真实会话 id 为 `ses_*`，`draft:` 前缀不冲突；store 按 directory 分区。
- **方案 A 的副作用需收敛**：把 `edit()` 里的 `session` 换成 `key()` 后，草稿的 **model 编辑**也会写进 `model-selection`，与 composer 的 `prompt.model` 形成第二来源。建议只对 `change.type === "agent"` 走该键，或明确接受双来源。
- **方案 A 的残留记录**：关闭草稿 tab 后 `session["draft:<id>"]` 会留在 `model-selection`（百字节级），需要在关 tab 路径（`shell/tabs/tabs.tsx` 的 `closeTab`，`:207-215`）或 `selection-machine` 里补对称清理，否则无界增长。
- **方案 A 的可见闪烁**：hydrate 完成前会短暂显示 `build` 再跳到 `plan`（`savedReady` 之前），属可接受的视觉闪烁；若要消除，需要在首帧前完成 hydrate。
- **方案 B 的落点被独立确认**：`SessionUIProvider` 包住 `DraftProviders`（`new-session/route.tsx:93` vs `:94`），`ComposerPersistenceProvider`（`:110`）在 `LocalProvider`（`session-ui-provider.tsx:260`）之下，所以 `LocalProvider` 读不到 composer 状态；落在 `DraftTab`（tabs 层）是正确选择。

### 为什么不推荐"把 LocalProvider 提到路由之上"

1. `LocalProvider` 依赖 `useParams().id` 与 `useWorkspaceLocation()` 语义（`selection.tsx:312-322`、`:348-362`），提到 `/settings`、`/` 等没有 session 的路由之上后，`id()` 与 workspace 引用计数的含义都要重写。
2. 它把"草稿选择"做成了 provider 级单例（`selection.tsx:365` 的注释就写着"two drafts on one workspace choose independently"）。上提之后多个草稿/多窗口会共享同一份 `draft` signal，直接引入新的串状态 bug。
3. 这是给一个字段的持久化做架构改造，回归面远大于收益（同样的效果用方案 A 十几行即可达成）。

---

## 5. 用户侧临时规避

- 想用 `plan`：**先发一条消息**（哪怕只发一个字符）把 agent 落库，再打开设置面板——此时 agent 已在 session 上（`submit.ts:922-924`），往返设置不会丢。
- 或者：**发送前不要打开设置面板/不要切走 `/new-session`**；确需进设置，先记住返回后重选一次 agent。
- 已经写了很长的草稿不想发送：先把草稿文字复制出来，重选 agent 后再粘贴（文字/模型本身不会丢）。

---

## 6. 影响面

- 只影响"**尚未发送过任何消息的草稿**"的 **agent 选择**。
- 不丢：草稿文字、模型选择、context 附件（都在 composer 持久化里，`composer/state.ts:70-78`）。
- 不丢：已发送过消息的会话的 agent（workspace 持久化 + `switchAgent`）。
- 触发阈值：任何会让 `/new-session` 子树卸载的导航（进入设置、切到首页/其他会话 tab 等）。
- 安全含义：用户以为自己在 `plan`（只读/需批准）下写 prompt，实际回落成 `build`（默认 agent，可写）。对"先规划再动手"的用法这是一次**语义降级**，值得上游修复。

---

## 7. 上游状态（是否已修）

**未修（截至 2026-12-08）**，证据如下：

- 仓库：`github.com/anomalyco/opencode`（`sst/opencode` 已重定向到此），桌面端源码在 `packages/app/src/...`。
- 取 `dev` 分支以下文件与**本机安装包 2.4.6 渲染层 `sourcesContent`** 逐字节比较，全部 `IDENTICAL`：

  | 文件 | 结论 |
  |---|---|
  | `packages/app/src/providers/models/selection.tsx` (741 行) | IDENTICAL |
  | `packages/app/src/shell/tabs/schema.ts` (87 行) | IDENTICAL |
  | `packages/app/src/composer/persistence.tsx` (164 行) | IDENTICAL |
  | `packages/app/src/composer/submit.ts` (1090 行) | IDENTICAL |
  | `packages/app/src/new-session/composer-adapter.ts` (321 行) | IDENTICAL |
  | `packages/app/src/new-session/route.tsx` (116 行) | IDENTICAL |
  | `packages/app/src/shell/routes/session-ui-provider.tsx` (295 行) | IDENTICAL |
  | `packages/app/src/shell/routes/routes.tsx` (151 行) | IDENTICAL |
  | `packages/app/src/settings/surface.tsx` (321 行) | IDENTICAL |

- 即：`dev` 分支的 `DraftTab` 仍无 `agent` 字段、`selection.tsx:365` 仍是裸 `createSignal<Selection>()`，本 bug 在上游仍然存在。
- 建议：按本文档向上游提 issue / PR（补丁用第 4 节方案 A 或 B），标题可用 "Draft agent selection resets to build after a settings round trip"。

---

## 8. 验证清单（打补丁后手动点一遍）

1. 新建草稿 → 输入文字（不发送）→ 选 `plan` → 进设置 → 返回：**仍是 `plan`**，文字仍在。
2. 同上，改选 `build` → 进设置 → 返回：仍是 `build`。
3. 同一 workspace 开**两个草稿 tab**，分别选不同 agent，各自往返设置：互不影响（`selection.tsx:364` 的"两个草稿相互独立"语义不能被破坏）。
4. 草稿选 `plan` → 发送首条消息 → 确认会话 agent 是 `plan`（`composer-adapter.ts:205-216` 走 `selection.agent`），进设置再返回：仍是 `plan`。
5. 已有多消息的老会话，切 agent → 进设置 → 返回：行为与修复前一致（不回归）。
6. 关掉草稿 tab 再开新草稿：不应继承上一个草稿的 agent（方案 A 需确认 `draft:<id>` 键不串；方案 B 随 tab 消失天然满足）。
