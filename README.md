# OpenCode Plugins

这个仓库按插件分目录维护 OpenCode 插件。每个子目录都是独立插件包；本索引只列出当前维护的插件。

## 插件目录

| 插件 | 用途 | 状态 |
|---|---|---|
| [`opencode-permission-mode`](./opencode-permission-mode/) | 在 OpenCode Desktop 标题栏和 CLI TUI 命令面板切换“自动审批”和“完全访问”；自动审批包含确定性快路径、风险审核和会话级拒绝保护。 | 维护中；确定性快路径已覆盖 routine 检查脚本、`flutter`/`dart` 分析、`sqlite3 -readonly` 与可选的内联脚本只读判定。真实 Desktop 权限弹窗、TUI 交互与模型调用仍需集成验证。 |

## 安装

克隆仓库后，在 OpenCode 全局 `opencode.json` 的 `plugins` 中填写插件目录：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-plugins/opencode-permission-mode"
    }
  ]
}
```

将路径替换为本机克隆目录。插件的全局选项、行为说明和已知限制见该插件自己的 README。

CLI TUI 可通过 `/permission-mode` 或命令面板的“权限 → 切换权限模式”操作。连接远端 OpenCode server 时，插件需在远端 server 的 `opencode.json` 中启用；CLI 会从连接的 server 获取插件列表。

## 开发与验证

每个插件在自己的目录中安装依赖并运行其脚本。例如：

```sh
cd opencode-permission-mode
npm install
npm test
npm run typecheck
```

Desktop 2.6.0+ loads the Psychoscript GUI directly from `gui/plugin.toml`; there is no GUI bundle to build or commit.
