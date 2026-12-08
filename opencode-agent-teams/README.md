# opencode-agent-teams

**dsh-agent-teams 的 OpenCode Desktop 移植版**。队长会话领导一组持久成员会话，共享一张带依赖的任务 DAG，成员通过持久邮箱互发消息，空闲时自动领取可执行的任务。质量门禁失败后自动派出修复任务并重跑验证。桌面端提供侧栏活动面板、会话内团队卡片和输入框上方的进度胶囊。

> 一个 npm 包，两个部件：**server 部件**（引擎：14 个 `agent_teams_*` 工具 + 调度器 + 邮箱 + 落盘）和 **GUI 部件**（`./gui-experimental`，仅 Desktop 加载）。

## 快速开始（OpenCode Desktop ≥ 2.2.0，建议 2.4.x）

1. 把本目录放到固定位置，例如 `%USERPROFILE%\opencode-plugins\opencode-agent-teams\`，然后在该目录执行一次 `npm install`（安装 `@opencode/plugin` 等对等依赖，本地目录插件需要自带 `node_modules`）。
2. 在全局配置 `~/.config/opencode/opencode.json`（Windows 为 `%USERPROFILE%\.config\opencode\opencode.json`）的 **`plugins`** 数组里加入本目录的绝对路径（注意是 `plugins`，V1 的 `plugin` 键会被 2.x 静默忽略）：
   ```jsonc
   { "plugins": ["C:/Users/<you>/opencode-plugins/opencode-agent-teams"] }
   ```
3. 重启 OpenCode Desktop，打开 **Settings → Extensions → Plugins**，确认 `agent-teams` 已开启（需要选中 app 自带 server）。首次加载时插件会把两个随包 agent 安装到 `~/.config/opencode/agent/`：`team-leader`（入口）和 `agent-teams-member`（成员）。
4. 新建会话，在 agent 选择器里选 **team-leader**，把目标交给它；或在任意会话输入 `/agent-teams 给项目做一个登录页`（命令会把该会话切换到 leader）。

队长拿到目标后会直接建队并派工。`agent_teams_create` 默认使用 `approval=automatic`，会创建成员会话并立即派出可开工的任务。会话里会出现团队卡片，侧栏「智能团队」面板可查看进度。想先审计划再跑，可以传 `approval=required`，或把配置 `approval` 设为 `"required"`，再点卡片或面板上的 **批准并执行**。全部完成后由队长汇总并调用 `agent_teams_delete` 归档，历史保留在磁盘。

### 入口与可见性：leader agent

| 角色 | 载体 | 团队工具可见性 |
|---|---|---|
| **leader（队长）** | `team-leader`（primary，随包安装，system prompt 带入口协议） | 全部 10 个队长工具 |
| **成员** | `agent-teams-member`（subagent，随包安装，system prompt 带成员守则）；不在 agent 选择器里出现 | 仅 4 个成员工具 |
| **其它会话** | 任意 agent | **无**——调用会被 `execute.before` 直接拒绝并提示 `/agent-teams`（2.4 的 Code Mode 经 `execute` 暴露工具，仅靠 context 过滤挡不住，所以用执行期硬边界） |

想改回「任何会话都能带队」：`"leaderAgent": "any"`。想用自己的 leader：`"leaderAgent": "<你的 agent id>"`（插件只安装随包的那一个，自定义的由你维护）。

升级后，`/agent-teams` 默认切换到 `team-leader`，原先绑定 `agent-teams-leader` 的会话仍可使用队长工具。显式配置 `"leaderAgent": "agent-teams-leader"` 时，若 OpenCode 仍有该定义，命令继续切换到旧 ID，否则切换到 `team-leader`。插件不会覆盖你修改过的 agent 定义：只有与随包旧版逐字相同（即从未改过）的 `agent-teams-leader.md` 会在启动时被删除，选择器里因此只留下 `team-leader`。

## 配置（插件 options）

```jsonc
{
  "plugins": [{ "package": "<本目录>", "options": { "maxMembers": 6, "memberModel": "opencode/gpt-5.4", "memberMaxDepth": 0 } }]
}
```

| 键 | 默认 | 说明 |
|---|---|---|
| `stateDir` | `.agent-teams` | 团队状态目录（相对工作区；`team.json` + `inbox/*.jsonl`） |
| `memberModel` | 成员 agent 默认 | 成员统一模型 `provider/model` |
| `maxMembers` | 8 | 每队成员上限 |
| `leaderAgent` | `team-leader` | 入口 agent；`"any"` = 任何会话都可带队（零配置模式） |
| `memberAgent` | 自动 | 成员会话绑定的 agent；空 = 自动安装并绑定随包的 `agent-teams-member` |
| `installAgents` | true | 首次运行把随包 `agents/*.md` 安装到宿主 agent 目录（只写文件，不改 `opencode.json`） |
| `memberMaxDepth` | 1 | 成员通过原生 subagent 再委派的深度；`0` = 禁止 |
| `memberPermissions` | read/edit/shell allow | 成员会话创建时的权限规则 `{action, resource, effect}` |
| `approval` | `automatic` | `agent_teams_create` 的默认审批模式：`automatic` = 建队即派工；`required` = 先出草案待用户批准（工具参数 `approval` 可按队覆盖） |
| `qualityGates` | true | 队长未给任务时自动种入门禁链 |
| `maxRepairAttempts` | 3 | 自动修复回环上限，超过置 `escalated` |
| `coldRecoveryMs` | 120000 | 启动后允许自动轮换搁浅 attempt 的窗口 |

## 工具（与 dsh-agent-teams 同名同义）

| 队长专用 | 成员可用 |
|---|---|
| `agent_teams_create` `approve` `edit_plan` `add_member` `remove_member` `create_task` `reassign_task` `amend_task` `resume` `delete` | `claim_task` `update_task` `send_message` `status` |

核心语义原样保留：`pending → claimed → in_progress → completed/failed/cancelled`，`attempt_id` 栅栏（重派/重试后旧 attempt 的结果按 stale 拒绝），`claimed` 不能直接跳 `completed`，审查/需求类只能以 `verdict=pass` 完成，失败门禁自动派生修复任务 + 同类重跑轮次并把下游依赖改指向重跑。

## 开发与验证

```bash
npm install
npm run verify   # tsc --noEmit → 双部件构建 → 引擎冒烟测试（无模型、无宿主）
```

`test/smoke.mjs` 用假宿主 ctx 跑完整链路：建队（`approval=required`）→ 批准 → 派工 → 需求/实现 → 验证失败 → 修复 + 重跑 → 审查 → 队长集成 → 邮箱 → RPC → 归档；末尾再用默认 `approval=automatic` 建第二队，断言同一次调用就进入 `running` 且成员已 spawn。

`test/gui.mjs` 按宿主的加载方式执行 `dist/gui-experimental.cjs`，验证侧栏页签和入口、`ComposerPill` 的会话归属与动画状态、团队卡片审批的工作区、主题样式，以及 bundle 的共享模块依赖。

从侧栏 `+` 菜单、命令面板或队长输入框上方的进度胶囊打开「智能团队」。页签可关闭。胶囊沿用宿主 Todo 的组件样式，有已领取或正在执行的任务时会显示动画。

邮箱投递在会话时间线里显示为一行通知（`AgentTeams · <发件人>`，带任务时追加 `· <taskId>`），不再插入带 JSON 前缀的用户气泡；模型看到的仍是完整正文，正文可在面板「邮箱」里查看。宿主缺少 `session.synthetic` 时自动退回普通 prompt。

在 Desktop 验收时，可先从侧栏 `+` 菜单打开并关闭「智能团队」，再通过命令面板重新打开。建队后检查胶囊是否随任务状态变化，点击胶囊是否打开对应团队，以及团队、任务图和邮箱能否切换。

## 与 DSH 原版的差异（诚实账）

| 项 | 原版 | 本版 |
|---|---|---|
| 成员载体 | continuable subagent | 持久子会话（`session.create` 带 `parentID` + metadata 标记），persona 放首条 prompt |
| 前端 | React 浮层面板 | Solid 侧栏面板、会话卡片（`agent-teams` 代码块）和输入框进度胶囊 |
| 加载面 | 宿主全局 | GUI 仅 Desktop 加载；TUI/web/headless 只有工具 |
| 邮件「已读」 | 步骤准入时标记 | 唤醒 prompt 被宿主接收时标记 |
| 证据快照 | 全量 artifact 快照 + scope gaps | `changedPaths` 的 sha256 摘要 + 漂移提示 |
| 皮肤 | React 自绘样式 | 面板与卡片使用宿主主题变量，胶囊使用宿主组件 |
| profiles / tool policies | 757 行模板库 | 未移植；默认门禁链 + `memberPermissions` |
| 多语言 | 宿主 locale 服务 | 内置 zh/en |
| 冷恢复 | 进程未观测到 settle 即轮换 | 启动后 `coldRecoveryMs` 窗口内轮换 |

## 真宿主验证记录（2.4.5 无头 serve，沙箱实测）

用 `opencode serve`（无 TTY 时 TUI 不可用，但 server 层验证等效）+ 宿主内置免费默认模型（`opencode/big-pickle`）跑通了真实链路，过程抓出并修复了三个假宿主测不出的 bug：

1. **动态 import 未重写**：`dist` 里部分 `import("./x.ts")` 残留（tsc 的 `rewriteRelativeImportExtensions` 漏网）→ 已改静态 import，并加 `scripts/check-dist.mjs` 构建守卫。
2. **输出 schema 严格校验**：`halted` 可选字段缺失会被宿主 RPC 校验拒绝 → 返回值统一补齐布尔。
3. **成员 agent 缺失**：插件无法经 `agent.transform` 注册新 agent（2.4.x 编辑器只能改既有项），会话绑定未注册 agent 会在步进时 `AgentNotFoundError` → 成员会话改用内建 agent（`memberAgent` 配置项，默认 `build`），角色控制仍由 metadata 标记 + context 钩子完成。

已实测通过：插件装载（`loading plugin ... entrypoint=dist/server/index.js`）、14 工具注册、RPC 注册与调用、`session.create`（parentID + metadata 落库）、成员会话真实生成、调度器原子领取与派工（t1 → claimed/assignee 正确、t2 等依赖）、**真实模型步进中调用 `agent_teams_status` / `claim_task` 并按错误信息自纠参数**、attempt 栅栏轮换重派。

**完整端到端（2026-12-07，`opencode/hy4-flash-free`，全真模型）**：队长会话真实调用 `agent_teams_create`（成员 coder/tester + 显式任务）→ `agent_teams_approve` → 成员会话生成（parentID + metadata）→ 调度器派 t1 给 coder → coder 在磁盘真实写出 `fib.py` + `test_fib.py` 并 `update_task completed` → 调度器自动派 t2 给 tester → tester 跑验证并以 `verdict=pass` 完成 → 邮箱 coder → captain.jsonl 落盘 → 队长 `agent_teams_delete` → `archivedAt` 写入、RPC list 归 0。此前「API 子会话结果是否回灌」的疑问按此链路实测成立。

未实测（无桌面）：GUI 面板与卡片渲染（TUI/web/headless 本就看不到 GUI，属设计如此）。

**leader 入口与可见性（2026-12-07，hy4-flash-free）**：随包 `agent-teams-leader`（primary）/ `agent-teams-member`（subagent）由 setup 自动安装到 `~/.config/opencode/agent/` 并经 `agent.reload()` 即时列出；普通 build 会话调用 `agent_teams_status` 被执行期否决（`team tools belong to the agent-teams-leader agent …; run /agent-teams`）；leader 会话可正常调用；`/agent-teams` 命令把会话 `switchAgent` 到 leader 后模型随即开始建队。实测还纠正了一个假设：2.4 的 Code Mode 经 `execute` 暴露工具，context 钩子里删 `event.tools` 挡不住调用——角色边界必须靠 `execute.before`。

### 真机排障备忘

- 全局配置键是 **`plugins`**（不是 V1 的 `plugin`），写错会被静默跳过（日志有 `skipped malformed recognized value`）
- HTTP 直调 RPC 的请求体要包一层：`POST /api/rpc/agent-teams/<method>`，body 为 `{"input": {...}}`（面板的 `ctx.client.rpc` 自动处理）
- 服务刚起时 RPC 短暂 `unavailable`（插件注册竞态，首装可达 ~40s）——面板已有重试兜底，属预期
- 宿主自带免费默认模型（`opencode/*`），不配 provider 也能跑通链路，适合验收

## 真机验收清单

- [ ] Settings → Extensions → Plugins 能看到 `agent-teams`，无加载报错
- [ ] agent 选择器里出现 `team-leader`；选它说话即可带队；普通 build 会话里调用团队工具会被拒绝并提示 `/agent-teams`
- [ ] 从侧栏 `+` 菜单打开「智能团队」页签，无团队时显示空态
- [ ] `/agent-teams <目标>` 后会话里出现团队卡片，面板显示派工进度
- [ ] 建队后（`approval=automatic`）成员会话立刻出现在会话列表，标题为 `<成员名> — <队名>`；用 `approval=required` 时才需要先点「批准并执行」
- [ ] 成员只看到 4 个成员工具（在成员会话里问它有哪些 agent_teams 工具）
- [ ] 验证失败后自动出现修复任务与重跑任务，DAG 视图依赖指向正确
- [ ] 输入框上方出现进度胶囊，任务执行时图标有动画，全部任务完成后胶囊消失，侧栏仍可打开
- [ ] `agent_teams_delete` 后同一会话可再建新队

## 状态目录

```
<工作区>/.agent-teams/<teamId>/
  team.json         # 磁盘真相：成员、任务 DAG、attempt、门禁结论
  inbox/<name>.jsonl  # 每个收件人一个邮箱（captain 亦有）
```

MIT
