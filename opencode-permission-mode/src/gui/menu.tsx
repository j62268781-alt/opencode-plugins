import { createSignal, For, onCleanup, Show } from "solid-js"
import { createKeyed, type SetupContext } from "@opencode/plugin/gui"
import { PermissionModeCapsule, type PermissionMode } from "../rpc.js"

type Ctx = SetupContext<{}>

const ORDER: readonly PermissionMode[] = ["auto", "full"]

export function HeaderMenu(props: { ctx: Ctx; sessionID: () => string; iconOnly?: boolean }) {
  const ctx = props.ctx
  const ui = ctx.ui
  const client = () => ctx.client.rpc(PermissionModeCapsule)
  const [mode, setMode] = createSignal<PermissionMode>("auto")
  const [open, setOpen] = createSignal(false)
  let root!: HTMLDivElement

  createKeyed(props.sessionID, (id) => {
    let alive = true
    const load = async () => {
      try {
        const next = await client().get({ sessionID: id })
        if (alive) setMode(next)
      } catch {
        // server is starting or unreachable
      }
    }
    void load()
    const off = client().events.on("changed", (event) => {
      if (event.data.sessionID === id) void load()
    })
    return () => {
      alive = false
      off()
    }
  })

  onCleanup(() => {
    document.removeEventListener("pointerdown", onPointerDown, true)
    document.removeEventListener("keydown", onKeyDown, true)
  })

  const onPointerDown = (event: PointerEvent) => {
    if (!open()) return
    if (root && event.target instanceof Node && !root.contains(event.target)) setOpen(false)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") setOpen(false)
  }

  const toggle = () => {
    const next = !open()
    setOpen(next)
    if (next) {
      document.addEventListener("pointerdown", onPointerDown, true)
      document.addEventListener("keydown", onKeyDown, true)
    } else {
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("keydown", onKeyDown, true)
    }
  }

  const commit = async (next: PermissionMode) => {
    const id = props.sessionID()
    try {
      await client().set({ sessionID: id, mode: next })
    } catch {
      ctx.toast.show({ title: ctx.t("perm.error"), variant: "error" })
    }
  }

  const choose = (next: PermissionMode) => {
    setOpen(false)
    document.removeEventListener("pointerdown", onPointerDown, true)
    document.removeEventListener("keydown", onKeyDown, true)
    if (next === mode()) return
    if (next !== "full") {
      void commit(next)
      return
    }
    ctx.dialogs.open((dialog) => (
      <ui.Dialog
        title={ctx.t(`perm.confirm.${next}.title`)}
        description={ctx.t(`perm.confirm.${next}.description`)}
        footer={
          <>
            <ui.Button onClick={dialog.close}>{ctx.t("perm.cancel")}</ui.Button>
            <ui.Button
              variant="danger"
              onClick={() => {
                void commit(next)
                dialog.close()
              }}
            >
              {ctx.t("perm.confirm")}
            </ui.Button>
          </>
        }
      />
    ))
  }

  const label = () => ctx.t(`perm.mode.${mode()}`)

  return (
    <div ref={root} class="permission-mode" data-permission-mode="true">
      <button
        type="button"
        class="permission-mode-trigger"
        classList={{ "is-icon-only": props.iconOnly }}
        onClick={toggle}
        aria-label={label()}
        aria-expanded={open()}
      >
        <ui.Icon name="shield" size="normal" />
        <Show when={!props.iconOnly}>
          <span class="permission-mode-label">{label()}</span>
          <ui.Icon name="chevron-down" size="normal" />
        </Show>
      </button>
      <Show when={open()}>
        <div class="permission-mode-menu" role="menu">
          <For each={ORDER}>
            {(m) => (
              <div
                class="permission-mode-item"
                role="menuitemradio"
                aria-checked={m === mode()}
                data-checked={m === mode() ? "" : undefined}
                onClick={() => choose(m)}
              >
                <span class="permission-mode-item-content">{ctx.t(`perm.mode.${m}`)}</span>
                <Show when={m === mode()}>
                  <span class="permission-mode-indicator" data-checked="">
                    <ui.Icon name="check" size="normal" />
                  </span>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}
