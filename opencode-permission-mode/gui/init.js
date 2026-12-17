"use strict";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const MODES = ["auto", "full"];
const TRIGGER_KEY = "permission-mode-trigger";

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const I18n = ctx.GetService("I18n");
  const Menu = ctx.GetService("Menu");
  const Dialog = ctx.GetService("Dialog");
  const Toast = ctx.GetService("Toast");

  const changed = ctx.CreateSignal();
  const modes = new Map();
  const loading = new Set();
  const busy = new Set();
  const loadToken = new Map();
  let activeSessionId = "";

  function label(mode) {
    if (mode === "auto") return I18n.T("perm.mode.auto");
    if (mode === "full") return I18n.T("perm.mode.full");
    return I18n.T("perm.mode.loading");
  }

  function unwrap(json) {
    if (json && typeof json === "object" && Object.prototype.hasOwnProperty.call(json, "output")) {
      return json.output;
    }
    return json;
  }

  function responseError(res) {
    const body = res && res.json;
    if (body && typeof body === "object") {
      if (typeof body.error === "string") return body.error;
      if (body.error && typeof body.error.message === "string") return body.error.message;
    }
    return (res && (res.text || res.error)) || `HTTP ${res ? res.status : "error"}`;
  }

  function errorMessage(err) {
    return err && err.message ? err.message : String(err);
  }

  async function readMode(sessionID) {
    const res = await Server.RpcAsync("permission-mode", "get", { sessionID });
    if (!res || !res.ok) throw new Error(res ? responseError(res) : "RPC request failed");
    const mode = unwrap(res.json);
    return MODES.includes(mode) ? mode : null;
  }

  async function refreshMode(sessionID, showError, existingToken) {
    if (existingToken === undefined && busy.has(sessionID)) return null;

    let token = existingToken;
    if (token === undefined) {
      token = (loadToken.get(sessionID) || 0) + 1;
      loadToken.set(sessionID, token);
      loading.add(sessionID);
      changed.Fire();
    } else if (loadToken.get(sessionID) !== token || busy.has(sessionID)) {
      if (loadToken.get(sessionID) === token) loading.delete(sessionID);
      return null;
    }

    try {
      const mode = await readMode(sessionID);
      if (mode && loadToken.get(sessionID) === token && !busy.has(sessionID)) {
        modes.set(sessionID, mode);
        return mode;
      }
      return modes.get(sessionID) || null;
    } catch (err) {
      if (showError) Toast.Error(I18n.T("perm.error"), errorMessage(err));
      return null;
    } finally {
      if (loadToken.get(sessionID) === token) loading.delete(sessionID);
      changed.Fire();
    }
  }

  function scheduleLoad(sessionID) {
    if (modes.has(sessionID) || loading.has(sessionID) || busy.has(sessionID)) return;
    const token = (loadToken.get(sessionID) || 0) + 1;
    loadToken.set(sessionID, token);
    loading.add(sessionID);
    task.defer(() => {
      refreshMode(sessionID, false, token);
    });
  }

  async function applyMode(sessionID, mode) {
    if (busy.has(sessionID)) return;

    busy.add(sessionID);
    loading.delete(sessionID);
    loadToken.set(sessionID, (loadToken.get(sessionID) || 0) + 1);
    changed.Fire();

    try {
      const res = await Server.RpcAsync("permission-mode", "set", { sessionID, mode });
      if (!res || !res.ok) throw new Error(res ? responseError(res) : "RPC request failed");
      const output = unwrap(res.json);
      modes.set(sessionID, MODES.includes(output) ? output : mode);
    } catch (err) {
      Toast.Error(I18n.T("perm.error"), errorMessage(err));
    } finally {
      busy.delete(sessionID);
      changed.Fire();
    }
  }

  async function openMenu(sessionID) {
    if (busy.has(sessionID)) return;

    const cached = modes.get(sessionID) || null;
    let current = cached;
    try {
      const fresh = await readMode(sessionID);
      if (fresh) {
        modes.set(sessionID, fresh);
        current = fresh;
      }
    } catch (err) {
      Toast.Error(I18n.T("perm.error"), errorMessage(err));
    }

    const picked = await Menu.OpenAsync({
      anchorKey: TRIGGER_KEY,
      label: I18n.T("perm.menu.label"),
      items: MODES.map((mode) => ({
        id: mode,
        title: label(mode),
        checked: current === mode,
        danger: mode === "full",
      })),
    });

    if (current !== cached) changed.Fire();

    if (!picked || !MODES.includes(picked) || picked === current) return;

    if (picked === "full") {
      const confirmed = await Dialog.ConfirmAsync({
        title: I18n.T("perm.confirm.full.title"),
        body: I18n.T("perm.confirm.full.description"),
        confirmLabel: I18n.T("perm.confirm"),
        cancelLabel: I18n.T("perm.cancel"),
        destructive: true,
      });
      if (!confirmed) return;
    }

    await applyMode(sessionID, picked);
  }

  ctx.FocusChanged.Connect((focused) => {
    if (!focused || !activeSessionId || busy.has(activeSessionId)) return;
    task.spawn(() => {
      refreshMode(activeSessionId, false);
    });
  });

  ctx.AddSlot({
    id: "header",
    at: "session.header",
    order: -1000,
    render: (view, props) => {
      const sessionID = props.sessionId;
      if (!sessionID) return null;

      activeSessionId = sessionID;
      scheduleLoad(sessionID);

      const mode = modes.get(sessionID);
      const isLoading = loading.has(sessionID) || busy.has(sessionID);
      const version = [
        sessionID,
        changed.Version(),
        mode || "",
        isLoading ? "loading" : "ready",
        props.compact ? "compact" : "full",
      ].join(":");

      return view.Memo("permission-mode", version, () =>
        ui.row({ shrink: true }, [
          ui.button({
            key: TRIGGER_KEY,
            text: props.compact ? undefined : label(mode),
            icon: "shield",
            label: I18n.T("perm.mode.label", { mode: label(mode) }),
            variant: "ghost",
            size: "small",
            disabled: isLoading,
            menuTrigger: true,
            onPress: view.Handler(() => {
              task.spawn(openMenu, sessionID);
            }),
          }),
        ])
      );
    },
  });
});
