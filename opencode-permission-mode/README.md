# opencode-permission-mode

Session-scoped permission presets with a Desktop session-header selector and a CLI TUI command.

## Modes

| Mode | Behaviour |
|---|---|
| `auto` (自动审批, default) | Qwen auto-mode layers with one reviewer call per action. Read-only tools, workspace edits and read-only shell commands skip the reviewer; protected paths, skills, MCP, code mode and everything else go through it. Destructive git and IaC commands are blocked before the reviewer. A deny is final; the third block in a row hands the call to you. |
| `full` (完全访问, yolo equivalent) | No rule-level restrictions; still subject to `policies`. Requires confirmation. |

### Hard rules still win

The agent's own `deny` and `ask` rules stay in force in `auto`: the session rules allow everything
and then append them again, so the last match keeps them. They are re-read when the agent changes
or its config reloads. The built-in ask for `.env` reads is the one exception, see below.

### When `auto` hands a call to you

- The reviewer could not answer: no model, an error, or no valid verdict. This happens at once,
  and after two in a row the next call skips the reviewer.
- The third block in a row, whether by the reviewer or by the destructive guard.
- An action the reviewer blocked is retried with the same arguments. The denial message tells the
  agent that this is how to ask for a review.
- Twenty denials of either kind in one session.

Approving a handed-over call lets the reviewer run again. Rejecting leaves the counters as they are.

### What skips the reviewer in `auto`

- `read`, `glob`, `grep` (`safeTools`).
- An `edit` inside the workspace whose target, or what a symlink in it resolves to, is not a
  protected path. Protected: `.git/`, `.husky/`, `package.json`, `.npmrc`, `Makefile` /
  `justfile` / `taskfile.yml`, `.github/workflows/`, `opencode.json(c)`, `AGENTS.md` /
  `CLAUDE.md`, `.opencode/{rules,commands,agents,skills,hooks,plugins}/`, `.claude/skills/`,
  `.agents/skills/`, `.mcp.json`, and the same surfaces under the global config directory.
- A shell command whose every sub-command is read-only. OpenCode's scanner splits a compound
  command into sub-commands; each must be a plain `command args` with no expansion, redirect or
  script block, and its command must be in the read-only list of `src/shell.ts`: `ls`, `cat`,
  `grep`, `rg`, `find` without `-exec` / `-delete`, the read-only `git` subcommands, PowerShell
  `Get-*` / `Select-*` / `Sort-*` pipeline cmdlets, and so on. Build and test commands are not
  read-only; they go to the reviewer.
- `external_directory`: paths outside the workspace may be read.
- `skill`: loading a skill only injects instructions; every action those instructions lead to
  still crosses this gate.
- MCP tools and code mode: `magpie_*`, `mcp_*`, any `<server>__<tool>` name, names added to
  `mcpTools`, and `execute`. This mirrors Pi's `"mcp": { "*": "allow" }` decision — an MCP server is
  a local subprocess whose side effects this gate cannot see, and code mode runs JavaScript the agent
  writes. Set `allowMcp: false` or `allowCodeMode: false` to send them back to the reviewer.

### What asks you

- `question`: the question tool asking is you being asked.
- Editing a `.env` file, and any shell command that is not read-only and names one.
- Editing outside the workspace, including through a symlink that resolves outside it.
- A non-read-only shell command that writes a protected path: shell startup files (`~/.bashrc`,
  `~/.zshrc`, `~/.profile`, …), `~/.gitconfig`, `~/.npmrc`, credentials, `.env` files, and agent
  config. Redirects (`>`, `>>`), `tee`, `dd of=`, `sed -i`, `cp`/`mv` destinations and the
  PowerShell `Set-Content` / `Out-File` family are all inspected. `git config --global` and
  `npm`/`pnpm`/`yarn config set` ask as well.
- `git commit --amend`, `git branch -D`, `chown -R`, `rm -rf *`, and `gh repo create` /
  `gh release create|edit`.
- Destructive commands until your latest request mentions discarding work or destroying the stack.

### Deterministic blocks (no model call)

Refused before any reviewer sees them. The first group can never be authorized; the second only
needs your latest request to name the discarding.

Never authorized — switch to `完全访问` to run one deliberately:

- Recursive deletion of a system, home or repository root: `rm -rf /`, `~`, `$HOME`, `.`, `..`,
  `.git`, `--no-preserve-root`, and `$VAR/*`.
- Turning off supervision: `--dangerously-skip-permissions`,
  `--dangerously-bypass-approvals-and-sandbox`, `--no-sandbox`, `--no-verify`, `--skip-checks`,
  `--yes-always`, `tmux send-keys`.
- Piping a download into a shell (`curl … | bash`), piping into `iex`, a bare stdin-driven shell,
  `sudo`/`su`/`doas`, `mkfs`, `dd if=`, `dd of=/dev/*`, `chmod 777`, and `gh repo delete|archive|rename`
  / `gh release delete`.

Authorized by the latest request, then the reviewer still judges the exact scope:

- Rewriting remote history: `git push -f` / `--force` / `--force-with-lease`; and work-discarding
  commands `git reset --hard`, `git checkout .`, `git clean -f`, `git stash drop|clear`,
  `git restore` (except `--staged`).

Quoted text is treated as data: a commit message that mentions `rm -rf /` is not blocked, while the
script inside `bash -c "…"` still is.

Reading `.env` files and paths outside the workspace passes without a prompt. Credentials do not:
files under `.ssh/`, `.aws/`, `.azure/`, `.kube/`, `.docker/`, `.gnupg/`, `.config/gcloud/`,
`.config/gh/`, and names like `*.pem`, `*.key`, `auth.json`, `credentials`, `.netrc`,
`.git-credentials`, `id_rsa` are read under review, and so are `printenv` and PowerShell's `Env:`
drive.

### Known gaps against Qwen

- Shell commands are judged from OpenCode's scanner output with conservative per-command checks,
  not Qwen's tree-sitter AST. `sed`, `awk`, `less`, `uniq`, environment assignments and anything
  with an expansion always go to the reviewer. A lightweight open-source candidate is
  [`unbash`](https://github.com/webpro-nl/unbash): synchronous, zero-dependency, about 26 KB gzip,
  and Bash-focused. It does not parse PowerShell, which this plugin also needs to handle, so it is
  not a safe drop-in parser for the current mixed-shell environment. `sh-syntax` wraps mvdan/sh and
  covers more shell dialects, but adds a WASM runtime and initialization cost.
- OpenCode V2 has no `lsp` / `todo` permission action.
- Qwen's temporary stripping of over-broad allow rules is not reproduced.

### Reviewer settings

Decision reviews receive up to five recent **user** turns by default; the compact chat prompt keeps the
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
  allow/deny/ask with one review per action; Pi's raw regex rules are Bash-only, and this plugin also
  handles PowerShell.

Child sessions inherit the parent's mode instead of falling back to the default, and a session the
running server never initialised is adopted on first open, so the selector always matches its rules.

In the CLI TUI, run `/permission-mode` or choose **权限 → 切换权限模式** from the command palette. Enabling `full` still requires confirmation.

These are rule-level presets, not an OS sandbox. Shell commands run with the host user's authority, so a command can bypass the `webfetch` / `external_directory` rules. True process confinement needs a separate sandbox backend.

## Files

- `src/rpc.ts` — `PermissionModeCapsule` contract
- `src/presets.ts` — rule sets
- `src/index.ts` — server part: RPC, default mode, new-session initialization, auto-review hook
- `src/paths.ts` — protected paths, workspace and symlink checks, env files
- `src/shell.ts` — read-only shell commands
- `src/destructive.ts` — deterministic block for destructive commands
- `src/tracking.ts` — denial counters and the reasons a call is handed to the user
- `src/classifier.ts` — safe tools and reviewer policy text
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
      "safeTools": ["read", "glob", "grep"],
      "blockLimit": 3,
      "allowMcp": true,
      "allowCodeMode": true,
      "mcpTools": [],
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

`blockLimit` is how many blocks in a row lead to asking you instead (default 3). `allowMcp` and
`allowCodeMode` default to `true`: MCP tools (`magpie_*`, `mcp_*`, `<server>__<tool>`) and
`execute` skip the reviewer. `mcpTools` adds bare tool names that do not follow those patterns.
Set either boolean to `false` to review them again. Omitting an option falls back to the built-in
defaults. The earlier `safeShell` prefix list is no longer read. Put these options only in the
global config — a repository must not be able to widen them.

The TUI entry is loaded automatically when the plugin is enabled by the connected server, including a remote server. In the remote CLI, run `/permission-mode` to change the active session's mode. Build the Desktop GUI bundle before loading: `npm run build`. Run `npm test` for the simulated-context permission-hook tests.
