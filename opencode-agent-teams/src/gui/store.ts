/** Panel data store: RPC-backed reactive state with light polling (disk truth stays with the server part). */
import { createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { TeamsRpc, type TeamSummary } from "../shared/rpc.ts";

export interface GuiCtx {
  client: {
    rpc<T>(definition: T): Record<string, (input: never) => Promise<unknown>>;
    event?: { subscribe(input: { signal: AbortSignal }): AsyncIterable<{ type: string; data?: Record<string, unknown> }> };
  };
  options?: Record<string, unknown>;
  t?: (key: string) => string;
  layout?: { side?: { width?(panel: string): number | undefined } };
}

export interface MemberView {
  name: string;
  role?: string;
  status: string;
  model?: string;
  spawnError?: string;
}

export interface TaskView {
  id: string;
  subject: string;
  status: string;
  assignee?: string;
  dependencies: string[];
  kind?: string;
  attempt?: number;
  verdict?: string;
  output?: string;
}

export interface TeamView {
  id: string;
  name: string;
  description?: string;
  phase: string;
  halted?: boolean;
  escalated?: boolean;
  captainSessionId: string;
  members: MemberView[];
  tasks: TaskView[];
}

export interface MailView {
  id: string;
  from: string;
  to: string;
  content: string;
  ts: number;
  readAt?: number;
}

function rpcClient(ctx: GuiCtx) {
  // Same contract object as the server part; the host binds it to this server's RPC route.
  return ctx.client.rpc(TeamsRpc) as unknown as Record<string, (input: never) => Promise<unknown>>;
}

const [teams, setTeams] = createSignal<TeamSummary[]>([]);
const [selected, setSelected] = createSignal<string | undefined>(undefined);
const [team, setTeam] = createStore<{ current?: TeamView }>({});
const [mail, setMail] = createSignal<MailView[]>([]);
const [connected, setConnected] = createSignal(true);

export const store = {
  teams,
  selected,
  team: () => team.current,
  mail,
  connected,
  select(id: string | undefined) {
    setSelected(id);
    void store.refresh(id);
  },
  async refreshAll() {
    try {
      const result = (await rpcClient(storeGuiCtx!).list({} as never)) as { teams: TeamSummary[] };
      setTeams(result.teams);
      setConnected(true);
      if (!selected() && result.teams.length) setSelected(result.teams[0]!.id);
      if (selected()) await store.refresh(selected());
    } catch {
      setConnected(false);
    }
  },
  async refresh(id: string | undefined = selected()) {
    if (!id) return;
    try {
      const result = (await rpcClient(storeGuiCtx!).state({ teamId: id } as never)) as { team: TeamView };
      setTeam("current", result.team as unknown as TeamView);
      const mailResult = (await rpcClient(storeGuiCtx!).mail({ teamId: id } as never)) as { messages: MailView[] };
      setMail(mailResult.messages);
      setConnected(true);
    } catch {
      setConnected(false);
    }
  },
  async approve(id: string) {
    await rpcClient(storeGuiCtx!).approve({ teamId: id } as never);
    await store.refresh(id);
  },
};

let storeGuiCtx: GuiCtx | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

export function startStore(ctx: GuiCtx): void {
  storeGuiCtx = ctx;
  void store.refreshAll();
  // Light poll keeps the panel fresh even when live events are missed (SSE has no replay).
  timer = setInterval(() => void store.refreshAll(), 2_500);
  if (ctx.client.event?.subscribe) {
    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.client.event!.subscribe({ signal: controller.signal })) {
          if (String(event.type).startsWith("rpc.agent-teams.")) void store.refreshAll();
        }
      } catch {
        /* aborted */
      }
    })();
    cleanupFns.push(() => controller.abort());
  }
}

export const cleanupFns: (() => void)[] = [];

export function stopStore(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
  for (const fn of cleanupFns) fn();
  cleanupFns.length = 0;
}
