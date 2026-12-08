/** ```agent-teams fenced block → transcript card. Body is the JSON the captain prints after create/edit. */
import { For, Show } from "solid-js";
import { MemberChip, Pill } from "./ActivityPanel.tsx";
import type { Translator } from "./locales.ts";

export interface CardPayload {
  teamId: string;
  name: string;
  phase?: string;
  description?: string;
  members?: { name: string; role?: string; status?: string }[];
  tasks?: { id: string; subject: string; status?: string; dependencies?: string[]; assignee?: string; kind?: string }[];
}

export function parseCard(code: string): CardPayload | undefined {
  try {
    const start = code.indexOf("{");
    const end = code.lastIndexOf("}");
    if (start < 0 || end <= start) return undefined;
    const value = JSON.parse(code.slice(start, end + 1)) as CardPayload;
    return typeof value.teamId === "string" && typeof value.name === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

export function TeamCard(props: { payload: CardPayload; approveLabel: string; t: Translator; onApprove(): Promise<void> }) {  const done = () => (props.payload.tasks ?? []).filter((t) => t.status === "completed").length;
  return (
    <div class="at-card" style={{ padding: "10px 12px", "border-radius": "10px", border: "1px solid var(--at-st-claimed-border)", background: "var(--at-bg-card)", color: "var(--at-text)", "font-size": "12px", display: "flex", "flex-direction": "column", gap: "8px" }}>
      <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center" }}>
        <strong class="at-title">👥 {props.payload.name}</strong>
        <span style={{ color: "var(--at-text-muted)", "font-size": "11px" }}>
          {props.payload.phase === "staged" ? "staged · " : ""}
          {done()}/{(props.payload.tasks ?? []).length}
        </span>
      </div>
      <Show when={props.payload.description}>
        <div style={{ opacity: 0.8 }}>{props.payload.description}</div>
      </Show>
      <div style={{ display: "flex", gap: "6px", "flex-wrap": "wrap" }}>
        <For each={props.payload.members ?? []}>
          {(member) => <MemberChip member={member} t={props.t} />}
        </For>
      </div>
      <div class="at-task-list">
        <For each={props.payload.tasks ?? []}>
          {(task) => (
            <div class="at-task-line">
              <span style={{ "min-width": 0, "overflow-wrap": "anywhere" }}>{task.subject}</span>
              <Pill status={task.status ?? "pending"} t={props.t} />
            </div>
          )}
        </For>
      </div>
      <Show when={props.payload.phase === "staged"}>
        <button type="button" class="at-btn" style={{ "align-self": "flex-start" }} onClick={() => void props.onApprove()}>
          ▶ {props.approveLabel}
        </button>
      </Show>
    </div>
  );
}

export interface TaskNoticePayload {
  team?: string;
  taskId: string;
  attemptId?: string;
  subject?: string;
}

export function parseTaskNotice(code: string): TaskNoticePayload | undefined {
  try {
    const start = code.indexOf("{");
    const end = code.lastIndexOf("}");
    if (start < 0 || end <= start) return undefined;
    const value = JSON.parse(code.slice(start, end + 1)) as TaskNoticePayload;
    return typeof value.taskId === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A dispatched task, drawn as a notice: which task, for which team, and the attempt to keep. */
export function TaskNotice(props: { payload: TaskNoticePayload; t: Translator }) {
  return (
    <div class="at-notice">
      <div class="at-notice-head">
        <span class="at-title">{props.t("assign.title")}</span>
        <Show when={props.payload.team}>
          <span class="at-notice-team">{props.payload.team}</span>
        </Show>
      </div>
      <div class="at-notice-task">
        <span class="at-notice-id">{props.payload.taskId}</span>
        <span class="at-notice-subject">{props.payload.subject}</span>
      </div>
      <Show when={props.payload.attemptId}>
        <div class="at-notice-attempt" title={props.payload.attemptId}>
          {props.t("assign.attempt")} · {props.payload.attemptId}
        </div>
      </Show>
    </div>
  );
}
