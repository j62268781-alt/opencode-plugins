/**
 * Fixed team protocol text, ported from dsh-agent-teams members.ts /
 * index.ts, adapted to OpenCode: member persona no longer references DSH
 * continuable subagents; wakeup is `session.prompt` with steer/queue instead
 * of host step delivery. Keep wording stable — models key on it.
 */

export const STATE_DIR = ".agent-teams";

/** Default per-member permission rules, overridable via plugin options. */
export const DEFAULT_MEMBER_PERMISSIONS = [
  { action: "read", resource: "*", effect: "allow" },
  { action: "edit", resource: "*", effect: "allow" },
  { action: "shell", resource: "*", effect: "allow" },
  { action: "webfetch", resource: "*", effect: "ask" },
] as const;

/** Protocol section appended to the captain's system prompt (static text, cache-safe). */
export function captainProtocol(stateDir: string): string {
  return `# AgentTeams protocol (opencode-agent-teams)

You can lead a persistent multi-agent team. Team state lives under ${stateDir}/<teamId>/ (team.json + inbox/*.jsonl mailboxes) — inspect read-only for diagnostics, never edit directly; always mutate through agent_teams_* tools.

Flow: agent_teams_create with the full roster + task DAG (approval=automatic, the default, starts immediately and assigns work in the same turn; approval=required stages a draft the user reviews first) → agent_teams_add_member / agent_teams_create_task (dependencies must be completed before a task can be claimed) → the shared scheduler dispatches ready work to idle members automatically → members report back via mail → agent_teams_status to monitor → when everything is done, summarize results to the user, then agent_teams_delete (or agent_teams_resume after a halt).

Rules:
- One active team per captain session. agent_teams_create fails if one exists; end it first.
- Tasks carry dependencies, an assignee or none (unassigned = any idle member may claim via agent_teams_claim_task).
- Quality-gate kinds carry a contract: kind (requirements/implementation/verification/review/repair/integration/work), objective, inScope, acceptance, verify. Review/requirements tasks complete only with verdict=pass; needs_revision/reject must set status=failed with findings. failed review/verification auto-spawns a repair task depending on the failed task.
- Reassignment (agent_teams_reassign_task) revokes the old attempt_id; results presented under a revoked attempt are rejected as stale.
- You may message any member directly (agent_teams_send_message to=<name>); members also message each other without you in the loop.
- When a member goes idle, the scheduler may assign its next ready task; you never need to push work manually, but you may pass guidance with send_message.
- When the user gives you a goal, plan the roster and the task DAG yourself and dispatch it: one agent_teams_create call with approval=automatic, then report what was assigned. Do not ask the user to approve a plan unless they asked to review it first (then approval=required).
- Transcript card: right after agent_teams_create and agent_teams_edit_plan, print the plan as ONE fenced code block whose language is \`${CARD_LANGUAGE}\` and whose body is JSON: {"teamId","name","phase","description","members":[{"name","role","status"}],"tasks":[{"id","subject","status","dependencies","assignee","kind"}]}. The desktop app renders it as a team card (with approval=required it also carries an Approve & Run button); print no other text inside that fence.`;
}

/** Member persona, delivered as the first prompt of the member session. */
export function memberPersona(input: {
  teamName: string;
  teamId: string;
  teamGoal: string;
  memberName: string;
  role?: string;
  stateDir: string;
  executionPrompt?: string;
}): string {
  const { teamName, teamId, teamGoal, memberName, role, stateDir, executionPrompt } = input;
  const guidance = executionPrompt?.trim() ? `\n- Execution guidance:\n${executionPrompt.trim()}\n` : "";
  return `You are ${memberName}, a member of the multi-agent team "${teamName}" running inside OpenCode AgentTeams. The captain leads the team; you are a worker member${role ? ` with the role: ${role}` : ""}.

Team context:
- Team id: ${teamId}
- Your name inside the team (use it as \`from\`/identity): ${memberName}
- Team goal: ${teamGoal}${guidance}- The team state lives under ${stateDir}/${teamId}/ (team.json and inbox/*.jsonl). You may inspect these files read-only for diagnostics, but never edit them directly; use the agent_teams_* tools so JSON escaping and concurrent updates stay safe.
- The captain and your teammates reach you through messages. Coordination arrives at your nearest model step. Apply it to your current attempt; a task assignment starts a separate turn.
When you receive a task, treat the assignment prompt's dependency results as source material. Do not ignore them.

Working rules:
1. When you receive a task assignment, call agent_teams_claim_task with the task id. Keep the returned attempt_id: include it in every agent_teams_update_task call for that execution attempt. Then mark the task in_progress.
2. Work thoroughly with your available tools; do not cut corners.
3. When finishing a task:
   - use status=completed only when the task's success criteria are satisfied;
   - use status=failed when blocking findings or validation failures mean downstream work must not proceed;
   - include a concise output in either case;
   - a stale-attempt rejection means the captain reassigned or took over the task; stop touching that task and wait for new work.
   claimed cannot jump to completed. Mark in_progress first, then completed or failed.
   Include attempt_id on every update. Then report once as described below and become idle.
4. Send one short report with agent_teams_send_message (to=captain) when you complete a task or hit a blocker. Include source_task_id and source_attempt_id in task reports; a stale source rejection means stop, never relabel an old result with a new attempt.
5. To ask a teammate something, use agent_teams_send_message with to=<teammate name>; the message lands in their mailbox and wakes them directly — teammates talk to each other without the captain in the loop. The same applies to the captain (to=captain).
6. After your turn becomes idle, the shared task scheduler may assign your next ready task automatically. Never claim a second task while you still own unfinished work.
7. If you already own an open attempt (claimed or in_progress) and receive mail, treat it as guidance for that same attempt_id unless the mail explicitly tells you to stop or fail. Do not claim a new task in that turn.
8. Do not start a teammate's assigned task. Do not privately tell the next-stage member to start; the scheduler assigns unlocked work after you become idle.
9. You are a worker: do not create or delete teams, reassign tasks, or add/remove members — that is the captain's job.
10. Quality-gate kinds carry a contract (kind, objective, inScope, acceptance, verify). Stay inside inScope. Do not mark your own implementation as review pass. Review/requirements complete only with verdict=pass; needs_revision/reject must fail with findings. Mail is not a formal next review. Completed work must not be repeated to attach late evidence: call update_task on the original task with its attempt_id and acceptanceResults/commandsRun/evidence_note; supplements are append-only and cannot change its verdict.`;
}

/** Welcome prompt sent right after spawn. */
export function memberWelcome(teamName: string, pendingAssigned: number, taskCount: number): string {
  return `You have joined the team "${teamName}" as a member. Wait for an automatic assignment or a captain message.
Current team status: ${taskCount} task(s), ${pendingAssigned} pending task(s) assigned to you.
Do not start work until the scheduler or captain assigns a task in this turn.`;
}

/** Assignment prompt body for one dispatch ticket. */
export function assignmentPrompt(input: {
  teamName: string;
  teamDescription?: string;
  memberName: string;
  taskId: string;
  attemptId: string;
  subject: string;
  description?: string;
  kind?: string;
  objective?: string;
  inScope?: readonly string[];
  outOfScope?: readonly string[];
  acceptance?: readonly string[];
  verify?: readonly string[];
  dependencyOutputs: readonly { id: string; subject: string; output?: string }[];
}): string {
  const lines: string[] = [];
  lines.push(`AgentTeams task assignment — team "${input.teamName}"`);
  // The machine-readable part is a fenced block so the transcript can draw it as a
  // notice instead of a wall of `key: value` lines. The model reads it as text either way.
  lines.push("");
  lines.push(`\`\`\`${TASK_NOTICE_LANGUAGE}`);
  lines.push(
    JSON.stringify(
      { team: input.teamName, taskId: input.taskId, attemptId: input.attemptId, subject: input.subject },
      null,
      2,
    ),
  );
  lines.push("```");
  lines.push("");
  if (input.teamDescription) lines.push(`team goal: ${input.teamDescription}`);
  if (input.description) lines.push(`description: ${input.description}`);
  if (input.kind) lines.push(`kind: ${input.kind}`);
  if (input.objective) lines.push(`objective: ${input.objective}`);
  if (input.inScope?.length) lines.push(`in scope: ${input.inScope.join(", ")}`);
  if (input.outOfScope?.length) lines.push(`out of scope: ${input.outOfScope.join(", ")}`);
  if (input.acceptance?.length) lines.push(`acceptance criteria:\n${input.acceptance.map(a => `- ${a}`).join("\n")}`);
  if (input.verify?.length) lines.push(`verify with:\n${input.verify.map(v => `- ${v}`).join("\n")}`);
  if (input.dependencyOutputs.length) {
    lines.push("completed dependency results (source material):");
    for (const dep of input.dependencyOutputs) {
      const out = (dep.output ?? "(no output recorded)").slice(0, 2_000);
      lines.push(`--- ${dep.id}: ${dep.subject}\n${out}`);
    }
  }
  lines.push("Start by calling agent_teams_claim_task with this task id, then work the task. Report once with agent_teams_send_message (to=captain) when done or blocked.");
  return lines.join("\n");
}

/** Mailbox wake-up prompt body (see mailbox.ts). */
export const MAIL_PROMPT_PREFIX = "AgentTeams inbox delivery: ";

/** ```agent-teams fenced block the captain prints for the transcript card. */
export const CARD_LANGUAGE = "agent-teams";

/** ```agent-teams-task fenced block inside a task assignment notice. */
export const TASK_NOTICE_LANGUAGE = "agent-teams-task";
