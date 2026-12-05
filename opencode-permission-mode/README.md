# opencode-permission-mode

Session-scoped permission presets with a Desktop session-header selector and a CLI TUI command.

## Modes

| Mode | Behaviour |
|---|---|
| `auto` (自动审批, default) | Two-stage reviewer with the Qwen auto-mode layers. Read-only tools, workspace edits and read-only shell commands skip the reviewer; protected paths, skills, MCP, code mode and everything else go through it. Destructive git and IaC commands are blocked before the reviewer. The first pass can allow instantly; a block gets one careful second review. |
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

### What asks you

- `question`: the question tool asking is you being asked.
- Editing a `.env` file, and any shell command that is not read-only and names one.
- Editing outside the workspace, including through a symlink that resolves outside it.
- `git commit --amend`.
- Destructive commands until your latest request mentions discarding work or destroying the stack.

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

The reviewer receives up to five recent **user** turns by default; the latest turn is identified as
the authorization source, while earlier turns are context only. Assistant and tool messages are
excluded. Tool arguments are projected by action, bounded, and common credential fields and token
strings are redacted. Stage one uses the session model unless `fastModel` is configured; a block is
rechecked by the session model. Each review call has a 20-second timeout. Optional settings belong
in the global plugin options:

```jsonc
"options": {
  "safeTools": ["read", "glob", "grep"],
  "blockLimit": 3,
  "fastModel": { "providerID": "openai", "id": "gpt-4.1-mini" },
  "reviewTimeoutMs": 20000,
  "reviewContextTurns": 5,
  "reviewerHints": "Prefer explicit staging-only operations."
}
```

`reviewTimeoutMs` is clamped to 100–120000 ms, `reviewContextTurns` to 1–8, and `reviewerHints` to
2000 characters. Hints can refine preferences but cannot override the policy or authorize an action.

Child sessions inherit the parent's mode instead of falling back to the default, and a session the
running server never initialised is adopted on first open, so the selector always matches its rules.

In the CLI TUI, run `/permission-mode` or choose **Permissions → 切换权限模式** from the command palette. Enabling `full` still requires confirmation.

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
- `src/reviewer.ts` — bounded context, action projection, redaction, model settings and timeout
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
      "reviewTimeoutMs": 20000,
      "reviewContextTurns": 5
    }
  }
]
```

`blockLimit` is how many blocks in a row lead to asking you instead (default 3). Omitting an
option falls back to the built-in defaults. The earlier `safeShell` prefix list is no longer read.
Put these options only in the global config — a repository must not be able to widen them.

The TUI entry is loaded automatically when the plugin is enabled by the connected server, including a remote server. In the remote CLI, run `/permission-mode` to change the active session's mode. Build the Desktop GUI bundle before loading: `npm run build`. Run `npm test` for the simulated-context permission-hook tests.
