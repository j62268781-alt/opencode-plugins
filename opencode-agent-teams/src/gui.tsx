/**
 * opencode-agent-teams — Desktop GUI part (./gui-experimental).
 *
 * Contributes to the session screen:
 *  - a side-region Panel with three views: team overview (roster + progress), task DAG, mailbox feed
 *  - a session.header Slot: progress ring on sessions that lead a team
 *  - a CodeBlock renderer for ```agent-teams fences → transcript team card
 *  - a CodeBlockAction "Approve & Run" on that card
 *
 * Data comes from the server part through the typed RPC contract; the panel
 * also light-polls because the V2 event stream has no replay. Setup runs
 * synchronously under the plugin's Solid owner (host requirement).
 *
 * Styling: theme.css defines `--at-*` aliases over the host's `--v2-*` design
 * tokens and is injected with ctx.add(Style, css), so the panel/cards follow
 * the user's light/dark theme like native panels.
 */
import { For, Show, createMemo, createSignal } from "solid-js";
import { CodeBlock, CodeBlockAction, Panel, Plugin, Slot, Style, type PanelTab } from "@opencode/plugin/gui";
import themeCss from "./gui/theme.css?inline";
import { store, startStore, stopStore, type GuiCtx } from "./gui/store.ts";
import { DagView, MailView_, Overview } from "./gui/ActivityPanel.tsx";
import { TeamCard, parseCard } from "./gui/TeamCard.tsx";
import { createT } from "./gui/locales.ts";
import { CARD_LANGUAGE } from "./shared/protocol.ts";

type View = "overview" | "dag" | "mail";

function PanelRoot() {
  const [view, setView] = createSignal<View>("overview");
  const t = createT(typeof navigator !== "undefined" ? navigator.language : undefined);
  return (
    <div class="at-root" style={{ display: "flex", "flex-direction": "column", gap: "8px" }}>
      <div style={{ display: "flex", gap: "6px", padding: "8px 8px 0", "align-items": "center" }}>
        <select style={{ "font-size": "12px", "max-width": "150px" }} onChange={(e) => store.select((e.currentTarget as HTMLSelectElement).value || undefined)}>
          <For each={store.teams()}>{(team) => <option value={team.id} selected={team.id === store.selected()}>{team.name}</option>}</For>
        </select>
        <Show when={!store.connected()}>
          <span style={{ "font-size": "11px", color: "var(--at-st-failed)" }}>{t("panel.disconnected")}</span>
        </Show>
        <span style={{ "margin-left": "auto", display: "flex", gap: "4px" }}>
          <For each={["overview", "dag", "mail"] as View[]}>
            {(name) => (
              <button class="at-tab" data-active={view() === name ? "true" : "false"} onClick={() => setView(name)}>
                {t(name === "overview" ? "panel.overview" : name === "dag" ? "panel.dag" : "panel.mail")}
              </button>
            )}
          </For>
        </span>
      </div>
      <Show when={!store.team()}>
        <div style={{ padding: "12px", "font-size": "12px", color: "var(--at-text-muted)" }}>{t("panel.empty")}</div>
      </Show>
      <Show when={store.team()}>
        <Show when={view() === "overview"}>
          <Overview team={store.team()!} t={t} />
        </Show>
        <Show when={view() === "dag"}>
          <DagView team={store.team()!} />
        </Show>
        <Show when={view() === "mail"}>
          <MailView_ messages={store.mail()} t={t} />
        </Show>
      </Show>
    </div>
  );
}

function HeaderRing(props: { sessionId: string }) {
  const t = createT(undefined);
  const summary = createMemo(() => store.teams().find((team) => team.captainSessionId === props.sessionId));
  const percent = createMemo(() => {
    const team = summary();
    return team && team.tasks ? Math.round((team.done / team.tasks) * 100) : 0;
  });
  return (
    <Show when={summary()}>
      <span
        title={`${summary()!.name} — ${t("progress", { done: summary()!.done, total: summary()!.tasks })}`}
        style={{ display: "inline-flex", "align-items": "center", gap: "6px", "font-size": "11px", padding: "1px 8px", "border-radius": "999px", border: "1px solid var(--at-border-strong)", color: "var(--at-accent)", background: "var(--at-accent-bg)" }}
      >
        <span style={{ display: "inline-block", width: "10px", height: "10px", "border-radius": "50%", background: `conic-gradient(var(--at-accent) ${percent() * 3.6}deg, var(--at-bg-row) 0)` }} />
        👥 {summary()!.name} · {percent()}%
        <Show when={summary()!.phase === "staged"}> · {t("status.staged")}</Show>
      </span>
    </Show>
  );
}

export default Plugin.define({
  setup(ctx) {
    const t = createT(undefined);
    ctx.add(Style, themeCss);
    startStore(ctx as unknown as GuiCtx);

    const tab: PanelTab = {
      id: "main",
      get title() {
        return t("panel.title");
      },
      closable: "compact",
      fallback: true,
    };

    ctx.add(Panel, {
      id: "agent-teams",
      region: "side",
      width: 420,
      list: () => [tab],
      render: () => <PanelRoot />,
    });

    ctx.add(Slot, {
      at: "session.header",
      order: 10,
      render: (input) => <HeaderRing sessionId={input.session.id} />,
    });

    ctx.add(CodeBlock, {
      languages: [CARD_LANGUAGE],
      render: (props) => {
        const payload = parseCard(props.code);
        return payload ? <TeamCard payload={payload} approveLabel={t("approve")} /> : undefined;
      },
    });

    ctx.add(CodeBlockAction, {
      id: "approve",
      languages: [CARD_LANGUAGE],
      icon: "check",
      get title() {
        return t("approve");
      },
      run: async (props) => {
        const payload = parseCard(props.code);
        if (payload?.teamId) await store.approve(payload.teamId);
      },
    });

    return () => stopStore();
  },
});
