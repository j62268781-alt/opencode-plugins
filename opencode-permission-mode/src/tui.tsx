import { Plugin, usePlugin, type Context } from "@opencode/plugin/tui"
import { createEffect, createSignal, onCleanup } from "solid-js"
import { PermissionModeCapsule, type PermissionMode } from "./rpc.js"

const OPTIONS = [
  { title: "自动审批", value: "auto", description: "自动审核工具调用；高风险操作会询问" },
  { title: "完全访问", value: "full", description: "不再应用插件权限限制" },
] satisfies ReadonlyArray<{ title: string; value: PermissionMode; description: string }>

async function selectMode(
  context: Context,
  sessionID: string,
  update?: (mode: PermissionMode) => void,
) {
  const rpc = () => context.client.rpc(PermissionModeCapsule)

  try {
    const current = await rpc().get({ sessionID })
    update?.(current)
    const mode = await context.ui.dialog.select({
      title: "权限模式",
      current,
      options: OPTIONS,
    })
    if (!mode || mode === current) return

    if (mode === "full") {
      const confirmed = await context.ui.dialog.confirm({
        title: "启用完全访问？",
        message: "文件、终端和网络操作将不再逐项询问；仅应在可信项目或隔离环境中使用。",
        label: { confirm: "启用", cancel: "取消" },
      })
      if (!confirmed) return
    }

    await rpc().set({ sessionID, mode })
    update?.(mode)
    context.ui.toast.show({
      message: `权限模式已切换为${mode === "auto" ? "自动审批" : "完全访问"}`,
      variant: "success",
      sessionID,
    })
  } catch {
    context.ui.toast.show({ message: "权限模式切换失败", variant: "error", sessionID })
  }
}

function ModeButton(props: { sessionID: string }) {
  const context = usePlugin()
  const [mode, setMode] = createSignal<PermissionMode>("auto")
  const rpc = () => context.client.rpc(PermissionModeCapsule)

  createEffect(() => {
    const sessionID = props.sessionID
    let active = true

    void rpc()
      .get({ sessionID })
      .then((value) => {
        if (active) setMode(value)
      })
      .catch(() => {})

    const unsubscribe = rpc().events.on("changed", (event) => {
      if (event.data.sessionID === sessionID) setMode(event.data.mode)
    })

    onCleanup(() => {
      active = false
      unsubscribe()
    })
  })

  return (
    <text
      fg={context.theme.text.base}
      onMouseDown={(event) => {
        if (event.button !== 0) return
        event.preventDefault()
        void selectMode(context, props.sessionID, setMode)
      }}
    >
      权限模式：{mode() === "auto" ? "自动审批" : "完全访问"}  ▾
    </text>
  )
}

export default Plugin.define({
  id: "permission-mode.tui",
  setup(context) {
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "permission-mode.select",
          title: "切换权限模式",
          group: "权限",
          palette: true,
          slash: { name: "permission-mode" },
          suggested: true,
          run: async () => {
            const route = context.ui.router.current()
            if (route.type !== "session") {
              context.ui.toast.show({ message: "请先打开一个会话", variant: "info" })
              return
            }
            await selectMode(context, route.sessionID)
          },
        },
      ],
    }))

    return context.ui.slot({
      append: "session.composer.top",
      render: ({ sessionID }) => <ModeButton sessionID={sessionID} />,
    })
  },
})
