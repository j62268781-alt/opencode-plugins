/** Minimal i18n (zh/en) — replaces the DSH host locale service. */
const STRINGS = {
  en: {
    "panel.title": "AgentTeams",
    "panel.views": "Team views",
    "panel.overview": "Team",
    "panel.dag": "DAG",
    "panel.mail": "Mail",
    "panel.connecting": "Connecting to the plugin…",
    "panel.empty": "No active team. Start one from a session: ask the captain to use AgentTeams.",
    "panel.disconnected": "Server unreachable — retrying…",
    "command.open": "Open the AgentTeams panel",
    "status.staged": "staged (awaiting approval)",
    "status.running": "running",
    "status.halted": "halted",
    "approve": "Approve & Run",
    "progress": "{done}/{total} tasks done",
    "members": "Members",
    "tasks": "Tasks",
    "member.idle": "idle",
    "member.working": "working",
    "member.removed": "removed",
    "member.unknown": "unknown",
    "task.pending": "pending",
    "task.claimed": "claimed",
    "task.in_progress": "in progress",
    "task.completed": "completed",
    "task.failed": "failed",
    "task.cancelled": "cancelled",
    "task.unknown": "unknown",
    "assign.title": "Task assignment",
    "assign.attempt": "attempt",
    "task.expand": "Show more",
    "task.collapse": "Show less",
    "task.expandFor": "Show more: {subject}",
    "task.collapseFor": "Show less: {subject}",
    "mail.empty": "No mailbox traffic yet.",
    "mail.latest": "Recent mailbox traffic",
  },
  zh: {
    "panel.title": "智能团队",
    "panel.views": "团队视图",
    "panel.overview": "团队",
    "panel.dag": "任务图",
    "panel.mail": "邮箱",
    "panel.connecting": "正在连接插件…",
    "panel.empty": "暂无活动团队。在会话里让队长调用 agent_teams_create 建队即可。",
    "panel.disconnected": "服务不可达——正在重试…",
    "command.open": "打开智能团队面板",
    "status.staged": "草案（待批准）",
    "status.running": "运行中",
    "status.halted": "已暂停",
    "approve": "批准并执行",
    "progress": "已完成 {done}/{total} 项任务",
    "members": "成员",
    "tasks": "任务",
    "member.idle": "空闲",
    "member.working": "工作中",
    "member.removed": "已移出",
    "member.unknown": "未知",
    "task.pending": "待办",
    "task.claimed": "已认领",
    "task.in_progress": "进行中",
    "task.completed": "已完成",
    "task.failed": "失败",
    "task.cancelled": "已取消",
    "task.unknown": "未知",
    "assign.title": "任务派发",
    "assign.attempt": "轮次",
    "task.expand": "展开",
    "task.collapse": "收起",
    "task.expandFor": "展开：{subject}",
    "task.collapseFor": "收起：{subject}",
    "mail.empty": "暂无邮箱动态。",
    "mail.latest": "近期邮箱动态",
  },
} as const;

export type LocaleKey = keyof typeof STRINGS["en"];
export type Translator = (key: LocaleKey, vars?: Record<string, string | number>) => string;

/** Backend member statuses (see server/types.ts MemberStatus) → label keys. */
const MEMBER_STATUS_KEY: Record<string, LocaleKey> = {
  idle: "member.idle",
  working: "member.working",
  removed: "member.removed",
};

/** Any value a backend may add later degrades to the "unknown" label instead of a raw token. */
export function memberStatusKey(status: string | undefined): LocaleKey {
  const key = status === undefined ? undefined : MEMBER_STATUS_KEY[status];
  return key ?? "member.unknown";
}

/** Task statuses (server/types.ts TaskStatus) → label keys, with the same unknown fallback. */
const TASK_STATUS_KEY: Record<string, LocaleKey> = {
  pending: "task.pending",
  claimed: "task.claimed",
  in_progress: "task.in_progress",
  completed: "task.completed",
  failed: "task.failed",
  cancelled: "task.cancelled",
};

export function taskStatusKey(status: string | undefined): LocaleKey {
  const key = status === undefined ? undefined : TASK_STATUS_KEY[status];
  return key ?? "task.unknown";
}

export function createT(locale: string | undefined): Translator {
  const table = STRINGS[(locale ?? "").toLowerCase().startsWith("zh") ? "zh" : "en"];
  return (key, vars) => {
    // A locale table missing a key falls back to English, never to the raw key.
    let text: string = table[key] ?? STRINGS.en[key];
    if (vars) {
      for (const [k, v] of Object.entries(vars)) text = text.replace(`{${k}}`, String(v));
    }
    return text;
  };
}
