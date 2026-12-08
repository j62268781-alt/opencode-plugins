/** Durable delivery receipts and current-generation filtering (ported from dsh-agent-teams mailbox.ts). */
import type { Workspace } from "./state.ts";
import { appendMailbox, readTeam, readMailbox, settleMailbox, withTeamLock, newMessageId } from "./state.ts";
import type { TeamMessage, TeamState } from "./types.ts";
import { CAPTAIN_KEY } from "./types.ts";
import { MAIL_PROMPT_PREFIX } from "../shared/protocol.ts";

/** A message is current when its execution generation still matches the live task graph. */
export function isCurrentMail(team: TeamState, message: TeamMessage): boolean {
  if (message.discardedAt !== undefined) return false;
  if (message.sourceAttemptId !== undefined && !team.tasks.some((task) =>
    task.id === message.sourceTaskId
    && task.attemptId === message.sourceAttemptId
    && task.assignee === message.from)) return false;
  if (message.attemptId === undefined) return true;
  return team.tasks.some((task) => task.id === message.taskId && task.attemptId === message.attemptId && task.assignee === message.to);
}

export function mailboxContent(message: TeamMessage): string {
  return (message.sourceTaskId === undefined ? "" : `[Source task ${message.sourceTaskId}, attempt_id ${message.sourceAttemptId}]\n`) + message.content;
}

function mailboxBody(recipient: string, messages: readonly TeamMessage[]): string {
  return messages
    .map((message) =>
      recipient === CAPTAIN_KEY
        ? `AgentTeams message from member ${message.from}:\n\n${mailboxContent(message)}`
        : `AgentTeams message from ${message.from}${message.attemptId === undefined ? "" : ` for task ${message.taskId}, attempt_id ${message.attemptId}`}:\n\n${mailboxContent(message)}`,
    )
    .join("\n\n");
}

/** Read mail that is still current under the team lock, discarding stale rows. */
export async function readCurrentMailbox(workspace: Workspace, teamId: string, recipient: string): Promise<TeamMessage[]> {
  return withTeamLock(`team:${workspace.root}:${teamId}`, async () => {
    const team = await readTeam(workspace, teamId);
    if (!team) return [];
    const messages = await readMailbox(workspace, teamId, recipient);
    const current: TeamMessage[] = [];
    const staleIds: string[] = [];
    for (const message of messages) {
      if (isCurrentMail(team, message) && message.readAt === undefined) current.push(message);
      else if (message.readAt !== undefined || message.discardedAt !== undefined) staleIds.push(message.id);
      else current.push(message);
    }
    await settleMailbox(workspace, teamId, recipient, [], staleIds);
    return current.filter((m) => m.readAt === undefined);
  });
}

export async function deliverMail(workspace: Workspace, teamId: string, message: Omit<TeamMessage, "id" | "ts">): Promise<TeamMessage> {
  const full: TeamMessage = { ...message, id: newMessageId(), ts: Date.now() };
  await withTeamLock(`team:${workspace.root}:${teamId}`, async () => {
    await appendMailbox(workspace, teamId, full.to, full);
    // Captain mirror: the panel reads the captain box, so keep member→captain traffic visible there too.
    if (full.to !== CAPTAIN_KEY && full.from !== CAPTAIN_KEY) {
      await appendMailbox(workspace, teamId, CAPTAIN_KEY, { ...full, to: CAPTAIN_KEY });
    }
  });
  return full;
}

/** One-line timeline label: the host hides a synthetic row without a description. */
export function mailNotice(message: TeamMessage, recipient: string): string {
  return recipient === CAPTAIN_KEY
    ? `AgentTeams · ${message.from}`
    : `AgentTeams · ${message.from}${message.taskId === undefined ? "" : ` · ${message.taskId}`}`;
}

/** Metadata the timeline keeps for this row; the model does not see it. */
export function mailMetadata(message: TeamMessage, teamId: string): Record<string, string> {
  return {
    source: "agent-teams",
    teamId,
    messageId: message.id,
    from: message.from,
    to: message.to,
    ...(message.taskId === undefined ? {} : { taskId: message.taskId }),
  };
}

export function mailboxPrompt(teamId: string, recipient: string, messages: readonly TeamMessage[]): string {
  return `${MAIL_PROMPT_PREFIX}${JSON.stringify({ teamId, recipient, ids: messages.map((m) => m.id) })}\n\n${mailboxBody(recipient, messages)}`;
}

/** Mark delivered ids read (called once the wake prompt was accepted by the host inbox). */
export async function markRead(workspace: Workspace, teamId: string, recipient: string, ids: string[]): Promise<void> {
  await withTeamLock(`team:${workspace.root}:${teamId}`, async () => {
    const messages = await readMailbox(workspace, teamId, recipient);
    await settleMailbox(workspace, teamId, recipient, ids, []);
  });
}
