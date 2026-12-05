# OpenCode Plugins

这个仓库按插件分目录维护 OpenCode 插件。每个子目录都是独立插件包；本索引只列出当前维护的插件。

## 插件目录

| 插件 | 用途 | 状态 |
|---|---|---|
| [`opencode-permission-mode`](./opencode-permission-mode/) | 在 OpenCode Desktop 会话标题栏切换“自动审批”和“完全访问”；自动审批包含确定性快路径、风险审核和会话级拒绝保护。 | 维护中；28 项模拟 hook 测试通过。真实 Desktop 权限弹窗与模型调用仍需集成验证。 |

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

## 开发与验证

每个插件在自己的目录中安装依赖并运行其脚本。例如：

```sh
cd opencode-permission-mode
npm install
npm test
npm run typecheck
npm run build
```

`dist/` 中的 GUI bundle 是插件运行所需产物，应与源代码一起提交；依赖目录和测试编译输出不提交。
