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
    "mail.empty": "暂无邮箱动态。",
    "mail.latest": "近期邮箱动态",
  },
} as const;

export type LocaleKey = keyof typeof STRINGS["en"];

export function createT(locale: string | undefined): (key: LocaleKey, vars?: Record<string, string | number>) => string {
  const table = STRINGS[(locale ?? "").toLowerCase().startsWith("zh") ? "zh" : "en"];
  return (key, vars) => {
    let text: string = table[key] ?? STRINGS.en[key] ?? key;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) text = text.replace(`{${k}}`, String(v));
    }
    return text;
  };
}
