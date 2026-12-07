import { Show } from "solid-js"
import { Plugin, Slot, Style } from "@opencode/plugin/gui"
import { HeaderMenu } from "./gui/menu.js"
import css from "./gui/style.css?inline"

export default Plugin.define({
  i18n: {
    en: {
      "perm.mode.auto": "Auto approve",
      "perm.mode.full": "Full access",
      "perm.confirm": "Enable",
      "perm.cancel": "Cancel",
      "perm.error": "Could not change permission mode",
      "perm.confirm.full.title": "Enable full access?",
      "perm.confirm.full.description": "Rules will no longer ask before file, shell, or network actions. Only use this in a trusted project or an isolated container/VM.",
    },
    zh: {
      "perm.mode.auto": "自动审批",
      "perm.mode.full": "完全访问",
      "perm.confirm": "启用",
      "perm.cancel": "取消",
      "perm.error": "权限模式切换失败",
      "perm.confirm.full.title": "启用完全访问？",
      "perm.confirm.full.description": "文件、终端和网络操作将不再逐项询问；仅应在可信项目或隔离容器 / 虚拟机中使用。",
    },
  },
  setup(ctx) {
    ctx.add(Style, css)
    ctx.add(Slot, {
      at: "session.header",
      order: -1000,
      render: (input) => (
        <Show
          when={!input.compact}
          fallback={<HeaderMenu ctx={ctx} sessionID={() => input.session.id} iconOnly />}
        >
          <HeaderMenu ctx={ctx} sessionID={() => input.session.id} />
        </Show>
      ),
    })
  },
})
