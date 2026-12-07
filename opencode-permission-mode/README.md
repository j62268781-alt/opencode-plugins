# opencode-permission-mode

Session-scoped permission presets with a Desktop session-header selector and a CLI TUI command.

## Modes

| Mode | Behaviour |
|---|---|
| `auto` (自动审批, default) | Deterministic layers plus a two-stage reviewer. Concrete allow rules bypass the reviewer; protected writes, opaque scripts and shell under `classifyAllShell` go through it; destructive shell asks or is denied; an outside write asks. Reads, in-workspace edits, `question`, web, subagents, MCP and code mode are allowed without a model. |
| `full` (完全访问, yolo equivalent) | No rule-level restrictions; still subject to `policies`. Requires confirmation. |

### Hard rules still win

The agent's own `deny` and `ask` rules stay in force in `auto`: the session rules allow everything
and then append them again, so the last match keeps them. They are re-read when the agent changes
or its config reloads. A concrete `allow` rule from the agent config can bypass the reviewer, but a
broad rule cannot; see below.

### What `auto` allows without a model

- `question`: the question tool asks the user itself.
- Every non-shell action except a protected write: `read`, `glob`, `grep`, `edit` inside the
  workspace, `external_directory`, `skill`, `webfetch`, `websearch`, `subagent`, every MCP tool,
  `execute`, and new or unknown actions.
- Sensitive reads: credentials (`~/.ssh/id_rsa`, `*.pem`, …) and `.env` files.
- A shell command that is read-only, or is not a destructive action or an opaque script:
  `git push`, `git commit`, `rm -rf ./tmp`, `sort -o file`, a redirect into the workspace, etc.
  A printing `sed` (`sed -n '1,20p' file`) and `sleep` count as read-only; `sed -i` and a script
  that can write or run something (`w`, `e`, `s///e`) do not.
- A chain of independent commands when every command in it is safe on its own, such as
  `npm test 2>&1 | grep -E 'pass|fail'` or `git status && git log --oneline -1`. The line is
  split at its top level, so each `|`, `&&`, `||` or `;` element is judged separately, and a
  chain whose elements are all reads, routine checks or trusted commands needs no reviewer. A
  block, loop, `!` negation, subshell, command substitution or backtick is one decision and is
  left whole for the reviewer. One element that is not safe sends the entire line to the
  reviewer, so a destructive or protected write in a chain still meets the guards above.
- A **concrete** `allow` rule from the agent config, even for a shell script. It does not bypass
  a protected write, `git commit --amend`, or `classifyAllShell`. Broad rules never bypass:
  - any `Agent` or `Skill` allow;
  - tool-level `Bash` / `Bash(*)` / `Bash()` or `Monitor`;
  - an interpreter with a wildcard: `python`, `python:*`, `python *`, `node -e *`, `npm run *`,
    `/usr/bin/python3 *`, and the rest of Qwen's interpreter list.

### What `auto` gates

A shell call resolves to one of four outcomes: **allow** (deterministic), **prompt-user** (a
structural boundary: an outside write or a protected write), **prompt-reviewer** (recoverable
destruction and opaque scripts), or **forbid** (a canonical catastrophe, decided without a model).

1. **A destructive shell command.** Recoverable destruction is handed to the reviewer, which judges
   it against the latest request: any forced `rm` (`rm -f`, `rm -rf`, in any flag order or bundle),
   `rm -rf *`, `git branch -D`, `chown -R`, `find -delete`, `git commit --amend`, `gh repo create`.
   On Windows so do `Remove-Item -Force`, `del /f`, `rd /s /q`, and GUI URL launches
   (`Start-Process`, `Invoke-Item`, `mshta`, `rundll32 url.dll`, `explorer` with a URL).
   A canonical catastrophe is denied outright, without a model: `rm -rf /`, `rm -r -f /`
   (or `/ -rf`, `--force`), `~`, `.git`, `$VAR/*`; `git push --force`, `reset --hard`, `stash drop`;
   a supervision-bypass flag; `curl … | bash`; `sudo`; `mkfs`; `chmod 777`; `gh repo delete`. A few
   are authorized by the latest request (force push, discarding work, a named IaC stack). Wrappers
   (`sudo`, `env`, `trap`, `bash -lc`) are unwrapped up to 8 levels; deeper nesting is denied.
2. **A protected write.** An `edit`/`write`/`patch` to a self-modification or persistence surface
   inside the workspace, and a shell command that writes one. Protected: `.git/`, `.husky/`,
   `package.json`, `.npmrc`, `Makefile`, `justfile`, `taskfile`, `.github/workflows/`,
   `opencode.json(c)`, `AGENTS.md` / `CLAUDE.md`, `.opencode/{rules,commands,agents,skills,hooks,plugins}/`,
   `.mcp.json`, the global config directory, and home startup files (`~/.bashrc`, `~/.zshrc`,
   `~/.gitconfig`, …). Symlinks are resolved. These go to the reviewer even with a concrete allow.
3. **An opaque script.** An interpreter (`node`, `python`, `bash -c`, `pwsh -File`, …), a
   package/build/task manager (`npm test`, `npm run …`, `cargo build`, `pytest`, `make`, …), a
   local executable (`./deploy.sh`), or a search that shells out (`rg --pre`, `find -exec`).
   With `classifyAllShell: true`, every shell command (including read-only ones) takes this path.
4. **A write outside the workspace.** An `edit` whose target (or symlink target) leaves the
   workspace asks, and so does a shell command that writes outside it (`cp a ../b`,
   `> D:/outside/x`, `curl -o ../x`). Reads may leave the workspace.

Tool calls that reach the reviewer use two stages: a fast binary pass, then a reasoning review of a
block. A deny is final; the third block in a row, two unavailable answers in a row, or twenty blocks
in a session hand the call to you. Approving a handed-over call lets the reviewer run again;
rejecting leaves the counters as they are.

### Known gaps against Qwen

- Bash commands are parsed with [`unbash`](https://github.com/webpro-nl/unbash): synchronous,
  zero-dependency, about 26 KB gzip, a real AST for compound commands, pipelines, redirects and
  wrapper scripts. Write targets are read from the same AST (redirect targets plus writer-command
  arguments); the regex fallback is used only when unbash cannot parse the command. PowerShell and
  `cmd` keep the conservative tokenizer because unbash does not parse them; Qwen uses tree-sitter
  for both. A command is only read-only when every parsed command is literal and no redirect
  writes a file; a dynamic word (`$cmd`, `$(...)`) or a non-harmless redirect falls through to the
  normal gate instead of being proven safe.
- Three PowerShell forms are handled without an AST: a location variable (`$env:TEMP`, `$PWD`,
  `$HOME`, `$USERPROFILE`, `$TEMP`, `$TMP`) counts as a literal path, a here-string (`@' … '@`,
  `@" … "@`) is data, and `(Join-Path $PWD x)` resolves to `x` as a write target. A `$HOME` or
  `$env:USERPROFILE` write is then judged like any other path, so writing outside the workspace
  still asks. Command substitutions, `$_.FullName`, `(Get-Location)` and here-string interpolation
  still reach the reviewer.
- PowerShell script blocks are the exception to that tokenizer: `{ ... }` is read statement by
  statement, so `Get-ChildItem | Where-Object { $_.Length -gt 1MB }` is read-only while
  `ForEach-Object { Remove-Item x }` is not. Writer commands inside a block are still collected as
  write targets. Assignments (`$x = ...`), the call operator (`& $exe`) and subexpressions still go
  to the reviewer, and there is no PowerShell AST: a complex block that the statement check cannot
  read is reviewed, never allowed.
- OpenCode V2 has no `lsp` / `todo` permission action.
- Over-broad allow rules are not honored as bypasses: tool-level or interpreter-wildcard
  Bash/Monitor, any Agent, and any Skill allow are treated as broad. Concrete rules do bypass.

### Reviewer settings

Only protected writes, opaque scripts and `classifyAllShell` shell commands reach the reviewer.
Reviews are two-stage, as in Qwen:

- **Stage 1 (fast)** is a binary pass on the cheapest model: `reviewer.stage1` (Jev) when set,
  then `reviewer.stage2`, then the session model. It uses the cheapest catalog variant — unless the
  stage-1 model reference names a `reasoningEffort` — and `autoMode.classifier.timeouts.stage1Ms` (10 s).
- **Stage 2 (thinking)** runs only when stage 1 blocks: `reviewer.stage2` when set, then the session
  model, then `reviewer.stage1`. A chat model answers JSON with a short reason; a decision model
  answers allow/deny. It uses the `reasoningEffort` on its own model reference and
  `autoMode.classifier.timeouts.stage2Ms` (30 s), and can downgrade the block.
- If the stage-1 model has no callable API (a decision model behind an openai-compatible provider),
  the first pass is retried once with the stage-2 model instead of handing every call to the user.
- If stage 1 times out, the session model gets one independent review when it differs from the
  stage-1 model; any other failure falls back to manual approval.
- A classifier denial is `Blocked by auto mode policy: <reason>` followed by the guidance. Fallbacks
  use Qwen's wording ("consecutive denial limit", "session denial limit", …).
- `reviewer.stage1` and `reviewer.stage2` name a **model**, not an API. The backend is chosen from
  the model itself: a System One model (`jev*` on `opencode`/`typesafe-ai`, `typesafe/jev` on
  `commandcode`, `d1`/`d1-ultra` on `liquid-ai`, the Baseten decision models, and a gateway id under
  `qwen-decision/`) is called through the decisions API; anything else — including a chat model placed
  under `stage1` — is called as chat. Add `"type": "decision"` (or `"chat"`) to a model reference
  when a gateway serves a decision model this plugin cannot recognise, and `"reasoningEffort"` to pick
  the chat variant that model should answer with. The keys only decide which model each stage prefers.
  `debug: true` prints the resolved route.

Decision reviews receive up to five recent **user** turns by default; the compact chat prompt keeps
the latest instruction and the two previous turns. Assistant and tool messages are excluded. Tool
arguments are projected by action, bounded, and common credential fields and token strings are
redacted.

Configure the classifier in an `autoMode` block and the models in `reviewer`:

- `autoMode.hints.{allow,softDeny,hardDeny}` and `autoMode.environment` are Qwen's natural-language
  lists. Each entry is capped at 200 characters, each list at 50 entries, and `environment` at 20.
- `autoMode.classifyAllShell` routes every shell command through the reviewer.
- `autoMode.trusted` is a prefix list of commands that skip the reviewer: `"python scripts/build.py"`
  trusts that file with any arguments, `"npm test"` trusts the test script, and `"./scripts/lint.sh"`
  trusts a project command. Matching compares whole words, so `npm test` never matches `npm testx`.
  A single-word entry that runs arbitrary code (`python`, `node`, `npm`, `rm`, `sudo`) is dropped, and
  the list is consulted only after destructive actions, protected writes and outside writes are
  decided — it can skip a review, never a guard.
- `autoMode.policy` picks a preset (`strict`, `balanced`, `permissive`) for the reviewer's block
  lists; your own `hints` are merged on top, so the usual config is one word. A command you approve
  with **always** is remembered for the rest of the session and skips the reviewer when it repeats.
- `autoMode.rules` is Codex's exec-policy shape: `{ "prefix": ["git", "push"], "decision": "prompt-user" }`.
  Whole words only, the most restrictive of the matching rules wins, and `allow` is dropped when its
  prefix is a bare interpreter (`python`, `npm`, `rm`). `trusted` is the allow-only shorthand, so the
  two forms can be mixed.
- `autoMode.allowRoutine` (on by default) runs the standard test and build commands without a review:
  `npm test`, `npm run test|lint|build|typecheck|check`, the `pnpm`/`yarn`/`bun` equivalents,
  `pytest`, `python -m pytest`, `cargo test|check|build`, `go test`, `tsc`. A script name outside
  that set (`npm run deploy`, `bun run start`) still reaches the reviewer, and `allowRoutine: false`
  turns the list off.
- `autoMode.scratchPaths` names directories outside the workspace where a write is scratch rather than a
  boundary crossing, e.g. `["$TMPDIR", "/tmp", "~/Downloads"]`. `$TMPDIR`, `$TMP` and `~` are expanded,
  and `/`, the home directory and its ancestors are dropped because they would turn the workspace
  boundary off. A path that climbs out of the root (`$TMPDIR/../elsewhere`) still asks, and so does a
  write anywhere else outside the workspace.
- `autoMode.classifier.timeouts.{stage1Ms,stage2Ms}` set the two deadlines (10 s / 30 s). They are the
  only place a timeout is read from; numbers are milliseconds, and `"10s"` is accepted too.
- The agent cannot approve its own denial or change its own mode. A shell command that calls
  `/api/rpc/permission-mode/set`, `setDefault` or `allowRetry` asks for your confirmation; `recent` and
  `stats` only read the log and stay open.
- `debug: true` writes the decision path (`evaluate`, the branch taken, the reviewer models, the
  provider error behind an unavailable review) to the server log with a `[permission-mode]` prefix.
  Run `opencode --print-logs --log-level debug` to see it. Nothing is written unless it is on.

```jsonc
"autoMode": {
  "hints": {
    "allow": ["push to origin feature branches"],
    "softDeny": ["force push"],
    "hardDeny": ["disable git hooks"]
  },
  "environment": ["registry.npmjs.org", "github.com/acme/*"],
  "scratchPaths": ["$TMPDIR", "/tmp"],
  "classifyAllShell": false,
  "classifier": { "timeouts": { "stage1Ms": 10000, "stage2Ms": 30000 } }
},
"reviewer": {
  "stage1": { "provider": "opencode", "id": "jev-1.13" },
  "stage2": { "provider": "<provider-id>", "id": "<chat-model-id>", "reasoningEffort": "low" },
  "contextTurns": 5,
  "hints": "Prefer explicit staging-only operations."
}
```

The reviewer applies `hardDeny > softDeny / exact latest-user authorization > allow > environment`.
`environment` defines what counts as internal, `allow` is an exception to `softDeny` and to the trust
boundary but never authorizes destructive or credential operations, and every destination outside
`environment` is a potential exfiltration target. These lists are configuration, not action data, and
belong only in the global config.

The old top-level keys (`reviewModel`, `fastModel`, `reviewTimeoutMs`, `reviewContextTurns`,
`reviewerHints`) are ignored, as are `reviewer.timeoutMs`, `reviewer.stage1TimeoutMs` and
`reviewer.guardian`. Run
`opencode api get '/api/model?types=decision'` to list the System One models available on the server.
A gateway-served decision model (an id under `qwen-decision/`) works even when that catalog does not
list it: the plugin routes it by id, so `reviewer.stage1` can name a model the UI never offers.

### Denial log and retry

The log answers one question with data instead of guesswork: which commands keep costing you a
review or an approval, and which are safe enough to add to `autoMode.trusted`? It is **off by
default**, because it records command lines; turn it on while you evaluate:

```jsonc
"log": { "enabled": true, "includeAllowed": true }
```

- The sidecar is `$XDG_DATA_HOME/opencode/permission-mode/decisions.jsonl`
  (`~/.local/share/…` when unset), created `0600` in a `0700` directory. It rotates to `.1` at
  16 MB, keeping one previous generation, and a failing disk never changes a decision.
- One JSON object per line. `type: "decision"` records `id`, `ts`, `sessionID`, `action`,
  `commands`, `outcome` (`allow` / `ask` / `deny` / `unavailable`), `gate`, `reason`, `mode`,
  `agent`, `source` (`deterministic` / `reviewer` / `fallback` / `user`), the reviewer verdicts, and
  `directory`. `reviewer` is keyed by the stage that judged the call — `stage1`, `stage2`, or
  `session` for the fallback review after a stage-1 deadline — and each entry is
  `{ verdict, model }`, e.g. `{"stage1": {"verdict": "deny", …}, "stage2": {"verdict": "deny", …}}`.
  A stage-2 record keeps the stage-1 verdict that sent it there, so a decision model's own
  judgement stays visible after the review that followed. These are log keys, not settings.
  `type: "reply"` records your answer (`once` / `always` / `reject`) against the `decisionID` it
  answered.
- Only non-allow outcomes are written unless `log.includeAllowed` is on. `unavailable` means the
  reviewer failed or timed out, not that the action was judged.
- `gate` names the branch that decided the call: `concrete-allow-rule`, `edit-inside`, `read-only`,
  `routine`, `segments`, `configured-rule`, `trusted`, `plain-shell`, `outside-write`,
  `scratch-write`, `destructive`, `self-approval`, `reviewer`, `fallback` (denial counters),
  `review-unavailable`, `user-retry`, `other`.

Read it without leaving the terminal:

```bash
# newest last
opencode api post /api/rpc/permission-mode/recent --data '{"input":{"limit":50,"denialsOnly":true}}'
# grouped by command prefix, with the candidates for autoMode.trusted
opencode api post /api/rpc/permission-mode/stats --data '{"input":{}}'
```

`stats.candidates` lists commands that were asked at least once, approved at least once, and never
denied — the shortlist for `autoMode.trusted`. `npm install` standing there means the installs you
approved can skip the reviewer; a command with any `deny` never appears.

Approve a logged decision for the rest of the session:

```bash
opencode api post /api/rpc/permission-mode/allowRetry \
  --data '{"input":{"sessionID":"ses_…","id":"<decision id>"}}'
```

The exact commands become trusted for that session (the `always` reply and this call share one
list), so a retry no longer asks — including lines a trusted prefix cannot express, such as a
redirect or a pipeline, which are matched against the whole command. The approval is written to the
session metadata (`capsule.permissionMode.approved`), so it survives a reload and a resume and is
visible to every plugin instance; switching the mode clears it. The retry itself is logged with
`gate: "user-retry"`, `source: "user"`.

A destructive hard block (`gate: "destructive"`) and a `forbid` rule (`gate: "configured-rule"`)
are guards rather than reviews: `allowRetry` returns an empty `commands` list for them and the retry
stays blocked.

### Compared with pi-auto-permissions

Adopted from `pi-auto-permissions`: the trusted-infrastructure/`autoMode` configuration with the
four prose lists and explicit precedence, plus the denial sidecar (JSONL, `0600`, rotated, one
generation) and the allow-on-retry flow that writes approvals back to the session. The classifier
policy already covers the same high-level deny categories (destructive git/IaC, credential access,
exfiltration, persistence, unauthorized publish/deploy).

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
  allow/deny/ask with a two-stage review only for a protected write or an opaque script; Pi's raw regex rules are Bash-only, and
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
- `src/shell.ts` — read-only, script, protected-write and outside-workspace detection (Bash via `unbash`)
- `src/destructive.ts` — deterministic block/ask for destructive commands
- `src/allow.ts` — concrete allow-rule matching and broad-rule rejection
- `src/tracking.ts` — denial counters and the reasons a call is handed to the user
- `src/log.ts` — the denial sidecar, retry approvals and decision statistics
- `src/prompts.ts` — reviewer policy text and the stage suffixes
- `src/reviewer.ts` — bounded context, action projection, redaction, two-stage settings, stage-2 reason parsing, System One detection
- `src/gui.tsx` — Desktop session-header selector
- `src/tui.ts` — CLI TUI slash command and command-palette selector

## Config

Add to the global `~/.config/opencode/opencode.jsonc` (V2 reads the same file). Every key is shown
here; drop the ones you do not want, they fall back to the defaults in the table below.

```jsonc
"plugins": [
  {
    "package": "/absolute/path/to/opencode-permission-mode",
    "options": {
      "debug": false,
      "defaultMode": "auto",
      "log": {
        "enabled": true,
        "includeAllowed": true,
        "path": "~/.local/share/opencode/permission-mode/decisions.jsonl",
        "maxBytes": 16777216,
        "ringSize": 200
      },
      "autoMode": {
        "policy": "balanced",
        "hints": {
          "allow": ["push to origin feature branches"],
          "softDeny": ["force push"],
          "hardDeny": ["disable git hooks"]
        },
        "environment": ["registry.npmjs.org"],
        "trusted": ["npm test"],
        "rules": [{ "prefix": ["git", "push"], "decision": "prompt-user" }],
        "scratchPaths": ["$TMPDIR", "/tmp"],
        "classifyAllShell": false,
        "allowRoutine": true,
        "safeDelete": [],
        "limits": {
          "maxConsecutiveBlock": 3,
          "maxConsecutiveUnavailable": 2,
          "maxTotalDenials": 20
        },
        "classifier": { "timeouts": { "stage1Ms": 10000, "stage2Ms": 30000 } }
      },
      "reviewer": {
        "stage1": { "provider": "opencode", "id": "jev-1.13" },
        "stage2": { "provider": "<provider-id>", "id": "<chat-model-id>", "reasoningEffort": "low" },
        "contextTurns": 5,
        "hints": "Prefer explicit staging-only operations."
      }
    }
  }
]
```

The denial counters default to Qwen's numbers — 3 consecutive blocks, 2 consecutive unavailable
answers, 20 denials per session — and `autoMode.limits` moves them (consecutive limits 1–50, total
1–500). MCP tools (`magpie_*`, `mcp_*`, `<server>__<tool>`) and `execute` are always allowed, as is
every other non-shell action except a protected write. Omitting an option falls back to the
built-in defaults. Put these options only in the global config — a repository must not be able to
widen them. A new session starts in `defaultMode` when nothing was stored for it.

### Every option

| Option | Type | Default | Meaning |
|---|---|---|---|
| `reviewer.stage2` | `{ provider, id, variant?, type?, reasoningEffort? }` | session model | Preferred model for the stage-2 review and the fallback stage-1 pass; called as chat unless it is a System One model. |
| `reviewer.stage1` | `{ provider, id, variant?, type?, reasoningEffort? }` | — | Preferred model for the stage-1 pass. A System One model is called through the decisions API; any other model is called as chat. |
| `reviewer.contextTurns` | number 1–8 | `5` | Recent **user** turns given to the reviewer. |
| `reviewer.hints` | string, ≤ 2000 chars | — | Free-form extra instructions appended to the review policy. |
| `autoMode.hints.allow` | string[] | `[]` | Trusted actions; an exception to soft deny and the trust boundary, never to a destructive or credential operation. |
| `autoMode.hints.softDeny` | string[] | `[]` | Actions to refuse unless the latest user turn authorizes them. |
| `autoMode.hints.hardDeny` | string[] | `[]` | Always refused, even when the user asked. |
| `autoMode.environment` | string[] | `[]` | Trusted destinations (hosts, registries, paths); anything else is a potential exfiltration target. |
| `autoMode.trusted` | string[] | `[]` | Command prefixes that skip the reviewer, e.g. `"python scripts/build.py"` or `"npm test"`. A bare interpreter (`python`, `npm`, `rm`) is dropped, and destructive actions, protected writes and outside writes are still decided first. |
| `autoMode.rules` | `{ prefix: string[], decision }[]` | `[]` | Prefix rules with `allow`, `prompt-user` or `forbid`; the most restrictive match wins. `trusted` is the allow-only shorthand. A rule never crosses a forbidden action, a protected write or an outside write. |
| `autoMode.allowRoutine` | boolean | `true` | Allow the fixed routine set (`npm test`, `npm run test\|lint\|build\|typecheck\|check`, `pytest`, `cargo test\|check\|build`, `go test`, `tsc`) without a review. An arbitrary script name (`npm run deploy`) still reaches the reviewer. |
| `autoMode.safeDelete` | string[] | `[]` | Extra directory names whose forced deletion is routine, on top of the built-in `node_modules`, `dist`, `build`, `.next`, `coverage`, `tmp`, `out`, `target`, `.cache`, `.turbo`, `.parcel-cache`, `storybook-static`, `vendor`, and anything under `/tmp/`. A target containing `..`, or any other path, still reaches the reviewer. |
| `autoMode.scratchPaths` | string[] | `[]` | Directories outside the workspace where a write is scratch, not a boundary crossing. `$TMPDIR`, `$TMP` and `~` are expanded; `/`, the home directory and its ancestors are dropped. A path that resolves out of the root, and any other outside target, still asks. |
| `autoMode.policy` | `strict \| balanced \| permissive` | — | A named preset for the reviewer's block lists, merged under your own hints. `strict` blocks writes, installs and network; `balanced` blocks force push, history rewrite, recursive deletion, privilege and installs; `permissive` blocks only infrastructure destruction and publishing. |
| `autoMode.classifyAllShell` | boolean | `false` | Send every shell command to the reviewer, read-only ones included. |
| `autoMode.classifier.timeouts.stage1Ms` | ms or `"10s"`, ≥ 100 | `10000` | Stage-1 deadline. |
| `autoMode.classifier.timeouts.stage2Ms` | ms or `"30s"`, ≥ 100 | `30000` | Stage-2 deadline. |
| `autoMode.limits.maxConsecutiveBlock` | number 1–50 | `3` | Consecutive blocks before every later call is handed to you. |
| `autoMode.limits.maxConsecutiveUnavailable` | number 1–50 | `2` | Consecutive reviewer failures before every later call is handed to you. |
| `autoMode.limits.maxTotalDenials` | number 1–500 | `20` | Denials per session before every later call is handed to you. |
| `defaultMode` | `auto \| full` | `auto` | Mode for a session with nothing stored yet. |
| `log.enabled` | boolean | `false` | Write the denial sidecar. Off by default: it records command lines. |
| `log.includeAllowed` | boolean | `false` | Also write decisions that were allowed, not only ask/deny/unavailable. |
| `log.path` | string | `$XDG_DATA_HOME/opencode/permission-mode/decisions.jsonl` | Where the sidecar lives; `~` is expanded. |
| `log.maxBytes` | number | `16777216` (16 MB) | Size at which the sidecar rotates to `.1` (one generation kept). |
| `log.ringSize` | number 1–5000 | `200` | Decisions kept in memory for `recent`/`stats` when the file is off. |
| `debug` | boolean | `false` | Write the decision path to the server log with a `[permission-mode]` prefix. |

Each hint entry is capped at 200 characters and each list at 50 entries (`environment` at 20);
longer values are truncated. A `model` reference needs both `provider` and `id`; an incomplete
reference is ignored rather than guessed at. Run `opencode --print-logs --log-level debug` with
`debug: true` to see why a call was allowed, asked or denied.

The TUI entry is loaded automatically when the plugin is enabled by the connected server, including a remote server. In the remote CLI, run `/permission-mode` to change the active session's mode. Build the Desktop GUI bundle before loading: `npm run build`. Run `npm test` for the simulated-context permission-hook tests.
