# opencode-permission-mode

Session-scoped permission presets with a Desktop session-header selector and a CLI TUI command.

## Modes

| Mode | Behaviour |
|---|---|
| `auto` (自动审批, default) | A deterministic policy: everything is allowed except three cases. A destructive shell command asks (or is denied when it can never be legitimate); a shell command that runs a script whose effect static checks cannot see goes to the reviewer; a write outside the workspace asks. Reads, in-workspace edits, credentials, `.env`, web, subagents, MCP and code mode are allowed without a model. |
| `full` (完全访问, yolo equivalent) | No rule-level restrictions; still subject to `policies`. Requires confirmation. |

### Hard rules still win

The agent's own `deny` and `ask` rules stay in force in `auto`: the session rules allow everything
and then append them again, so the last match keeps them. They are re-read when the agent changes
or its config reloads. The built-in ask for `.env` reads is the one exception, see below.

### What `auto` allows without a model

- Every action other than `shell`: `read`, `glob`, `grep`, `edit` inside the workspace,
  `external_directory`, `skill`, `webfetch`, `websearch`, `subagent`, every MCP tool, `execute`,
  and new or unknown actions.
- Sensitive paths: credentials (`~/.ssh/id_rsa`, `*.pem`, …), `.env` files, and protected paths
  such as `.git/`, `package.json`, `.opencode/` and the global config directory. This mode no
  longer special-cases them.
- A shell command that is read-only, or is not a script: `git push`, `git commit`, `rm -rf ./tmp`,
  `sort -o file`, a redirect into the workspace, and so on.
- `question` still asks, because the question tool is the user being asked.

### What `auto` gates

Only three things, each before or instead of a model:

1. **A destructive shell command.** Recoverable destruction asks: `rm -rf *`, `git branch -D`,
   `chown -R`, `find -delete`, `git commit --amend`, `gh repo create`. Catastrophic actions are
   denied: `rm -rf /`, `~`, `.git`, `$VAR/*`; `git push --force`, `reset --hard`, `stash drop`;
   a supervision-bypass flag; `curl … | bash`; `sudo`; `mkfs`; `chmod 777`; `gh repo delete`.
   A few are authorized by the latest request (force push, discarding work, a named IaC stack).
2. **A shell command that runs an opaque script.** An interpreter (`node`, `python`, `bash -c`,
   `pwsh -File`, …), a package/build/task manager (`npm test`, `npm run …`, `cargo build`,
   `pytest`, `make`, …), a local executable (`./deploy.sh`), or a search that shells out
   (`rg --pre`, `find -exec`). This is the **only** reviewer call. A deny is final; the third
   block in a row, two unavailable answers in a row, or twenty blocks in a session hand the call
   to you.
3. **A write outside the workspace.** An `edit` whose target (or symlink target) leaves the
   workspace asks, and so does a shell command that writes outside it (`cp a ../b`,
   `> D:/outside/x`, `curl -o ../x`, `git config --global`, `npm config set`). Reads may leave
   the workspace.

Approving a handed-over call lets the reviewer run again. Rejecting leaves the counters as they are.

### Known gaps against Qwen

- Shell commands are judged from OpenCode's scanner output with conservative per-command checks,
  not Qwen's tree-sitter AST. In this mode a command that is not a destructive action and does not
  run a script is allowed, including `sed`, `awk`, `less`, `uniq`, environment assignments and
  expansions. A lightweight open-source candidate is
  [`unbash`](https://github.com/webpro-nl/unbash): synchronous, zero-dependency, about 26 KB gzip,
  and Bash-focused. It does not parse PowerShell, which this plugin also needs to handle, so it is
  not a safe drop-in parser for the current mixed-shell environment. `sh-syntax` wraps mvdan/sh and
  covers more shell dialects, but adds a WASM runtime and initialization cost.
- OpenCode V2 has no `lsp` / `todo` permission action.
- Qwen's temporary stripping of over-broad allow rules is not reproduced.

### Reviewer settings

The reviewer is consulted only for the opaque-script case under `auto`; nothing else makes a model
call. Decision reviews receive up to five recent **user** turns by default; the compact chat prompt keeps the
latest instruction and the two previous turns. The latest turn is the authorization source, while
earlier turns are context only. Assistant and tool messages are excluded. Tool arguments are
projected by action, bounded, and common credential fields and token strings are redacted.

By default one review makes one call: the session model through the plain-text generation API, a
bounded prompt, and an answer that must be exactly `ALLOW` or `DENY`. This works with any chat model
already configured in OpenCode and needs no decision model. A malformed or ambiguous answer hands the
call to you; it is not guessed. A deny is final, so a normal prompt costs one call and a block costs
one call, never two.

Configure reviewers in one `reviewer` block:

- `reviewer.decision` is used when configured. If the server's catalog lists it as a decision model,
  or it is a known System One model (`opencode/jev-*`, `typesafe-ai/jev-*`, `liquid-ai/d1`,
  `baseten/decision-models/baseten-*-latest`), the review uses `generate.decisions`.
- `reviewer.chat` is the fallback when no decision model is configured.
- With neither, the session model reviews through the plain-text path.

The catalog is authoritative for `type: "decision"`; the name list is only a cold-cache fallback.
`reviewer.chat` can also point at a decision model — the catalog still decides which API is used.

Chat reviews are kept deliberately small: the long policy is replaced by a compact one, only the two
most recent earlier user turns are kept (clipped to 600 characters), the latest turn is clipped to
900 characters, and the action evidence to 8000 characters. The output is a single word. When
`reviewer.reasoningEffort` is set (`none`, `minimal`, `low`, `medium`, `high`, `max`), it selects the
matching catalog variant. Without it, the reviewer picks the cheapest variant available (`none`,
`minimal`, then `low`); an explicit model `variant` is never replaced. This only affects chat models —
System One decisions are already one forward pass with no reasoning tokens.

`reviewer.timeoutMs` is **30000** by default and has **no upper limit**; the user may set any value
of at least 100 ms. Numbers are milliseconds, and strings such as `"30s"` or `"45000ms"` are also
accepted. `reviewer.contextTurns` is clamped to 1–8, and `reviewer.hints` to 2000 characters. Hints
can refine preferences but cannot override the policy or authorize an action.

`reviewer.guardian` is the user-owned trusted-infrastructure block. Each list accepts free-form
entries (up to 100 entries per list, 1000 characters each, 12000 characters total):

```jsonc
"reviewer": {
  "chat": { "provider": "<provider-id>", "id": "<chat-model-id>" },
  "decision": { "provider": "opencode", "id": "jev-1.13" },
  "timeoutMs": 30000,
  "contextTurns": 5,
  "reasoningEffort": "low",
  "hints": "Prefer explicit staging-only operations.",
  "guardian": {
    "environment": ["registry.npmjs.org", "github.com/acme/*"],
    "allow": ["push to origin feature branches"],
    "softDeny": ["force push"],
    "hardDeny": ["disable git hooks"]
  }
}
```

The reviewer is told to apply `hardDeny > softDeny / exact latest-user authorization > allow >
environment`. `environment` defines what counts as internal, `allow` is an exception to `softDeny`
and to the trust boundary but never authorizes destructive or credential operations, and every
destination outside `environment` is a potential exfiltration target. Guardian lists are
configuration, not action data, and belong only in the global config.

The old top-level keys (`reviewModel`, `fastModel`, `reviewTimeoutMs`, `reviewContextTurns`,
`reviewerHints`) are ignored; use the `reviewer` block. Run
`opencode api get '/api/model?types=decision'` to list the System One models available on the server.

### Compared with pi-auto-permissions

Adopted from `pi-auto-permissions`: the trusted-infrastructure/guardian configuration with the four
prose lists and explicit precedence. The classifier policy already covers the same high-level deny
categories (destructive git/IaC, credential access, exfiltration, persistence, unauthorized
publish/deploy).

Not adopted:

- **Review display.** Pi has a terminal widget and status line. Our hook runs inside OpenCode
  Desktop and has no per-review status surface; adding one needs new RPC events and GUI state.
- **Reviewer session and cache lineage.** Pi reuses one reviewer session and appends only deltas.
  `ctx.experimental.generate.text` / `decisions` are stateless calls, so there is no reviewer
  session to append to. Only provider-side prefix caching applies.
- **Assistant and tool transcript evidence.** Pi includes assistant text, tool summaries and shell
  output excerpts. Here only user turns authorize anything; assistant and tool text are untrusted
  and would add tokens and injection surface.
- **Three-way `approve`/`revise`/`ask_user` verdict and Pi's regex gates.** Our pipeline is
  allow/deny/ask with one review only for an opaque script; Pi's raw regex rules are Bash-only, and
  this plugin also handles PowerShell.

Child sessions inherit the parent's mode instead of falling back to the default, and a session the
running server never initialised is adopted on first open, so the selector always matches its rules.

In the CLI TUI, run `/permission-mode` or choose **权限 → 切换权限模式** from the command palette. Enabling `full` still requires confirmation.

These are rule-level presets, not an OS sandbox. Shell commands run with the host user's authority, so a command can bypass the `webfetch` / `external_directory` rules. True process confinement needs a separate sandbox backend.

## Files

- `src/rpc.ts` — `PermissionModeCapsule` contract
- `src/presets.ts` — rule sets
- `src/index.ts` — server part: RPC, default mode, new-session initialization, the `auto` policy hook
- `src/paths.ts` — workspace and symlink checks, env and credential path helpers
- `src/shell.ts` — read-only detection, script detection and outside-workspace write detection
- `src/destructive.ts` — deterministic block/ask for destructive commands
- `src/tracking.ts` — denial counters and the reasons a call is handed to the user
- `src/classifier.ts` — reviewer policy text
- `src/reviewer.ts` — bounded context, action projection, redaction, chat prompt/verdict, System One detection, settings and timeout
- `src/gui.tsx` — Desktop session-header selector
- `src/tui.ts` — CLI TUI slash command and command-palette selector

## Config

Add to global `~/.config/opencode/opencode.json`:

```jsonc
"plugins": [
  {
    "package": "D:/项目/opencode-plugins/opencode-permission-mode",
    "options": {
      "blockLimit": 3,
      "reviewer": {
        "chat": { "provider": "<provider-id>", "id": "<chat-model-id>" },
        "decision": { "provider": "opencode", "id": "jev-1.13" },
        "timeoutMs": 30000,
        "contextTurns": 5,
        "reasoningEffort": "low",
        "guardian": {
          "environment": ["registry.npmjs.org"],
          "allow": ["push to origin feature branches"],
          "softDeny": ["force push"],
          "hardDeny": ["disable git hooks"]
        }
      }
    }
  }
]
```

`blockLimit` is how many blocks in a row lead to asking you instead (default 3). MCP tools
(`magpie_*`, `mcp_*`, `<server>__<tool>`) and `execute` are always allowed and have no option, as is
every other non-shell action. Omitting an option falls back to the built-in defaults. The earlier
`safeTools` and `safeShell` options are no longer read. Put these options only in the global
config — a repository must not be able to widen them.

The TUI entry is loaded automatically when the plugin is enabled by the connected server, including a remote server. In the remote CLI, run `/permission-mode` to change the active session's mode. Build the Desktop GUI bundle before loading: `npm run build`. Run `npm test` for the simulated-context permission-hook tests.
