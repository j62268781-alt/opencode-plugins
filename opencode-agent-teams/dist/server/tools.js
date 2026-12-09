import { findTeamByCaptain, findTeamByParticipant, newAttemptId, readMailbox, readTeam, withTeamLock, writeTeam, } from "./state.js";
import { deliverMail, mailNotice, mailMetadata, mailboxPrompt } from "./mailbox.js";
import { interruptMember, retireMember, revocationNotice, spawnMember, wakeMember, wakeSession } from "./members.js";
import { kickTeam, kickMember, dependencyOutputs, ownedOpenAttempt } from "./scheduler.js";
import { digestWorkspacePaths, isVerdictKind, repairFor, taskKindOf, validateCompletion } from "./quality-gates.js";
import { CAPTAIN_KEY, defaultGateTasks, isTerminal, sanitizeKey, unsatisfiedDependencies } from "./types.js";
// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function fail(message) {
    throw new Error(message);
}
async function requireCaptainTeam(rt, workspace, sessionID, inputTeamId) {
    if (inputTeamId) {
        const team = await readTeam(workspace, inputTeamId);
        if (!team)
            fail(`no team "${inputTeamId}"`);
        if (team.captainSessionId !== sessionID)
            fail(`session ${sessionID} is not the captain of team ${team.id}`);
        return team;
    }
    const team = await findTeamByCaptain(workspace, sessionID);
    if (!team)
        fail("this session is not leading a team; call agent_teams_create first");
    return team;
}
async function callerTeam(rt, workspace, sessionID, inputTeamId) {
    if (inputTeamId) {
        const team = await readTeam(workspace, inputTeamId);
        if (!team)
            fail(`no team "${inputTeamId}"`);
        const participant = team.members.some((m) => m.id === sessionID) || team.captainSessionId === sessionID;
        if (!participant)
            fail(`session ${sessionID} does not participate in team ${team.id}`);
        return team;
    }
    const team = (await findTeamByCaptain(workspace, sessionID)) ?? (await findTeamByParticipant(workspace, sessionID));
    if (!team)
        fail("this session does not participate in any team");
    return team;
}
async function memberOf(team, name) {
    const member = team.members.find((m) => m.name === name);
    if (!member)
        fail(`no member "${name}" in team ${team.id}`);
    return member;
}
async function callerMemberName(rt, sessionID) {
    const { isMemberSession } = await import("./members.js");
    const marker = await isMemberSession(rt, sessionID);
    return marker?.member;
}
function seedTasksFromGates(description) {
    return defaultGateTasks(description).map((t, i) => ({
        id: `t${i + 1}`,
        subject: t.subject,
        kind: t.kind,
        dependencies: t.dependencies,
        objective: t.objective,
        assignee: t.kind === "integration" ? CAPTAIN_KEY : undefined,
    }));
}
async function applyTaskInput(rt, workspace, team, raw, seq) {
    const now = Date.now();
    const task = {
        id: (typeof raw["id"] === "string" && raw["id"].trim()) || `t${seq + 1}`,
        subject: String(raw["subject"] ?? "").trim() || `Task ${seq + 1}`,
        description: typeof raw["description"] === "string" ? raw["description"] : undefined,
        status: "pending",
        dependencies: Array.isArray(raw["dependencies"]) ? raw["dependencies"].map(String) : [],
        assignee: typeof raw["assignee"] === "string" && raw["assignee"] !== CAPTAIN_KEY ? raw["assignee"] : raw["assignee"] === CAPTAIN_KEY ? CAPTAIN_KEY : undefined,
        kind: (typeof raw["kind"] === "string" ? raw["kind"] : undefined),
        objective: typeof raw["objective"] === "string" ? raw["objective"] : undefined,
        inScope: Array.isArray(raw["inScope"]) ? raw["inScope"].map(String) : undefined,
        outOfScope: Array.isArray(raw["outOfScope"]) ? raw["outOfScope"].map(String) : undefined,
        acceptance: Array.isArray(raw["acceptance"]) ? raw["acceptance"].map(String) : undefined,
        verify: Array.isArray(raw["verify"]) ? raw["verify"].map(String) : undefined,
        createdAt: now,
        updatedAt: now,
    };
    const ids = new Set(team.tasks.map((t) => t.id));
    if (ids.has(task.id))
        fail(`task id "${task.id}" already exists`);
    for (const dep of task.dependencies) {
        if (!ids.has(dep) && dep !== task.id)
            fail(`dependency "${dep}" does not exist (create dependencies before dependents)`);
    }
    if (task.assignee && task.assignee !== CAPTAIN_KEY && !team.members.some((m) => m.name === task.assignee)) {
        fail(`assignee "${task.assignee}" is not a member of this team`);
    }
    return task;
}
/** Flip a drafted team to running: spawn members, unlock the scheduler. Shared by create(automatic), approve and the panel RPC. */
export async function startTeam(rt, workspace, team) {
    team.phase = "running";
    team.planReviewState = undefined;
    team.approvedAt = Date.now();
    team.halted = false;
    await writeTeam(workspace, team);
    for (const member of team.members) {
        if (!member.id && member.status !== "removed")
            await spawnMember(rt, workspace, team, member);
    }
    await writeTeam(workspace, team);
    void kickTeam(rt, workspace, team.id).catch(() => undefined);
    await rt.rpcEvents?.emit("changed", { teamId: team.id, kind: "approved" });
}
async function settleTaskCompletion(rt, workspace, team, task, input) {
    const kind = taskKindOf(task);
    task.status = input.status;
    task.output = input.output ?? task.output;
    if (input.verdict)
        task.verdict = input.verdict;
    if (input.findings)
        task.findings = input.findings;
    task.updatedAt = Date.now();
    if (input.status === "completed" && task.changedPaths?.length) {
        task.reviewedArtifacts = await digestWorkspacePaths(workspace.directory, task);
    }
    // Auto-repair loop: a failed gate spawns a repair task, then a re-run of the gate
    // (round+1) after the repair; downstream tasks are re-pointed to the re-run because a
    // failed task never reaches `completed` (ported rule from dsh-agent-teams issue #175A).
    if (input.status === "failed" && (input.findings?.length || kind === "verification" || kind === "implementation")) {
        const maxRepairs = team.reviewPolicy?.maxRepairAttempts ?? rt.options.maxRepairAttempts;
        const repair = repairFor(team, task, maxRepairs);
        if (repair) {
            team.taskSeq += 1;
            const repairTask = await applyTaskInput(rt, workspace, team, {
                subject: repair.subject, kind: repair.kind, dependencies: repair.dependencies,
                objective: repair.objective, inScope: repair.inScope, acceptance: repair.acceptance,
            }, team.taskSeq - 1);
            repairTask.findingSourceTaskIds = repair.findingSourceTaskIds;
            repairTask.round = repair.round;
            team.tasks.push(repairTask);
            let redirect = repairTask.id;
            if (isVerdictKind(kind) || kind === "verification") {
                team.taskSeq += 1;
                const rerun = await applyTaskInput(rt, workspace, team, {
                    subject: `${task.subject} (round ${(task.round ?? 1) + 1})`,
                    kind,
                    dependencies: [repairTask.id],
                    objective: task.objective,
                    inScope: task.inScope,
                    outOfScope: task.outOfScope,
                    acceptance: task.acceptance,
                    verify: task.verify,
                }, team.taskSeq - 1);
                rerun.round = (task.round ?? 1) + 1;
                rerun.findingSourceTaskIds = [task.id];
                team.tasks.push(rerun);
                redirect = rerun.id;
            }
            for (const other of team.tasks) {
                if (other.status === "pending" && other.dependencies.includes(task.id)) {
                    other.dependencies = other.dependencies.map((d) => (d === task.id ? redirect : d));
                }
            }
        }
        else if (!team.escalated) {
            team.escalated = true;
        }
    }
}
const teamIdProp = { teamId: { type: "string", description: "Team id; defaults to the caller's team" } };
export function buildTools(rt, workspace) {
    const tools = [];
    // -- captain: create -------------------------------------------------------
    tools.push({
        name: "agent_teams_create",
        description: "Create a team and become its captain, then assign work: call this once with the full roster and task DAG. approval=automatic (default) starts immediately — members spawn and the scheduler hands out ready tasks. approval=required leaves a staged draft for the user to review and approve first. One active team per captain session.",
        input: {
            type: "object",
            properties: {
                name: { type: "string", description: "Team name" },
                description: { type: "string", description: "Team goal / purpose" },
                approval: { type: "string", enum: ["automatic", "required"], description: "automatic (default): start and dispatch in this turn; required: stage the plan for user review" },
                members: { type: "array", items: { type: "object", properties: { name: { type: "string" }, role: { type: "string" }, model: { type: "string" }, executionPrompt: { type: "string" } }, required: ["name"] } },
                tasks: { type: "array", items: { type: "object", properties: { id: { type: "string" }, subject: { type: "string" }, description: { type: "string" }, dependencies: { type: "array", items: { type: "string" } }, assignee: { type: "string" }, kind: { type: "string" }, objective: { type: "string" }, inScope: { type: "array", items: { type: "string" } }, acceptance: { type: "array", items: { type: "string" } }, verify: { type: "array", items: { type: "string" } } }, required: ["subject"] } },
                withQualityGates: { type: "boolean", description: "Seed the default gate chain when no explicit tasks are given (default true)" },
            },
            required: ["name", "description", "members"],
            additionalProperties: false,
        },
        async execute(input, context) {
            if (!context.sessionID)
                fail("no session context");
            const existing = await findTeamByCaptain(workspace, context.sessionID);
            if (existing)
                fail(`this session already leads team "${existing.id}" (${existing.name}); end it with agent_teams_delete first`);
            const members = Array.isArray(input["members"]) ? input["members"] : fail("members array required");
            if (!members.length)
                fail("at least one member is required");
            if (members.length > rt.options.maxMembers)
                fail(`maxMembers is ${rt.options.maxMembers}`);
            const names = new Set();
            for (const m of members) {
                const key = sanitizeKey(m.name);
                if (names.has(key))
                    fail(`duplicate member name "${m.name}"`);
                names.add(key);
            }
            // Reuse a name whose earlier team was archived (history stays on disk): demo → demo-2 → demo-3.
            const base = sanitizeKey(String(input["name"]));
            let teamId = base;
            for (let n = 2; await readTeam(workspace, teamId); n++)
                teamId = `${base}-${n}`;
            const explicitTasks = Array.isArray(input["tasks"]) ? input["tasks"] : undefined;
            const useGates = (input["withQualityGates"] ?? rt.options.qualityGates) !== false;
            const team = {
                name: String(input["name"]),
                id: teamId,
                description: String(input["description"] ?? ""),
                captainSessionId: context.sessionID,
                createdAt: Date.now(),
                members: [],
                tasks: [],
                taskSeq: 0,
                phase: "staged",
                planReviewState: "awaiting_review",
                reviewPolicy: { maxRepairAttempts: rt.options.maxRepairAttempts },
            };
            team.profile = { name: "default", executionPrompt: undefined, reviewPolicy: team.reviewPolicy };
            // Draft members (not spawned until approve).
            for (const m of members) {
                team.members.push({
                    id: "", name: sanitizeKey(m.name), role: m.role, model: m.model ?? (rt.options.memberModel || undefined),
                    executionPrompt: m.executionPrompt, joinedAt: Date.now(), status: "idle",
                });
            }
            if (explicitTasks?.length) {
                for (const raw of explicitTasks) {
                    team.taskSeq += 1;
                    team.tasks.push(await applyTaskInput(rt, workspace, team, raw, team.taskSeq - 1));
                }
            }
            else if (useGates) {
                for (const seed of seedTasksFromGates(String(input["description"] ?? ""))) {
                    team.taskSeq += 1;
                    const task = await applyTaskInput(rt, workspace, team, { ...seed, assignee: seed.assignee }, team.taskSeq - 1);
                    team.tasks.push(task);
                }
            }
            await writeTeam(workspace, team);
            await rt.rpcEvents?.emit("changed", { teamId, kind: "created" });
            const approval = input["approval"] === "required" ? "required" : input["approval"] === "automatic" ? "automatic" : rt.options.approval;
            const plan = team.tasks.map((t) => ({ id: t.id, subject: t.subject, dependencies: t.dependencies, assignee: t.assignee, kind: t.kind }));
            if (approval === "required") {
                return {
                    teamId,
                    phase: team.phase,
                    message: "Team draft created (staged). Present the plan to the user for approval; run agent_teams_approve after the user confirms. The panel can also approve.",
                    members: team.members.map((m) => ({ name: m.name, role: m.role, model: m.model })),
                    tasks: plan,
                };
            }
            await startTeam(rt, workspace, team);
            return {
                teamId,
                phase: team.phase,
                message: "Team created and running: members are spawned and the scheduler dispatches ready tasks to idle members. Monitor with agent_teams_status; do not approve again or recreate the roster.",
                members: team.members.map((m) => ({ name: m.name, role: m.role, model: m.model, sessionID: m.id, spawnError: m.spawnError })),
                tasks: plan,
            };
        },
    });
    // -- captain: approve ------------------------------------------------------
    tools.push({
        name: "agent_teams_approve",
        description: "Approve the staged plan and start execution: spawns member sessions, unlocks the scheduler.",
        input: { type: "object", properties: { ...teamIdProp }, required: [], additionalProperties: false },
        async execute(input, context) {
            if (!context.sessionID)
                fail("no session context");
            const team = await requireCaptainTeam(rt, workspace, context.sessionID, input["teamId"]);
            if (team.phase === "running")
                return { ok: true, message: "team already running" };
            await startTeam(rt, workspace, team);
            return {
                ok: true,
                message: "Team approved. The scheduler dispatches ready tasks to idle members automatically; monitor with agent_teams_status.",
                spawned: team.members.filter((m) => m.id).map((m) => ({ name: m.name, sessionID: m.id, spawnError: m.spawnError })),
            };
        },
    });
    // -- captain: edit_plan ----------------------------------------------------
    tools.push({
        name: "agent_teams_edit_plan",
        description: "Edit the staged draft: add members, replace the task list, or update the description. Staged phase only.",
        input: {
            type: "object",
            properties: {
                ...teamIdProp,
                description: { type: "string" },
                addMembers: { type: "array", items: { type: "object", properties: { name: { type: "string" }, role: { type: "string" }, model: { type: "string" }, executionPrompt: { type: "string" } }, required: ["name"] } },
                removeMembers: { type: "array", items: { type: "string" } },
                setTasks: { type: "array", items: { type: "object", properties: { id: { type: "string" }, subject: { type: "string" }, description: { type: "string" }, dependencies: { type: "array", items: { type: "string" } }, assignee: { type: "string" }, kind: { type: "string" }, objective: { type: "string" }, inScope: { type: "array", items: { type: "string" } }, acceptance: { type: "array", items: { type: "string" } }, verify: { type: "array", items: { type: "string" } } }, required: ["subject"] }, description: "Replaces the whole task list" },
            },
            required: [],
            additionalProperties: false,
        },
        async execute(input, context) {
            if (!context.sessionID)
                fail("no session context");
            const team = await requireCaptainTeam(rt, workspace, context.sessionID, input["teamId"]);
            if (team.phase !== "staged")
                fail("edit_plan works on the staged draft only; use create_task/amend/reassign on a running team");
            if (typeof input["description"] === "string")
                team.description = input["description"];
            const add = Array.isArray(input["addMembers"]) ? input["addMembers"] : [];
            for (const m of add) {
                const key = sanitizeKey(m.name);
                if (team.members.some((x) => x.name === key))
                    fail(`member "${key}" already exists`);
                team.members.push({ id: "", name: key, role: m.role, model: m.model ?? (rt.options.memberModel || undefined), executionPrompt: m.executionPrompt, joinedAt: Date.now(), status: "idle" });
            }
            const remove = Array.isArray(input["removeMembers"]) ? input["removeMembers"] : [];
            team.members = team.members.filter((m) => !remove.includes(m.name));
            if (Array.isArray(input["setTasks"])) {
                team.tasks = [];
                team.taskSeq = 0;
                for (const raw of input["setTasks"]) {
                    team.taskSeq += 1;
                    team.tasks.push(await applyTaskInput(rt, workspace, team, raw, team.taskSeq - 1));
                }
            }
            await writeTeam(workspace, team);
            await rt.rpcEvents?.emit("changed", { teamId: team.id, kind: "plan-edited" });
            return { ok: true, members: team.members.map((m) => m.name), tasks: team.tasks.map((t) => ({ id: t.id, subject: t.subject, dependencies: t.dependencies })) };
        },
    });
    // -- captain: add_member ---------------------------------------------------
    tools.push({
        name: "agent_teams_add_member",
        description: "Add a member. On a running team the member session is spawned immediately.",
        input: {
            type: "object",
            properties: { ...teamIdProp, name: { type: "string" }, role: { type: "string" }, model: { type: "string" }, executionPrompt: { type: "string" } },
            required: ["name"],
            additionalProperties: false,
        },
        async execute(input, context) {
            if (!context.sessionID)
                fail("no session context");
            const team = await requireCaptainTeam(rt, workspace, context.sessionID, input["teamId"]);
            const name = sanitizeKey(String(input["name"]));
            if (team.members.length >= rt.options.maxMembers)
                fail(`maxMembers is ${rt.options.maxMembers}`);
            if (team.members.some((m) => m.name === name))
                fail(`member "${name}" already exists`);
            const member = {
                id: "", name, role: input["role"],
                model: input["model"] ?? (rt.options.memberModel || undefined),
                executionPrompt: input["executionPrompt"],
                joinedAt: Date.now(), status: "idle",
            };
            team.members.push(member);
            await writeTeam(workspace, team);
            if (team.phase === "running") {
                await spawnMember(rt, workspace, team, member);
                await writeTeam(workspace, team);
                await kickMember(rt, workspace, team.id, name);
            }
            await rt.rpcEvents?.emit("changed", { teamId: team.id, kind: `member-added:${name}` });
            return { ok: true, member: { name, sessionID: member.id, spawnError: member.spawnError } };
        },
    });
    // -- captain: remove_member ------------------------------------------------
    tools.push({
        name: "agent_teams_remove_member",
        description: "Safely remove a member: stops its run, revokes its open attempts back to pending, marks it removed.",
        input: { type: "object", properties: { ...teamIdProp, name: { type: "string" }, reason: { type: "string" } }, required: ["name"], additionalProperties: false },
        async execute(input, context) {
            if (!context.sessionID)
                fail("no session context");
            const team = await requireCaptainTeam(rt, workspace, context.sessionID, input["teamId"]);
            const member = await memberOf(team, sanitizeKey(String(input["name"])));
            if (member.status === "removed")
                return { ok: true, message: "already removed" };
            await retireMember(rt, workspace, team, member);
            await writeTeam(workspace, team);
            void kickTeam(rt, workspace, team.id).catch(() => undefined);
            await rt.rpcEvents?.emit("changed", { teamId: team.id, kind: `member-removed:${member.name}` });
            return { ok: true, revokedTasks: team.tasks.filter((t) => t.assignee === undefined && t.status === "pending").map((t) => t.id) };
        },
    });
    // -- captain: create_task --------------------------------------------------
    tools.push({
        name: "agent_teams_create_task",
        description: "Append a task to the running team's DAG. Dependencies must already exist and be unmet-free at graph level.",
        input: {
            type: "object",
            properties: {
                ...teamIdProp, subject: { type: "string" }, description: { type: "string" },
                dependencies: { type: "array", items: { type: "string" } }, assignee: { type: "string" },
                kind: { type: "string", description: "requirements|implementation|verification|review|repair|integration|work" },
                objective: { type: "string" }, inScope: { type: "array", items: { type: "string" } },
                outOfScope: { type: "array", items: { type: "string" } }, acceptance: { type: "array", items: { type: "string" } },
                verify: { type: "array", items: { type: "string" } },
            },
            required: ["subject"],
            additionalProperties: false,
        },
        async execute(input, context) {
            if (!context.sessionID)
                fail("no session context");
            const team = await requireCaptainTeam(rt, workspace, context.sessionID, input["teamId"]);
            if (team.phase !== "running")
                fail("team is staged; use agent_teams_edit_plan");
            team.taskSeq += 1;
            const task = await applyTaskInput(rt, workspace, team, input, team.taskSeq - 1);
            team.tasks.push(task);
            await writeTeam(workspace, team);
            void kickTeam(rt, workspace, team.id).catch(() => undefined);
            await rt.rpcEvents?.emit("changed", { teamId: team.id, kind: `task-added:${task.id}` });
            return { ok: true, taskId: task.id, unmetDependencies: unsatisfiedDependencies(team.tasks, task) };
        },
    });
    // -- captain: reassign_task ------------------------------------------------
    tools.push({
        name: "agent_teams_reassign_task",
        description: "Reassign (or take over) a claimed/in_progress task: revokes the old attempt_id, stops the old owner, then dispatches the new one.",
        input: { type: "object", properties: { ...teamIdProp, taskId: { type: "string" }, to: { type: "string", description: "Target member name; omit to take over as captain" }, reason: { type: "string" } }, required: ["taskId"], additionalProperties: false },
        async execute(input, context) {
            if (!context.sessionID)
                fail("no session context");
            const team = await requireCaptainTeam(rt, workspace, context.sessionID, input["teamId"]);
            const task = team.tasks.find((t) => t.id === input["taskId"]);
            if (!task)
                fail(`no task "${input["taskId"]}"`);
            if (isTerminal(task.status))
                fail(`task ${task.id} is ${task.status}; nothing to reassign`);
            const to = input["to"] === undefined || input["to"] === CAPTAIN_KEY ? CAPTAIN_KEY : sanitizeKey(String(input["to"]));
            if (to !== CAPTAIN_KEY && !team.members.some((m) => m.name === to))
                fail(`no member "${to}"`);
            // Revoke the old attempt and quiesce the old owner.
            const oldAssignee = task.assignee;
            task.attempt = (task.attempt ?? 0) + 1;
            task.attemptId = undefined;
            task.reassigning = true;
            task.status = oldAssignee === CAPTAIN_KEY ? "pending" : task.status;
            task.assignee = to === CAPTAIN_KEY ? CAPTAIN_KEY : undefined;
            task.updatedAt = Date.now();
            await writeTeam(workspace, team);
            if (oldAssignee && oldAssignee !== CAPTAIN_KEY) {
                const old = await memberOf(team, oldAssignee);
                if (old.id) {
                    await interruptMember(rt, old);
                    if (to !== CAPTAIN_KEY)
                        await wakeMember(rt, old, `AgentTeams: your attempt on task ${task.id} was revoked by the captain (${input["reason"] ?? "reassigned"}). Stop touching that task and wait for new work.`, "steer", undefined, revocationNotice({ teamId: team.id, taskId: task.id }));
                }
            }
            task.reassigning = false;
            await writeTeam(workspace, team);
            if (to !== CAPTAIN_KEY)
                void kickMember(rt, workspace, team.id, to).catch(() => undefined);
            else
                void kickTeam(rt, workspace, team.id).catch(() => undefined);
            await rt.rpcEvents?.emit("changed", { teamId: team.id, kind: `reassign:${task.id}` });
            return { ok: true, taskId: task.id, assignee: to, revokedAttemptInvalidated: true };
        },
    });
    // -- member: claim_task ----------------------------------------------------
    tools.push({
        name: "agent_teams_claim_task",
        description: "Claim one ready task for the caller (member or captain). Returns the attempt_id required by update_task.",
        input: { type: "object", properties: { ...teamIdProp, taskId: { type: "string" } }, required: ["taskId"], additionalProperties: false },
        async execute(input, context) {
            if (!context.sessionID)
                fail("no session context");
            const team = await callerTeam(rt, workspace, context.sessionID, input["teamId"]);
            const memberName = (await callerMemberName(rt, context.sessionID)) ?? CAPTAIN_KEY;
            if (team.phase !== "running" || team.halted)
                fail("team is not running");
            return withTeamLock(`team:${workspace.root}:${team.id}`, async () => {
                const fresh = await readTeam(workspace, team.id);
                if (!fresh)
                    fail("team vanished");
                const task = fresh.tasks.find((t) => t.id === input["taskId"]);
                if (!task)
                    fail(`no task "${input["taskId"]}"`);
                if (task.status !== "pending")
                    fail(`task ${task.id} is ${task.status}, not claimable`);
                if (task.reassigning)
                    fail(`task ${task.id} is being reassigned; wait`);
                if (task.assignee !== undefined && task.assignee !== memberName)
                    fail(`task ${task.id} is assigned to ${task.assignee}`);
                const unmet = unsatisfiedDependencies(fresh.tasks, task);
                if (unmet.length)
                    fail(`dependencies not completed: ${unmet.join(", ")}`);
                const mine = ownedOpenAttempt(fresh, memberName);
                if (mine)
                    fail(`you already own open attempt on task ${mine.id}; finish it first`);
                const attempt = (task.attempt ?? 0) + 1;
                task.attempt = attempt;
                task.attemptId = newAttemptId(team.id, task.id, attempt);
                task.assignee = memberName;
                task.status = "claimed";
                task.updatedAt = Date.now();
                if (memberName !== CAPTAIN_KEY) {
                    const member = fresh.members.find((m) => m.name === memberName);
                    if (member)
                        member.status = "working";
                }
                await writeTeam(workspace, fresh);
                await rt.rpcEvents?.emit("changed", { teamId: team.id, kind: `claim:${task.id}` });
                return { ok: true, taskId: task.id, attempt_id: task.attemptId, status: task.status, subject: task.subject, kind: task.kind ?? "work" };
            });
        },
    });
    // -- member: update_task ---------------------------------------------------
    tools.push({
        name: "agent_teams_update_task",
        description: "Update a claimed task: mark in_progress, then completed/failed with output, verdict and findings. attempt_id is mandatory and fenced.",
        input: {
            type: "object",
            properties: {
                ...teamIdProp, taskId: { type: "string" }, attemptId: { type: "string" },
                status: { type: "string", description: "in_progress|completed|failed" },
                output: { type: "string" },
                verdict: { type: "string", description: "pass|needs_revision|reject (review/requirements)" },
                findings: { type: "array", items: { type: "object", properties: { id: { type: "string" }, severity: { type: "string" }, file: { type: "string" }, line: { type: "number" }, problem: { type: "string" }, requiredFix: { type: "string" } }, required: ["id", "severity", "problem", "requiredFix"] } },
                acceptanceResults: { type: "array", items: { type: "object", properties: { criterion: { type: "string" }, status: { type: "string" }, evidence: { type: "string" } }, required: ["criterion", "status"] } },
                commandsRun: { type: "array", items: { type: "object", properties: { command: { type: "string" }, status: { type: "string" }, exitCode: { type: "number" }, evidence: { type: "string" } }, required: ["command", "status"] } },
                changedPaths: { type: "array", items: { type: "string" } },
                evidenceNote: { type: "string" },
            },
            required: ["taskId", "attemptId"],
            additionalProperties: false,
        },
        async execute(input, context) {
            if (!context.sessionID)
                fail("no session context");
            const team = await callerTeam(rt, workspace, context.sessionID, input["teamId"]);
            const memberName = (await callerMemberName(rt, context.sessionID)) ?? CAPTAIN_KEY;
            return withTeamLock(`team:${workspace.root}:${team.id}`, async () => {
                const fresh = await readTeam(workspace, team.id);
                if (!fresh)
                    fail("team vanished");
                const task = fresh.tasks.find((t) => t.id === input["taskId"]);
                if (!task)
                    fail(`no task "${input["taskId"]}"`);
                if (task.assignee !== memberName)
                    fail(`task ${task.id} belongs to ${task.assignee ?? "nobody"}`);
                if (!task.attemptId || task.attemptId !== input["attemptId"])
                    fail("stale attempt: the captain reassigned or took over this task; stop touching it and wait for new work");
                const status = input["status"] ?? "in_progress";
                if (!["in_progress", "completed", "failed"].includes(status))
                    fail(`invalid status "${status}"`);
                if (task.status === "claimed" && status === "completed")
                    fail("claimed cannot jump to completed; mark in_progress first");
                if (isTerminal(task.status))
                    fail(`task ${task.id} is already ${task.status}`);
                if (status === "in_progress") {
                    task.status = "in_progress";
                    task.updatedAt = Date.now();
                    await writeTeam(workspace, fresh);
                    await rt.rpcEvents?.emit("changed", { teamId: team.id, kind: `progress:${task.id}` });
                    return { ok: true, taskId: task.id, status: task.status };
                }
                const invalid = validateCompletion(task, { status, verdict: input["verdict"], findings: input["findings"], output: input["output"] });
                if (invalid)
                    fail(invalid);
                if (Array.isArray(input["acceptanceResults"]))
                    task.acceptanceResults = input["acceptanceResults"];
                if (Array.isArray(input["commandsRun"]))
                    task.commandsRun = input["commandsRun"];
                if (Array.isArray(input["changedPaths"]))
                    task.changedPaths = input["changedPaths"].map(String);
                if (typeof input["evidenceNote"] === "string") {
                    task.output = `${input["output"] ?? task.output ?? ""}\n\nEvidence: ${input["evidenceNote"]}`.trim();
                }
                await settleTaskCompletion(rt, workspace, fresh, task, { status, output: input["output"], verdict: input["verdict"], findings: input["findings"] });
                if (memberName !== CAPTAIN_KEY) {
                    const member = fresh.members.find((m) => m.name === memberName);
                    if (member)
                        member.status = "idle";
                }
                await writeTeam(workspace, fresh);
                void kickTeam(rt, workspace, team.id).catch(() => undefined);
                await rt.rpcEvents?.emit("changed", { teamId: team.id, kind: `update:${task.id}:${status}` });
                const spawnedRepair = fresh.tasks.filter((t) => t.findingSourceTaskIds?.includes(task.id)).map((t) => t.id);
                return { ok: true, taskId: task.id, status: task.status, verdict: task.verdict, autoSpawnedRepairs: spawnedRepair, escalated: fresh.escalated ?? false };
            });
        },
    });
    // -- member: send_message --------------------------------------------------
    tools.push({
        name: "agent_teams_send_message",
        description: "Send a message to the captain (to=captain) or a teammate; lands in their mailbox and wakes them directly.",
        input: {
            type: "object",
            properties: {
                ...teamIdProp, to: { type: "string", description: "captain or teammate name" }, content: { type: "string" },
                taskId: { type: "string" }, attemptId: { type: "string" },
                sourceTaskId: { type: "string" }, sourceAttemptId: { type: "string" },
            },
            required: ["to", "content"],
            additionalProperties: false,
        },
        async execute(input, context) {
            if (!context.sessionID)
                fail("no session context");
            const team = await callerTeam(rt, workspace, context.sessionID, input["teamId"]);
            const from = (await callerMemberName(rt, context.sessionID)) ?? CAPTAIN_KEY;
            const to = input["to"] === CAPTAIN_KEY ? CAPTAIN_KEY : sanitizeKey(String(input["to"]));
            if (to !== CAPTAIN_KEY && !team.members.some((m) => m.name === to))
                fail(`no member "${to}"`);
            const message = await deliverMail(workspace, team.id, {
                from,
                to,
                content: String(input["content"]),
                taskId: input["taskId"],
                attemptId: input["attemptId"],
                sourceTaskId: input["sourceTaskId"],
                sourceAttemptId: input["sourceAttemptId"],
            });
            await rt.rpcEvents?.emit("changed", { teamId: team.id, kind: `mail:${from}->${to}` });
            // Wake the recipient (captain included — the captain sees mail at its next step).
            let delivered = true;
            const notice = { description: mailNotice(message, to), metadata: mailMetadata(message, team.id) };
            if (to === CAPTAIN_KEY) {
                delivered = await wakeSession(rt, team.captainSessionId, mailboxPrompt(team.id, CAPTAIN_KEY, [message]), "steer", `msg_at_${team.id}_${message.id}`, notice);
            }
            else {
                const recipient = await memberOf(team, to);
                delivered = await wakeMember(rt, recipient, mailboxPrompt(team.id, to, [message]), "steer", `msg_at_${team.id}_${message.id}`, notice);
            }
            if (delivered) {
                const { markRead } = await import("./mailbox.js");
                await markRead(workspace, team.id, to, [message.id]);
            }
            return { ok: true, messageId: message.id, delivered, to };
        },
    });
    // -- member: status --------------------------------------------------------
    tools.push({
        name: "agent_teams_status",
        description: "Compact JSON snapshot of the team: members, task DAG with attempts, pending mail counts.",
        input: { type: "object", properties: { ...teamIdProp, full: { type: "boolean", description: "Include task outputs" } }, required: [], additionalProperties: false },
        async execute(input, context) {
            if (!context.sessionID)
                fail("no session context");
            const team = await callerTeam(rt, workspace, context.sessionID, input["teamId"]);
            const caller = (await callerMemberName(rt, context.sessionID)) ?? CAPTAIN_KEY;
            const full = input["full"] === true;
            const mail = await readMailbox(workspace, team.id, caller);
            return {
                teamId: team.id,
                name: team.name,
                phase: team.phase,
                halted: team.halted ?? false,
                escalated: team.escalated ?? false,
                memberAgent: rt.options.memberAgent || "auto",
                ...(rt.memberAgentHint ? { memberAgentHint: rt.memberAgentHint } : {}),
                members: team.members.map((m) => ({ name: m.name, role: m.role, status: m.status, model: m.model, spawnError: m.spawnError })),
                tasks: team.tasks.map((t) => ({
                    id: t.id, subject: t.subject, status: t.status, assignee: t.assignee, dependencies: t.dependencies,
                    kind: t.kind, attempt: t.attempt, verdict: t.verdict, findings: t.findings?.map((f) => ({ id: f.id, severity: f.severity, problem: f.problem })),
                    ...(full ? { output: t.output, acceptance: t.acceptance } : {}),
                })),
                myMail: { unread: mail.filter((m) => m.readAt === undefined && m.discardedAt === undefined).length },
                dependencyOutputs: caller !== CAPTAIN_KEY ? dependencyOutputs(team, caller) : undefined,
            };
        },
    });
    // -- captain: amend_task ---------------------------------------------------
    tools.push({
        name: "agent_teams_amend_task",
        description: "Captain-only contract amendment on a quality-gate task: rewrite objective/inScope/acceptance/verify with a recorded reason. Invalidates the current attempt.",
        input: {
            type: "object",
            properties: {
                ...teamIdProp, taskId: { type: "string" }, reason: { type: "string" },
                objective: { type: "string" }, inScope: { type: "array", items: { type: "string" } },
                outOfScope: { type: "array", items: { type: "string" } }, acceptance: { type: "array", items: { type: "string" } },
                verify: { type: "array", items: { type: "string" } },
            },
            required: ["taskId", "reason"],
            additionalProperties: false,
        },
        async execute(input, context) {
            if (!context.sessionID)
                fail("no session context");
            const team = await requireCaptainTeam(rt, workspace, context.sessionID, input["teamId"]);
            const task = team.tasks.find((t) => t.id === input["taskId"]);
            if (!task)
                fail(`no task "${input["taskId"]}"`);
            if (isTerminal(task.status))
                fail(`task ${task.id} is ${task.status}; amend does not reopen terminal tasks`);
            const fields = ["objective", "inScope", "outOfScope", "acceptance", "verify"].filter((f) => input[f] !== undefined);
            if (!fields.length)
                fail("amend needs at least one contract field");
            if (typeof input["objective"] === "string")
                task.objective = input["objective"];
            if (Array.isArray(input["inScope"]))
                task.inScope = input["inScope"].map(String);
            if (Array.isArray(input["outOfScope"]))
                task.outOfScope = input["outOfScope"].map(String);
            if (Array.isArray(input["acceptance"]))
                task.acceptance = input["acceptance"].map(String);
            if (Array.isArray(input["verify"]))
                task.verify = input["verify"].map(String);
            task.attempt = (task.attempt ?? 0) + 1;
            task.attemptId = undefined;
            if (task.status === "claimed" || task.status === "in_progress")
                task.status = "pending";
            task.updatedAt = Date.now();
            task.description = `${task.description ?? ""}\n[captain amendment ${new Date().toISOString()}: ${input["reason"]} (fields: ${fields.join(", ")})]`.trim();
            await writeTeam(workspace, team);
            void kickTeam(rt, workspace, team.id).catch(() => undefined);
            await rt.rpcEvents?.emit("changed", { teamId: team.id, kind: `amend:${task.id}` });
            return { ok: true, taskId: task.id, amendedFields: fields, attemptInvalidated: true };
        },
    });
    // -- captain: resume -------------------------------------------------------
    tools.push({
        name: "agent_teams_resume",
        description: "Resume a halted team: unhalt, retry stranded attempts (rotates them once), re-kick the scheduler.",
        input: { type: "object", properties: { ...teamIdProp }, required: [], additionalProperties: false },
        async execute(input, context) {
            if (!context.sessionID)
                fail("no session context");
            const team = await requireCaptainTeam(rt, workspace, context.sessionID, input["teamId"]);
            team.halted = false;
            team.haltedAt = undefined;
            let retried = 0;
            for (const task of team.tasks) {
                if ((task.status === "claimed" || task.status === "in_progress")) {
                    task.attempt = (task.attempt ?? 0) + 1;
                    task.attemptId = undefined;
                    task.status = "pending";
                    task.updatedAt = Date.now();
                    retried += 1;
                }
            }
            await writeTeam(workspace, team);
            void kickTeam(rt, workspace, team.id).catch(() => undefined);
            await rt.rpcEvents?.emit("changed", { teamId: team.id, kind: "resumed" });
            return { ok: true, retriedTasks: retried };
        },
    });
    // -- captain: delete -------------------------------------------------------
    tools.push({
        name: "agent_teams_delete",
        description: "End the team: stop every member run, archive the record on disk (history is kept), free the captain session for a new team.",
        input: { type: "object", properties: { ...teamIdProp, keepMembers: { type: "boolean", description: "Keep member sessions alive for a future resume (default false: stop them)" } }, required: [], additionalProperties: false },
        async execute(input, context) {
            if (!context.sessionID)
                fail("no session context");
            const team = await requireCaptainTeam(rt, workspace, context.sessionID, input["teamId"]);
            if (input["keepMembers"] !== true) {
                for (const member of team.members) {
                    if (member.id && member.status !== "removed")
                        await interruptMember(rt, member);
                }
            }
            team.archivedAt = Date.now();
            team.halted = true;
            await writeTeam(workspace, team);
            await rt.rpcEvents?.emit("changed", { teamId: team.id, kind: "archived" });
            return { ok: true, teamId: team.id, archived: true };
        },
    });
    return tools;
}
/** Captain/role tool split for the context-hook filter. */
export const MEMBER_TOOL_NAMES = ["agent_teams_claim_task", "agent_teams_update_task", "agent_teams_send_message", "agent_teams_status"];
