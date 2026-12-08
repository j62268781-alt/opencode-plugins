/** Activity panel: team overview + roster, DAG view, mailbox feed. Solid components. */
import { For, Show, Switch, Match, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { TaskView, TeamView } from "./store.ts";
import { memberStatusKey, taskStatusKey, type createT } from "./locales.ts";

/** Task states map onto the host's semantic token families (see theme.css). */
const STATUS_TOKENS: Record<string, string> = {
  pending: "pending",
  claimed: "claimed",
  in_progress: "in_progress",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
};

export function statusColor(status: string): string {
  return `var(--at-st-${STATUS_TOKENS[status] ?? "pending"})`;
}

export function statusBg(status: string): string {
  return `var(--at-st-${STATUS_TOKENS[status] ?? "pending"}-bg)`;
}

export function statusBorder(status: string): string {
  return `var(--at-st-${STATUS_TOKENS[status] ?? "pending"}-border)`;
}

type T = ReturnType<typeof createT>;

export function Pill(props: { status: string; t: T }) {
  return (
    <span
      class="at-pill"
      data-status={props.status}
      title={props.status}
      style={{ background: statusBg(props.status), color: statusColor(props.status), border: `1px solid ${statusBorder(props.status)}` }}
    >
      {props.t(taskStatusKey(props.status))}
    </span>
  );
}

/** Member status tone: working → in-progress, idle → completed, anything unknown → faint. */
const MEMBER_TONES: Record<string, string> = { working: "in_progress", idle: "completed" };

export function memberTone(status: string | undefined): string {
  return MEMBER_TONES[status ?? ""] ?? "pending";
}

/** Status tag for a roster member: semantic pill colors + localized label. */
export function MemberTag(props: { status?: string; t: T }) {
  const tone = () => memberTone(props.status);
  return (
    <span
      class="at-member-tag"
      data-status={props.status}
      style={{ background: statusBg(tone()), color: statusColor(tone()), border: `1px solid ${statusBorder(tone())}` }}
    >
      {props.t(memberStatusKey(props.status))}
    </span>
  );
}

/** Deterministic hue per name: the same member always wears the same colour. */
function avatarHue(name: string): number {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % 360;
  return hash;
}

/** Two latin initials, or the first two characters of a CJK name. */
function avatarInitials(name: string): string {
  const words = name.trim().split(/[\s._-]+/).filter(Boolean);
  const first = words[0] ?? "?";
  if (/^[A-Za-z0-9]/.test(first)) {
    const letters = words.filter((word) => /^[A-Za-z0-9]/.test(word)).slice(0, 2);
    return letters.map((word) => word[0]!.toUpperCase()).join("") || "?";
  }
  return [...first].slice(0, 2).join("");
}

/** Name-derived avatar; decorative, so the roster still reads without it. */
export function MemberAvatar(props: { name: string; small?: boolean }) {
  return (
    <span
      class="at-member-avatar"
      classList={{ "is-small": props.small }}
      style={{ "--at-avatar-hue": `${avatarHue(props.name)}` }}
      aria-hidden="true"
    >
      {avatarInitials(props.name)}
    </span>
  );
}

export function Overview(props: { team: TeamView; t: T; onApprove(id: string): Promise<void> }) {
  const done = createMemo(() => props.team.tasks.filter((t) => t.status === "completed").length);
  const percent = createMemo(() => (props.team.tasks.length ? Math.round((done() / props.team.tasks.length) * 100) : 0));
  return (
    <div class="at-stack at-overview">
      <section class="at-panel-card at-stack">
        <div class="at-card-heading">
          <strong class="at-title">{props.team.name}</strong>
          <span class="at-team-status">
            <Switch>
              <Match when={props.team.phase === "staged"}>{props.t("status.staged")}</Match>
              <Match when={props.team.halted}>{props.t("status.halted")}</Match>
              <Match when={true}>{props.t("status.running")}</Match>
            </Switch>
          </span>
        </div>
        <Show when={props.team.description}>
          <div style={{ opacity: 0.8, "white-space": "pre-wrap" }}>{props.team.description}</div>
        </Show>
        <div>
          <div class="at-track" role="progressbar" aria-label={props.t("tasks")} aria-valuenow={percent()}>
            <div class="at-fill" style={{ width: `${percent()}%` }} />
          </div>
          <div style={{ color: "var(--at-text-muted)", "margin-top": "4px" }}>{props.t("progress", { done: done(), total: props.team.tasks.length })}</div>
        </div>
        <Show when={props.team.phase === "staged" && !props.team.halted}>
          <button type="button" class="at-btn" style={{ "align-self": "flex-start" }} onClick={() => void props.onApprove(props.team.id)}>
            ▶ {props.t("approve")}
          </button>
        </Show>
      </section>
      <section class="at-panel-card">
        <h3 class="at-section-title at-title">{props.t("members")}</h3>
        <div class="at-member-grid">
          <For each={props.team.members}>
            {(member) => <MemberRow member={member} t={props.t} />}
          </For>
        </div>
      </section>
      <section class="at-panel-card">
        <h3 class="at-section-title at-title">{props.t("tasks")}</h3>
        <div class="at-task-list">
          <For each={props.team.tasks}>{(task) => <TaskRow task={task} t={props.t} />}</For>
        </div>
      </section>
    </div>
  );
}

function TaskRow(props: { task: TaskView; t: T }) {
  const [expanded, setExpanded] = createSignal(false);
  // Only a really clipped body gets a toggle: a one-line result must not offer a
  // "show more" that changes nothing.
  const [clipped, setClipped] = createSignal(false);
  // Stable id so the toggle can point aria-controls at the body it expands.
  const outputId = `task-output-${props.task.id}`;
  let output: HTMLDivElement | undefined;
  let observer: ResizeObserver | undefined;

  const measure = () => {
    const el = output;
    // While expanded the clamp is gone, so the measurement is meaningless; keep
    // the toggle so the user can fold the body back down.
    if (!el || expanded()) return;
    setClipped(el.scrollHeight > el.clientHeight + 1);
  };

  // Runs after the DOM is patched, so it sees the collapsed clamp.
  createEffect(() => {
    props.task.output;
    expanded();
    measure();
  });

  // Follow panel/column width changes: the same text may clip at 360px and fit
  // at 420px.
  onMount(() => {
    if (!output || typeof ResizeObserver === "undefined") return;
    observer = new ResizeObserver(() => {
      // Collapsing also resizes the box; re-measuring after the clamp is back.
      measure();
    });
    observer.observe(output);
    onCleanup(() => observer?.disconnect());
  });

  return (
    <div class="at-task-row">
      <div class="at-task-text">
        <div class="at-task-subject">
          {props.task.subject}
          <Show when={props.task.assignee}>
            <span class="at-task-meta"> · {props.task.assignee}</span>
          </Show>
          <Show when={props.task.dependencies.length}>
            <span class="at-task-dep"> ← {props.task.dependencies.join(",")}</span>
          </Show>
        </div>
        <Show when={props.task.output}>
          <div class="at-task-output" id={outputId} data-collapsed={!expanded()} ref={(el) => (output = el)}>
            {props.task.output}
          </div>
          <Show when={clipped() || expanded()}>
            <button
              type="button"
              class="at-task-toggle"
              aria-expanded={expanded()}
              aria-controls={outputId}
              aria-label={expanded() ? props.t("task.collapseFor", { subject: props.task.subject }) : props.t("task.expandFor", { subject: props.task.subject })}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded() ? props.t("task.collapse") : props.t("task.expand")}
            </button>
          </Show>
        </Show>
      </div>
      <Pill status={props.task.status} t={props.t} />
    </div>
  );
}

export interface MemberLike {
  name: string;
  role?: string;
  status?: string;
}

/** Shared anatomy: stacked name (title) / role (subtitle) + status tag. */
function MemberFacts(props: { member: MemberLike; t: T }) {
  return (
    <>
      <span class="at-member-main">
        <span class="at-member-name" title={props.member.name}>{props.member.name}</span>
        <Show when={props.member.role}>
          <span class="at-member-role" title={props.member.role}>{props.member.role}</span>
        </Show>
      </span>
      <MemberTag status={props.member.status} t={props.t} />
    </>
  );
}

/** Roster card in the team panel: avatar, name, status, stacked. */
export function MemberRow(props: { member: MemberLike; t: T }) {
  return (
    <div class="at-member-cell">
      <MemberAvatar name={props.member.name} />
      <span class="at-member-name" title={props.member.name}>{props.member.name}</span>
      <Show when={props.member.role}>
        <span class="at-member-role" title={props.member.role}>{props.member.role}</span>
      </Show>
      <MemberTag status={props.member.status} t={props.t} />
    </div>
  );
}

/** Same anatomy, chip-sized, for the transcript team card. */
export function MemberChip(props: { member: MemberLike; t: T }) {
  return (
    <span class="at-member-chip">
      <MemberAvatar name={props.member.name} small />
      <MemberFacts member={props.member} t={props.t} />
    </span>
  );
}

/** Layered DAG: rows = topological depth, columns = order within row. Pure CSS flex. */
export function DagView(props: { team: TeamView; t: T }) {
  const depths = createMemo(() => {
    const depth = new Map<string, number>();
    const calc = (id: string, guard = 0): number => {
      const cached = depth.get(id);
      if (cached !== undefined) return cached;
      if (guard > 50) return 0;
      const task = props.team.tasks.find((t) => t.id === id);
      if (!task || !task.dependencies.length) return 0;
      const value = 1 + Math.max(...task.dependencies.map((d) => calc(d, guard + 1)));
      depth.set(id, value);
      return value;
    };
    for (const task of props.team.tasks) calc(task.id);
    return depth;
  });
  const rows = createMemo(() => {
    const byDepth = new Map<number, TaskView[]>();
    for (const task of props.team.tasks) {
      const d = depths().get(task.id) ?? 0;
      const list = byDepth.get(d) ?? [];
      list.push(task);
      byDepth.set(d, list);
    }
    return [...byDepth.entries()].sort((a, b) => a[0] - b[0]);
  });
  return (
    <div class="at-stack">
      <For each={rows()}>
        {(row) => (
          <div class="at-dag-row">
            <For each={row[1]}>
              {(task) => (
                <div
                  class="at-panel-card at-dag-card"
                  title={`${task.subject}${task.output ? `\n${task.output.slice(0, 400)}` : ""}`}
                  style={{ "border-inline-start-color": statusBorder(task.status) }}
                >
                  <div class="at-mono" style={{ color: "var(--at-text-faint)" }}>
                    {task.id}
                    {task.kind ? ` · ${task.kind}` : ""}
                    {task.attempt ? ` · a${task.attempt}` : ""}
                  </div>
                  <div style={{ "font-weight": 500 }}>{task.subject}</div>
                  <div style={{ display: "flex", "justify-content": "space-between", "margin-top": "4px" }}>
                    <span style={{ color: "var(--at-text-muted)", "font-size": "10px" }}>{task.assignee ?? "unassigned"}</span>
                    <Pill status={task.status} t={props.t} />
                  </div>
                </div>
              )}
            </For>
          </div>
        )}
      </For>
    </div>
  );
}

export function MailView_(props: { messages: { id: string; from: string; to: string; content: string; ts: number; readAt?: number }[]; t: T }) {
  return (
    <div class="at-stack">
      <Show when={props.messages.length === 0}>
        <div class="at-panel-card at-panel-message">{props.t("mail.empty")}</div>
      </Show>
      <For each={props.messages.slice().reverse().slice(0, 60)}>
        {(message) => (
          <article class="at-panel-card at-mail-card" data-unread={message.readAt ? undefined : "true"}>
            <div style={{ color: "var(--at-text-muted)", "font-size": "10px" }}>
              {message.from} → {message.to} · {new Date(message.ts).toLocaleTimeString()}
            </div>
            <div style={{ "white-space": "pre-wrap" }}>{message.content.slice(0, 600)}</div>
          </article>
        )}
      </For>
    </div>
  );
}
