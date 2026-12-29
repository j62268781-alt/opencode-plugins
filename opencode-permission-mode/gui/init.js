"use strict";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const MODES = ["auto", "full"];
const TRIGGER_KEY = "permission-mode-trigger";

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const I18n = ctx.GetService("I18n");
  const Menu = ctx.GetService("Menu");
  const Toast = ctx.GetService("Toast");
  const Layout = ctx.GetService("Layout");

  const changed = ctx.CreateSignal();
  const modes = new Map();
  const loading = new Set();
  const busy = new Set();
  const loadToken = new Map();
  let activeSessionId = "";

  /** @param {string | undefined} mode */
  function label(mode) {
    if (mode === "auto") return I18n.T("perm.mode.auto");
    if (mode === "full") return I18n.T("perm.mode.full");
    return I18n.T("perm.mode.loading");
  }

  /** @param {any} json */
  function unwrap(json) {
    if (json && typeof json === "object" && Object.prototype.hasOwnProperty.call(json, "output")) {
      return json.output;
    }
    return json;
  }

  /** @param {any} res */
  function responseError(res) {
    const body = res && res.json;
    if (body && typeof body === "object") {
      if (typeof body.error === "string") return body.error;
      if (body.error && typeof body.error.message === "string") return body.error.message;
    }
    return (res && (res.text || res.error)) || `HTTP ${res ? res.status : "error"}`;
  }

  /** @param {any} err */
  function errorMessage(err) {
    return err && err.message ? err.message : String(err);
  }

  /** @param {string} sessionID */
  async function readMode(sessionID) {
    const res = await Server.RpcAsync("permission-mode", "get", { sessionID });
    if (!res || !res.ok) throw new Error(res ? responseError(res) : "RPC request failed");
    const mode = unwrap(res.json);
    return MODES.includes(mode) ? mode : null;
  }

  /**
   * @param {string} sessionID
   * @param {boolean} showError
   * @param {number | undefined} [existingToken]
   */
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

  /** @param {string} sessionID */
  function scheduleLoad(sessionID) {
    if (modes.has(sessionID) || loading.has(sessionID) || busy.has(sessionID)) return;
    const token = (loadToken.get(sessionID) || 0) + 1;
    loadToken.set(sessionID, token);
    loading.add(sessionID);
    task.defer(() => {
      refreshMode(sessionID, false, token);
    });
  }

  /**
   * @param {string} sessionID
   * @param {string} mode
   */
  async function applyMode(sessionID, mode) {
    if (busy.has(sessionID)) return;
    const previous = modes.get(sessionID);

    busy.add(sessionID);
    loading.delete(sessionID);
    loadToken.set(sessionID, (loadToken.get(sessionID) || 0) + 1);
    modes.set(sessionID, mode);
    changed.Fire();

    try {
      const res = await Server.RpcAsync("permission-mode", "set", { sessionID, mode });
      if (!res || !res.ok) throw new Error(res ? responseError(res) : "RPC request failed");
      const output = unwrap(res.json);
      const next = MODES.includes(output) ? output : mode;
      if (next !== mode) {
        modes.set(sessionID, next);
        changed.Fire();
      }
    } catch (err) {
      if (previous) modes.set(sessionID, previous);
      else modes.delete(sessionID);
      Toast.Error(I18n.T("perm.error"), errorMessage(err));
    } finally {
      busy.delete(sessionID);
      changed.Fire();
    }
  }

  /** @param {string} sessionID */
  async function openMenu(sessionID) {
    if (busy.has(sessionID)) return;

    const current = modes.get(sessionID) || null;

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

    if (!picked || !MODES.includes(picked) || picked === current) return;

    applyMode(sessionID, picked);
  }

  ctx.FocusChanged.Connect((focused) => {
    if (!focused || !activeSessionId || busy.has(activeSessionId)) return;
    task.spawn(() => {
      refreshMode(activeSessionId, false);
    });
  });

  ctx.AddSlot({
    id: "toolbar",
    at: "composer.toolbar",
    order: -1000,
    render: (view, props) => {
      const sessionID = props.sessionId;
      if (!sessionID) return null;

      activeSessionId = sessionID;
      scheduleLoad(sessionID);

      const mode = modes.get(sessionID);
      const isLoading = loading.has(sessionID);
      // composer.toolbar's `compact` is true on sm+ windows (>=640 logical px), not when the
      // toolbar is short on room, and the host's fold budget ignores plugin slots. Drop the
      // label whenever the composer column can be squeezed: small window, narrow layout, or an
      // open side region (which narrows the column in wide layouts too).
      const iconOnly =
        props.compact === false || Layout.Narrow() || Layout.RegionOpen(sessionID);
      const version = [
        sessionID,
        changed.Version(),
        mode || "",
        isLoading ? "loading" : "ready",
        iconOnly ? "icon" : "full",
      ].join(":");

      return view.Memo("permission-mode", version, () => {
        const text = label(mode);
        const ink = mode === "full" ? "status-danger" : "text-base";
        return ui.row({ shrink: true }, [
          ui.row(
            {
              key: TRIGGER_KEY,
              role: "button",
              h: 28,
              pl: 11,
              pr: 11,
              gap: 4,
              align: "center",
              radius: 6,
              hover: "surface-hover",
              press: "surface-press",
              hoverTransition: "instant",
              focusable: true,
              disabled: isLoading,
              opacity: isLoading ? 0.5 : undefined,
              label: I18n.T("perm.mode.label", { mode: text }),
              help: iconOnly ? I18n.T("perm.mode.label", { mode: text }) : undefined,
              menuTrigger: true,
              onPress: view.Handler(() => {
                task.spawn(openMenu, sessionID);
              }),
            },
            [
              ui.icon("shield", { size: 16, color: ink, shrink: false }),
              iconOnly
                ? null
                : ui.text(text, {
                    size: 13,
                    weight: 440,
                    lineHeight: 20,
                    tracking: -0.04,
                    tabular: true,
                    color: ink,
                    noWrap: true,
                  }),
            ]
          ),
        ]);
      });
    },
  });
});
