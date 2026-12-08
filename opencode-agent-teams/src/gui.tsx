/**
 * opencode-agent-teams — Desktop GUI part (./gui-experimental).
 *
 * Contributes to the session screen:
 *  - a side-region Panel with three views: team overview (roster + progress), task DAG, mailbox feed
 *  - a ComposerPill: team progress above the captain's composer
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
import { For, Show, createEffect, createSignal, onCleanup } from "solid-js";
import { CodeBlock, CodeBlockAction, Command, ComposerPill, MenuItem, Panel, Plugin, Style, type MountedSession, type PanelTab } from "@opencode/plugin/gui";
import themeCss from "./gui/theme.css?inline";
import { store, startStore, teamsIn, bindWorkspace, approveTeam } from "./gui/store.ts";
import { DagView, MailView_, Overview } from "./gui/ActivityPanel.tsx";
import { TaskNotice, TeamCard, parseCard, parseTaskNotice } from "./gui/TeamCard.tsx";
import { createT } from "./gui/locales.ts";
import { CARD_LANGUAGE, TASK_NOTICE_LANGUAGE } from "./shared/protocol.ts";
import type { TeamSummary } from "./shared/rpc.ts";

type View = "overview" | "dag" | "mail";

function PanelRoot(props: { session: MountedSession; dark: boolean; t: ReturnType<typeof createT> }) {
  const [view, setView] = createSignal<View>("overview");
  const [pointerFocus, setPointerFocus] = createSignal(false);
  const t = props.t;
  createEffect(() => bindWorkspace(props.session));
  const approve = (id: string) => approveTeam(props.session, id);
  return (
    <div class="at-root" data-dark={props.dark}>
      <Show when={store.teams().length > 0 || (store.loaded() && !store.connected())}>
        <div class="at-toolbar at-panel-card">
          <Show when={store.teams().length > 0}>
            <div class="at-select-wrap">
              <select
                class="at-select"
                data-pointer-focus={pointerFocus()}
                aria-label={t("panel.title")}
                title={store.teams().find((team) => team.id === store.selected())?.name}
                onPointerDown={() => setPointerFocus(true)}
                onKeyDown={() => setPointerFocus(false)}
                onBlur={() => setPointerFocus(false)}
                onChange={(e) => store.select(e.currentTarget.value || undefined)}
              >
                <For each={store.teams()}>{(team) => <option value={team.id} selected={team.id === store.selected()}>{team.name}</option>}</For>
              </select>
            </div>
          </Show>
          <Show when={store.team()}>
            <div class="at-tabs" role="group" aria-label={t("panel.views")}>
              <For each={["overview", "dag", "mail"] as View[]}>
                {(name) => (
                  <button type="button" class="at-tab" aria-pressed={view() === name} onClick={() => setView(name)}>
                    {t(name === "overview" ? "panel.overview" : name === "dag" ? "panel.dag" : "panel.mail")}
                  </button>
                )}
              </For>
            </div>
          </Show>
          <Show when={store.loaded() && !store.connected()}>
            <div class="at-toolbar-status" title={store.lastError()}>{t("panel.disconnected")}</div>
          </Show>
        </div>
      </Show>
      {/* Only this area scrolls; the toolbar above stays pinned. */}
      <div class="at-scroll">
        <Show when={!store.loaded()}>
          <div class="at-panel-card at-panel-message">
            {t("panel.connecting")}
            <Show when={store.lastError()}>
              <div style={{ "margin-top": "4px", color: "var(--at-st-failed)", "word-break": "break-all" }}>{store.lastError()}</div>
            </Show>
          </div>
        </Show>
        <Show when={store.loaded() && store.teams().length === 0}>
          <div class="at-panel-card at-panel-message">{t("panel.empty")}</div>
        </Show>
        <Show when={store.team()}>
          <Show when={view() === "overview"}>
            <Overview team={store.team()!} t={t} onApprove={approve} />
          </Show>
          <Show when={view() === "dag"}>
            <DagView team={store.team()!} t={t} />
          </Show>
          <Show when={view() === "mail"}>
            <MailView_ messages={store.mail()} t={t} />
          </Show>
        </Show>
      </div>
    </div>
  );
}

function captainProgress(current: () => MountedSession | undefined) {
  const [summary, setSummary] = createSignal<{ directory: string; key: string; team: TeamSummary }>();
  createEffect(() => {
    const session = current();
    if (!session) return;
    const { directory, key, id } = session;
    let stopped = false;
    const tick = async () => {
      try {
        const teams = await teamsIn(session);
        const team = teams.find((team) => team.captainSessionId === id);
        if (!stopped) setSummary(team ? { directory, key, team } : undefined);
      } catch {
        if (!stopped) setSummary(undefined);
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 2_500);
    onCleanup(() => {
      stopped = true;
      clearInterval(timer);
    });
  });
  return (session: MountedSession) => {
    const result = summary();
    if (result?.key === session.key && result.directory === session.directory) return result.team;
  };
}

const teamGlyph = '<circle cx="8" cy="4" r="2"/><path d="M4.5 13v-1.5a3.5 3.5 0 0 1 7 0V13M3.5 3.5a1.75 1.75 0 0 0 0 3.25M12.5 3.5a1.75 1.75 0 0 1 0 3.25M3 8.25a2.5 2.5 0 0 0-2 2.5V12m12-3.75a2.5 2.5 0 0 1 2 2.5V12"/>';
const teamIcon = (activity: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round">${teamGlyph}${activity}</svg>`;

export default Plugin.define({
  icons: {
    team: teamIcon(""),
    activity: teamIcon('<path d="M5.75 15h4.5" pathLength="1" stroke-dasharray=".55 1"><animate attributeName="stroke-dashoffset" values=".55;-.95" dur="1.1s" repeatCount="indefinite"/></path>'),
  },
  setup(ctx) {
    const t: ReturnType<typeof createT> = (key, vars) => createT(ctx.locale.locale())(key, vars);
    ctx.add(Style, themeCss);
    const stopStore = startStore(ctx);
    const progress = captainProgress(() => ctx.sessions.current());

    // Opening is explicit: the tab is not pinned, so the side strip stays
    // empty until the user asks for it through the entries below.
    const openPanel = (session: MountedSession | undefined) => {
      if (session) ctx.layout.open(`${ctx.id}:main`, session);
    };

    const tab: PanelTab = {
      id: "main",
      get title() {
        return t("panel.title");
      },
      label: () => (
        <span class="at-tab-label">
          <ctx.ui.Icon name={ctx.icons.team} size="small" />
          {t("panel.title")}
        </span>
      ),
      closable: "compact",
      fallback: true,
    };

    ctx.add(Panel, {
      id: "agent-teams",
      region: "side",
      width: 420,
      // List the tab only while the user has it open (opened from the + menu,
      // the palette, or the composer pill).
      list: (input) => (input.open.includes("main") ? [tab] : []),
      render: (input) => <PanelRoot session={input.session} dark={ctx.appearance.mode() === "dark"} t={t} />,
    });

    // Sidebar entry: the + menu before the side panel tabs.
    ctx.add(MenuItem, {
      menu: "session.panel",
      id: "open",
      icon: ctx.icons.team,
      get title() {
        return t("panel.title");
      },
      run: () => openPanel(ctx.sessions.current()),
    });

    // Same entry in the command palette, for when the side region is closed.
    ctx.add(Command, {
      id: "open",
      section: "navigation",
      get title() {
        return t("command.open");
      },
      run: () => openPanel(ctx.sessions.current()),
    });

    ctx.add(ComposerPill, {
      id: "progress",
      show(input) {
        const session = input.session;
        const team = progress(session);
        if (!team || (team.tasks > 0 && team.done === team.tasks)) return;
        return {
          icon: team.active ? ctx.icons.activity : ctx.icons.team,
          label: `${t("panel.title")} · ${team.done}/${team.tasks}`,
          title: `${t("command.open")} · ${team.name} · ${t("progress", { done: team.done, total: team.tasks })}`,
          run() {
            openPanel(session);
            bindWorkspace(session);
            store.select(team.id);
          },
        };
      },
    });

    ctx.add(CodeBlock, {
      languages: [CARD_LANGUAGE],
      render: (props) => {
        const payload = parseCard(props.code);
        if (!payload) return;
        return <TeamCard payload={payload} approveLabel={t("approve")} t={t} onApprove={() => approveCard(props)} />;
      },
    });

    // Task assignments arrive as member-session prompts; draw the machine-readable
    // part as a notice so the transcript does not show four lines of key: value.
    ctx.add(CodeBlock, {
      languages: [TASK_NOTICE_LANGUAGE],
      render: (props) => {
        const payload = parseTaskNotice(props.code);
        if (!payload) return;
        return <TaskNotice payload={payload} t={t} />;
      },
    });

    ctx.add(CodeBlockAction, {
      id: "approve",
      languages: [CARD_LANGUAGE],
      icon: "check",
      get title() {
        return t("approve");
      },
      run: approveCard,
    });

    return stopStore;
  },
});

async function approveCard(props: { readonly code: string; readonly session?: MountedSession }) {
  const payload = parseCard(props.code);
  const session = props.session;
  if (payload?.teamId && session) await approveTeam(session, payload.teamId);
}
