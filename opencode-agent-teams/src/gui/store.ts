/** Panel data store: RPC-backed reactive state with light polling (disk truth stays with the server part). */
import { batch, createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import type { Context, MountedSession } from "@opencode/plugin/gui";
import { TeamsRpc, type TeamSummary } from "../shared/rpc.ts";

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

function rpcAt(session: MountedSession) {
  return {
    rpc: session.server.client.rpc(TeamsRpc),
    options: { location: { directory: session.directory } },
  };
}

const [teams, setTeams] = createSignal<TeamSummary[]>([]);
const [selected, setSelected] = createSignal<string | undefined>(undefined);
const [team, setTeam] = createStore<{ current?: TeamView }>({});
const [mail, setMail] = createSignal<MailView[]>([]);
const [connected, setConnected] = createSignal(true);
// The side panel may open before the location has booted the plugin (the RPC answers
// `rpc.unavailable` for a few seconds). Keep "not loaded yet" apart from "no team".
const [loaded, setLoaded] = createSignal(false);
const [lastError, setLastError] = createSignal("");
let workspace: MountedSession | undefined;

function sameWorkspace(session: MountedSession) {
  return workspace?.server.client === session.server.client && workspace.directory === session.directory;
}

/** The panel queries the server and directory of its routed session. */
export function bindWorkspace(session: MountedSession): void {
  if (sameWorkspace(session)) return;
  workspace = session;
  batch(() => {
    setTeams([]);
    setSelected(undefined);
    setTeam("current", undefined);
    setMail([]);
    setLoaded(false);
    setConnected(true);
    setLastError("");
  });
  void store.refreshAll();
}

function reportError(error: unknown) {
  setConnected(false);
  setLastError(error instanceof Error ? error.message : String(error));
}

/** Team summaries for the composer, which can be shown while the panel is closed. */
export async function teamsIn(session: MountedSession, input: { includeArchived?: boolean } = {}): Promise<TeamSummary[]> {
  const { rpc, options } = rpcAt(session);
  const result = (await rpc.list(input, options)) as { teams: TeamSummary[] };
  return result.teams;
}

export async function approveTeam(session: MountedSession, id: string) {
  const { rpc, options } = rpcAt(session);
  await rpc.approve({ teamId: id }, options);
  if (sameWorkspace(session) && selected() === id) await store.refresh();
}

export const store = {
  teams,
  selected,
  team: () => team.current,
  mail,
  connected,
  loaded,
  lastError,
  select(id: string | undefined) {
    if (id === selected()) return;
    batch(() => {
      setSelected(id);
      setTeam("current", undefined);
      setMail([]);
    });
    void store.refresh(id);
  },
  async refreshAll() {
    const session = workspace;
    if (!session) return;
    try {
      const listed = await teamsIn(session, { includeArchived: true });
      if (workspace !== session) return;
      batch(() => {
        setTeams(listed);
        setConnected(true);
        setLoaded(true);
        setLastError("");
      });
      if (listed.some((item) => item.id === selected())) await store.refresh();
      else store.select(listed[0]?.id);
    } catch (error) {
      if (workspace === session) reportError(error);
    }
  },
  async refresh(id: string | undefined = selected()) {
    const session = workspace;
    if (!id || !session) return;
    const { rpc, options } = rpcAt(session);
    try {
      const [result, mailResult] = await Promise.all([
        rpc.state({ teamId: id }, options),
        rpc.mail({ teamId: id }, options),
      ]) as [{ team: TeamView }, { messages: MailView[] }];
      if (workspace !== session || selected() !== id) return;
      batch(() => {
        setTeam("current", result.team);
        setMail(mailResult.messages);
        setConnected(true);
        setLastError("");
      });
    } catch (error) {
      if (workspace === session && selected() === id) reportError(error);
    }
  },
};

export function startStore(ctx: Context): () => void {
  // Light poll keeps the panel fresh even when live events are missed (SSE has no replay).
  const timer = setInterval(() => void store.refreshAll(), 2_500);
  const controller = new AbortController();
  void (async () => {
    try {
      for await (const event of ctx.client.event.subscribe({ signal: controller.signal })) {
        if (String(event.type).startsWith("rpc.agent-teams.")) void store.refreshAll();
      }
    } catch {
      // Polling covers unavailable or interrupted event streams.
    }
  })();
  return () => {
    clearInterval(timer);
    controller.abort();
    workspace = undefined;
  };
}
