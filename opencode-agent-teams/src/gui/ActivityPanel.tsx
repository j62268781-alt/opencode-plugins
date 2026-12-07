/** Activity panel: team overview + roster, DAG view, mailbox feed. Solid components. */
import { For, Show, Switch, Match, createMemo } from "solid-js";
import { store } from "./store.ts";
import type { TaskView, TeamView } from "./store.ts";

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

export type T = (key: "panel.title" | "panel.overview" | "panel.dag" | "panel.mail" | "panel.empty" | "panel.disconnected" | "status.staged" | "status.running" | "status.halted" | "approve" | "progress" | "members" | "tasks" | "mail.empty" | "mail.latest", vars?: Record<string, string | number>) => string;

function Pill(props: { status: string }) {
  return (
    <span class="at-pill" style={{ background: statusBg(props.status), color: statusColor(props.status), border: `1px solid ${statusBorder(props.status)}` }}>
      {props.status}
    </span>
  );
}

export function Overview(props: { team: TeamView; t: T }) {
  const done = createMemo(() => props.team.tasks.filter((t) => t.status === "completed").length);
  const percent = createMemo(() => (props.team.tasks.length ? Math.round((done() / props.team.tasks.length) * 100) : 0));
  return (
    <div style={{ display: "flex", "flex-direction": "column", gap: "10px", "font-size": "12px", padding: "8px" }}>
      <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center" }}>
        <strong style={{ "font-size": "13px" }}>{props.team.name}</strong>
        <span style={{ color: "var(--at-text-muted)" }}>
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
        <div class="at-track">
          <div class="at-fill" style={{ width: `${percent()}%` }} />
        </div>
        <div style={{ color: "var(--at-text-muted)", "margin-top": "4px" }}>{props.t("progress", { done: done(), total: props.team.tasks.length })}</div>
      </div>
      <Show when={props.team.phase === "staged" && !props.team.halted}>
        <button class="at-btn" style={{ "align-self": "flex-start" }} onClick={() => void store.approve(props.team.id)}>
          ▶ {props.t("approve")}
        </button>
      </Show>
      <div>
        <div style={{ color: "var(--at-text-muted)", "margin-bottom": "4px" }}>{props.t("members")}</div>
        <For each={props.team.members}>
          {(member) => (
            <div style={{ display: "flex", gap: "8px", "align-items": "center", padding: "2px 0" }}>
              <span
                style={{
                  width: "8px",
                  height: "8px",
                  "border-radius": "50%",
                  display: "inline-block",
                  background: member.status === "working" ? statusColor("in_progress") : member.status === "idle" ? statusColor("completed") : "var(--at-text-faint)",
                }}
              />
              <span style={{ "font-weight": 500 }}>{member.name}</span>
              <Show when={member.role}>
                <span style={{ color: "var(--at-text-muted)" }}>{member.role}</span>
              </Show>
              <span style={{ color: "var(--at-text-muted)", "margin-left": "auto", "font-size": "11px" }}>{member.status}</span>
            </div>
          )}
        </For>
      </div>
      <div>
        <div style={{ color: "var(--at-text-muted)", "margin-bottom": "4px" }}>{props.t("tasks")}</div>
        <For each={props.team.tasks}>{(task) => <TaskRow task={task} />}</For>
      </div>
    </div>
  );
}

function TaskRow(props: { task: TaskView }) {
  return (
    <div style={{ display: "flex", gap: "8px", "align-items": "baseline", padding: "2px 0" }}>
      <span class="at-mono" style={{ color: "var(--at-text-faint)" }}>{props.task.id}</span>
      <span style={{ flex: 1 }}>
        {props.task.subject}
        <Show when={props.task.assignee}>
          <span style={{ color: "var(--at-text-muted)" }}> · {props.task.assignee}</span>
        </Show>
        <Show when={props.task.dependencies.length}>
          <span style={{ color: "var(--at-text-faint)", "font-size": "10px" }}> ← {props.task.dependencies.join(",")}</span>
        </Show>
      </span>
      <Pill status={props.task.status} />
    </div>
  );
}

/** Layered DAG: rows = topological depth, columns = order within row. Pure CSS flex. */
export function DagView(props: { team: TeamView }) {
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
    <div style={{ display: "flex", "flex-direction": "column", gap: "8px", padding: "8px", "font-size": "12px" }}>
      <For each={rows()}>
        {(row) => (
          <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap" }}>
            <For each={row[1]}>
              {(task) => (
                <div
                  title={`${task.subject}${task.output ? `\n${task.output.slice(0, 400)}` : ""}`}
                  style={{ "min-width": "150px", "max-width": "240px", padding: "6px 8px", "border-radius": "8px", border: `1px solid ${statusBorder(task.status)}`, background: statusBg(task.status) }}
                >
                  <div class="at-mono" style={{ color: "var(--at-text-faint)" }}>
                    {task.id}
                    {task.kind ? ` · ${task.kind}` : ""}
                    {task.attempt ? ` · a${task.attempt}` : ""}
                  </div>
                  <div style={{ "font-weight": 500 }}>{task.subject}</div>
                  <div style={{ display: "flex", "justify-content": "space-between", "margin-top": "4px" }}>
                    <span style={{ color: "var(--at-text-muted)", "font-size": "10px" }}>{task.assignee ?? "unassigned"}</span>
                    <Pill status={task.status} />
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
    <div style={{ display: "flex", "flex-direction": "column", gap: "6px", padding: "8px", "font-size": "12px" }}>
      <div style={{ color: "var(--at-text-muted)" }}>{props.t("mail.latest")}</div>
      <Show when={props.messages.length === 0}>
        <div style={{ color: "var(--at-text-muted)" }}>{props.t("mail.empty")}</div>
      </Show>
      <For each={props.messages.slice().reverse().slice(0, 60)}>
        {(message) => (
          <div style={{ padding: "6px 8px", "border-radius": "8px", background: message.readAt ? "transparent" : statusBg("claimed"), border: `1px solid ${message.readAt ? "var(--at-border)" : statusBorder("claimed")}` }}>
            <div style={{ color: "var(--at-text-muted)", "font-size": "10px" }}>
              {message.from} → {message.to} · {new Date(message.ts).toLocaleTimeString()}
            </div>
            <div style={{ "white-space": "pre-wrap" }}>{message.content.slice(0, 600)}</div>
          </div>
        )}
      </For>
    </div>
  );
}
