/** ```agent-teams fenced block → transcript card. Body is the JSON the captain prints after create/edit. */
import { For, Show } from "solid-js";
import { store } from "./store.ts";
import { statusBorder, statusColor } from "./ActivityPanel.tsx";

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

export function TeamCard(props: { payload: CardPayload; approveLabel: string }) {
  const done = () => (props.payload.tasks ?? []).filter((t) => t.status === "completed").length;
  return (
    <div class="at-card" style={{ padding: "10px 12px", "border-radius": "10px", border: "1px solid var(--at-st-claimed-border)", background: "var(--at-bg-card)", color: "var(--at-text)", "font-size": "12px", display: "flex", "flex-direction": "column", gap: "8px" }}>
      <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center" }}>
        <strong style={{ "font-size": "13px" }}>👥 {props.payload.name}</strong>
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
          {(member) => (
            <span style={{ "border-radius": "999px", padding: "1px 8px", background: "var(--at-bg-row)", border: "1px solid var(--at-border)", "font-size": "11px" }}>
              {member.name}
              <Show when={member.role}> · {member.role}</Show>
            </span>
          )}
        </For>
      </div>
      <div style={{ display: "flex", "flex-direction": "column", gap: "2px" }}>
        <For each={props.payload.tasks ?? []}>
          {(task) => (
            <div style={{ display: "flex", gap: "8px", "align-items": "baseline" }}>
              <span class="at-mono" style={{ color: "var(--at-text-faint)" }}>{task.id}</span>
              <span style={{ flex: 1 }}>{task.subject}</span>
              <span style={{ color: statusColor(task.status ?? "pending"), "font-size": "11px" }}>{task.status}</span>
            </div>
          )}
        </For>
      </div>
      <Show when={props.payload.phase === "staged"}>
        <button class="at-btn" style={{ "align-self": "flex-start" }} onClick={() => void store.approve(props.payload.teamId)}>
          ▶ {props.approveLabel}
        </button>
      </Show>
    </div>
  );
}
