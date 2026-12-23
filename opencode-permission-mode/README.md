# opencode-permission-mode

Session-scoped permission presets with a Desktop session-header selector and a CLI TUI command.

## Modes

| Mode | Behaviour |
|---|---|
| `auto` (自动审批, default) | A three-step cascade. Deterministic classification proves a call safe, catastrophic or a boundary only you may cross; anything it cannot prove goes to a two-stage reviewer; the call comes to you only when the model cannot conclude. Reads (credential paths excepted), in-workspace edits, `question`, web, subagents, MCP and code mode are allowed without a model. |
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
- A read outside the workspace: reading is not a boundary crossing. A credential path is the
  exception, and it is denied for every tool (see below).
- A shell command that is read-only. A printing `sed` (`sed -n '1,20p' file`) and `sleep` count as
  read-only; `sed -i` and a script that can write or run something (`w`, `e`, `s///e`) do not.
- A flag that writes or runs something is its own decision, and the command name does not cover it.
  `sort -o out.txt`, `uniq in out.txt`, `tsort in out.txt`, `base64 -o out.txt` and
  `git log --output=out.txt` name a file: it is a write target like any redirect, so an outside
  path asks. `date -s`, `find -delete`, `find -fprint`, `git -c core.pager=…`, `git --paginate`,
  `tar --to-command=…`, `tar --use-compress-program=…`, `sort --compress-program=…`, `awk -f` and
  an `awk` program that calls `system()` or redirects inside the program are always reviewed, even
  when a rule or a trusted prefix names the command. So is a wrapper that runs a writing or
  executing command it was handed on stdin: `find . -name '*.log' | xargs rm`,
  `xargs -I {} cp {} /tmp/x`, `parallel rm ::: a b`. A `xargs` line that runs a reading command
  (`xargs grep -l foo`) is still judged on its own.
- A routine build or test command from the built-in table: `pytest`, `tsc`, `python -m pytest`,
  `cargo test|check|build`, `go test`, `npx tsc|eslint|vitest|jest`,
  `mvn|mvnw compile|test|package|verify|install` and the build-only plugin goals (never `deploy`,
  `release:*` or `dependency:get`),
  `npm|pnpm|yarn|bun test|run test|lint|build|typecheck|check|compile|verify`,
  `flutter test|analyze|build|clean|doctor|devices`, `dart analyze|format|test`. A publisher name
  (`npm run deploy`) is not routine. A leading `NAME=value` run, a quoted executable and an output
  redirect do not change what the line runs, so `JAVA_HOME=/x mvn -o compile > build.log` is routine.
- A chain of independent commands when every command in it is proven on its own, such as
  `npm test 2>&1 | grep -E 'pass|fail'` or `git status && git log --oneline -1`. The line is
  split at its top level, so each `|`, `&&`, `||` or `;` element is judged separately. A block,
  loop, `!` negation, subshell, command substitution or backtick is one decision and is left whole
  for the reviewer.
- A **concrete** `allow` rule from the agent config, even for a shell script: it is your own
  decision. It does not bypass a protected write or `git commit --amend`. Broad rules never
  bypass:
  - any `Agent` or `Skill` allow;
  - tool-level `Bash` / `Bash(*)` / `Bash()` or `Monitor`;
  - an interpreter with a wildcard: `python`, `python:*`, `python *`, `node -e *`, `npm run *`,
    `/usr/bin/python3 *`, and the rest of Qwen's interpreter list.
- An `allow` entry in `autoMode.rules`, and an exact command or path you already approved with
  **always** — again your own decisions, never a guard.

Anything else is `unknown`: a custom command (`git push`, `git commit`, `npm ls`), an opaque
script (an interpreter, a package manager, `./deploy.sh`, `rg --pre`, `find -exec`), a write or an
execution hidden behind a flag (`git -c core.pager=…`, `tar --to-command=…`, `date -s`), a shell
write inside the workspace, or a tool call the plugin has never seen.

### How `auto` decides

Every call runs the same three steps, in this order. The classifier is one file
(`src/classify.ts`); nothing below it depends on the mode except the early return for `full`.

1. **Classify, from the call alone.** The verdict is one of four:
   - **allow** — proven safe: a read-only command, a routine build/test, an in-workspace edit,
     a chain whose every part is proven, a command your own configuration trusts, or any
     non-shell action (`question`, web, subagents, MCP, code mode).
   - **deny** — proven catastrophic, with no model and no human: `rm -rf /`, `git push --force`,
     `git reset --hard`, `stash drop`, `sudo`, `mkfs`, `chmod 777`, `curl … | bash`, a
     supervision-bypass flag, `gh repo delete`, or a `forbid` prefix rule. `git checkout` and
     `git restore` that name paths (`git checkout -- <paths>`, `git checkout <rev> -- <paths>`,
     `git restore <paths>`, `git restore --source <rev> <paths>`) overwrite the working tree and
     discard uncommitted work, so they are denied the same way. A few are authorized by
     your latest request (force push, discarding work, a named IaC stack). Wrappers (`sudo`, `env`,
     `trap`, `bash -lc`) are unwrapped up to 8 levels; deeper nesting is denied. A credential path
     is denied the same way, for every tool: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`,
     `~/.config/gh`, `~/.config/gcloud`, an env file (`.env`, but not `.env.example`), a
     private-key or keystore name, `~/.npmrc`, `~/.netrc`, `.git-credentials`, `auth.json`, and the
     shell-history files. The path is found in an argument, a redirect, a `--flag=value` or an
     `@file` upload (`curl -d @.env`, `gh api -f x=@.env`), so `cat`, `cp`, `curl -T` and `sed` are
     all blocked, and the block reads the symlink target too.
     A file-name pattern only counts outside the workspace, so a test fixture named `key.pem` stays
     readable. This block never escalates to a prompt and cannot be approved. Writing into a disk
     or kernel device (`/dev/sda`, `/dev/rdisk2`, `/dev/nvme0n1`, `/dev/mem`) is denied the same
     way; every other `/dev` write is a device write, not a boundary crossing, so `2>/dev/null`,
     `> /dev/stdout` and `> /dev/full` are ordinary and never ask.
   - **ask** — a boundary only you may cross: a write outside the workspace, a write to a
     protected file, and changing the permission mode or approving a retry.
   - **unknown** — nothing proved it either way: an opaque script, a custom command, a shell
     write inside the workspace, a tool call the plugin has not seen.
2. **Review, only for `unknown`.** Two stages: a fast binary pass, then one reasoning review of a
   block that may downgrade it. A deny is final.
3. **You.** The call comes to you when the model cannot conclude: no model configured, a
   deadline, an unusable verdict, a backend the runtime cannot call, or the same exact call
   already denied and retried. Nothing else escalates to you.

Protected files are `.git/`, `.husky/`, `package.json`, `.npmrc`, `Makefile`, `justfile`,
`taskfile`, `.github/workflows/`, `opencode.json(c)`, `AGENTS.md` / `CLAUDE.md`,
`.opencode/{rules,commands,agents,skills,hooks,plugins}/`, `.mcp.json`, the global config
directory, and home startup files (`~/.bashrc`, `~/.zshrc`, `~/.gitconfig`, …). Symlinks are
resolved. A write there is the user's decision even with a concrete allow rule.

The third block in a row, two unavailable answers in a row, or twenty blocks in a session hand
the call to you as well. Approving a handed-over call lets the reviewer run again; rejecting
leaves the counters as they are.

### Known gaps against Qwen

- Bash commands are parsed with [`unbash`](https://github.com/webpro-nl/unbash): synchronous,
  zero-dependency, about 26 KB gzip, a real AST for compound commands, pipelines, redirects and
  wrapper scripts. Write targets are read from the same AST (redirect targets plus writer-command
  arguments); the regex fallback is used only when unbash cannot parse the command. PowerShell and
  `cmd` keep the conservative tokenizer because unbash does not parse them; Qwen uses tree-sitter
  for both. A command is only read-only when every parsed command is literal and no redirect
  writes a file; a dynamic word (`$cmd`, `$(...)`) or a non-harmless redirect falls through to the
  normal gate instead of being proven safe. In that gate a dynamic command name (`"$BIN" auth`,
  `$CMD ...`) or an environment-assignment prefix (`PATH=… ls`) is treated as a script and reaches
  the reviewer, while a dynamic argument still follows the ordinary gates (so `cat $(whoami)` is
  still a plain shell command).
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

Only calls the classifier returns as `unknown` reach the reviewer. Reviews are two-stage:

- **Stage 1 (fast)** is a binary pass on the cheapest model: `reviewer.stage1` (Jev) when set,
  then `reviewer.stage2`, then the session model. It uses the cheapest catalog variant unless the
  stage-1 model reference names a `reasoningEffort`, and has a fixed 10 s deadline.
- **Stage 2 (thinking)** runs only when stage 1 blocks: `reviewer.stage2` when set, then the session
  model, then `reviewer.stage1`. A chat model answers JSON with a short reason; a decision model
  answers allow/deny. It uses the `reasoningEffort` on its own model reference, has a fixed 30 s
  deadline, and can downgrade the block.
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

Configure the gate in an `autoMode` block and the models in `reviewer`:

- `autoMode.rules` uses the same shape as OpenCode's native permissions, so one rule can move
  between the two tables: `{ "action": "shell", "resource": "git push", "effect": "prompt-user" }`.
  `action` may be omitted (it defaults to the shell; `shell`, `bash` and `*` are accepted).
  `resource` is a command prefix, not a glob: every word must match and the arguments after it are
  free, which a trailing ` *` spells the native way. Any other `*` is refused, as are shell syntax
  and a single-word `allow` whose command is a bare interpreter (`python`, `npm`, `rm`).
  `effect` is `allow`, `prompt-user` or `forbid`, and the most restrictive match among the rules
  that apply wins. Matching compares whole words, so `npm test` never matches `npm testx`. A rule
  proves a command, not a line, and the two directions are not symmetric: an `allow` applies only
  when every segment of a `&&`, `|` or `;` chain begins with its prefix (a line the tokenizer
  cannot split is never allowed by a rule), while a `forbid` or `prompt-user` applies as soon as
  one segment — or the whole line, when it cannot be split — begins with its prefix. A boundary is
  crossed by a single segment, so a chain must not carry it past the rule that names it. An `allow`
  rule is consulted only after destructive actions, boundary writes and protected writes are
  decided — a rule can skip a review, never a guard.
- A command you approve with **always** — or a path you approve that way — is remembered for the
  rest of the session and is allowed when it repeats. A plain command matches by whole-word prefix
  (`npm test` also covers `npm test -- --watch`); a command with quotes, redirects or a pipeline,
  and a file path, match by value. The list lives in the session
  (`capsule.permissionMode.approved`), survives a reload and a resume, and is cleared when you
  switch modes; use `autoMode.rules` for a rule that outlives the session.
- **OpenCode's own permission rules sit in front of the gate.** A concrete native `allow` is your
  own decision, so one line as an agent `permissions` entry opens `make test` or `npm run dev`:

  ```jsonc
  "permissions": [
    { "action": "shell", "resource": "make test *", "effect": "allow" },
    { "action": "shell", "resource": "npm run dev *", "effect": "allow" }
  ]
  ```

  A rule ending in ` *` also matches the command without arguments, the last matching rule wins, and
  `deny` outranks everything the gate would do. Write narrow allows: `git *` and `gh *` are broad
  enough to hide a guard, so the plugin still runs the destructive, protected-write and outside-write
  checks before it honours a native `allow`. `deny` / `ask` rules are decided by OpenCode before the
  classifier runs. `autoMode.rules` is the same shape with one deliberate difference: it is a fast
  lane after the guards, so it cannot open a catastrophe — prefer it for allow rules.
- `autoMode.inlineScripts` decides whether `node -e`, `node -p`, `node - <<EOF` and
  `python -c`/`python - <<EOF` programs are checked instead of always reviewed. `"read-only"` lets an
  inline program that names no
  write, child-process or network call pass the read-only gate; anything that mentions one, and any
  command the log truncated, still reaches the reviewer. The default is off, because the check is a
  static scan of the text and a string-built call bypasses it — `fs["write"+"FileSync"]`,
  `"os.system"` assembled at runtime, or a write hidden behind a variable is not seen — and the
  plugin's rule is that a miss falls through to the reviewer, never to an allow.
- `autoMode.scratchPaths` names directories outside the workspace where a write is scratch rather than a
  boundary crossing, e.g. `["$TMPDIR", "/tmp"]`. `$TMPDIR`, `$TMP` and `~` are expanded, and `/`,
  the home directory and its ancestors are dropped because they would turn the workspace boundary
  off. A path that climbs out of the root (`$TMPDIR/../elsewhere`) still asks, and so does a write
  anywhere else outside the workspace. Only add a directory if it is a system temporary area that
  the workspace does not own: never a home directory or a repository, because a `.git/hooks`,
  `.npmrc` or config file written there still runs or configures code.
- `autoMode.safeDelete` adds directory names whose forced deletion is routine, on top of the
  built-in set (`node_modules`, `dist`, `build`, …).
- The agent cannot approve its own denial or change its own mode. A shell command that calls
  `/api/rpc/permission-mode/set`, `setDefault` or `allowRetry` asks for your confirmation; `recent` and
  `stats` only read the log and stay open.
- `debug: true` writes the decision path (`evaluate`, the classifier verdict, the reviewer models, the
  provider error behind an unavailable review) to the server log with a `[permission-mode]` prefix.
  Run `opencode --print-logs --log-level debug` to see it. Nothing is written unless it is on.

```jsonc
"autoMode": {
  "scratchPaths": ["$TMPDIR", "/tmp"],
  "rules": [
    // A rule proves the command line, not the program it runs. Allow a script
    // you would run yourself, with its arguments; a rule on an interpreter
    // would approve whatever that interpreter is later pointed at.
    { "resource": "npm run lint", "effect": "allow" },
    { "resource": "npm test", "effect": "allow" },
    { "resource": "git push", "effect": "prompt-user" },
    { "resource": "terraform destroy", "effect": "forbid" }
  ]
},
"reviewer": {
  "stage1": { "provider": "opencode", "id": "jev-1.13" },
  "stage2": { "provider": "<provider-id>", "id": "<chat-model-id>", "reasoningEffort": "low" },
  "contextTurns": 5
}
```

Every option here is optional. Without `reviewer.stage1`/`stage2` the session model judges the
calls the classifier could not prove, so the shortest useful config is `{ "defaultMode": "auto" }`.
The gate itself is fixed: a change to how a command is decided is a code change, not a config key.

The old top-level keys (`reviewModel`, `fastModel`, `reviewTimeoutMs`, `reviewContextTurns`,
`reviewerHints`) are ignored, as are `reviewer.timeoutMs`, `reviewer.stage1TimeoutMs` and
`reviewer.guardian`. Run
`opencode api get '/api/model?types=decision'` to list the System One models available on the server.
A gateway-served decision model (an id under `qwen-decision/`) works even when that catalog does not
list it: the plugin routes it by id, so `reviewer.stage1` can name a model the UI never offers.

### Denial log and retry

The log answers one question with data instead of guesswork: which commands keep costing you a
review or an approval, and which are safe enough to add to `autoMode.rules`? It is **off by
default**, because it records command lines; turn it on while you evaluate:

```jsonc
"log": { "enabled": true, "includeAllowed": false, "maxBytes": 4194304 }
```

- The sidecar is `$XDG_DATA_HOME/opencode/permission-mode/decisions.jsonl`
  (`~/.local/share/…` when unset), created `0600` in a `0700` directory. It rotates to `.1` at
  4 MB, keeping one previous generation, and a failing disk never changes a decision.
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
- A deny, a hand-over and a reply are always written. An allow is written only when a reviewer
  produced it — that is the call that cost a model request, and the one worth counting. A
  deterministic allow (a read, a routine check, a rule, an edit inside the workspace) is not
  written, because the code already explains it; `log.includeAllowed` writes those too.
  `unavailable` means the reviewer failed or timed out, not that the action was judged.
- `gate` names the branch that decided the call: `concrete-allow-rule`, `edit-inside`, `read-only`,
  `routine`, `segments`, `configured-rule`, `trusted`, `plain-shell`, `outside-write`,
  `scratch-write`, `destructive`, `sensitive-path`, `self-approval`, `reviewer`, `fallback`
  (denial counters), `review-unavailable`, `user-retry`, `other`.

Read it without leaving the terminal:

```bash
# newest last
opencode api post /api/rpc/permission-mode/recent --data '{"input":{"limit":50,"denialsOnly":true}}'
# grouped by command prefix, with the candidates for autoMode.rules
opencode api post /api/rpc/permission-mode/stats --data '{"input":{}}'
```

`stats.candidates` lists shell commands that were asked at least once, approved at least once, and never
denied — the shortlist for `autoMode.rules`, written as
`{ "resource": "<prefix>", "effect": "allow" }`. `stats.commands` covers shell actions only; non-shell
gates still appear in `stats.gates` and `stats.outcomes`. `npm install` standing there means the installs you
approved can skip the reviewer; a command with any `deny` never appears. A candidate becomes an
`allow` rule, so it covers only a line whose every segment begins with that prefix: split a compound
line into one candidate per segment, since a prefix that misses a segment does not allow the line.

Approve a logged decision for the rest of the session:

```bash
opencode api post /api/rpc/permission-mode/allowRetry \
  --data '{"input":{"sessionID":"ses_…","id":"<decision id>"}}'
```

The exact commands become trusted for that session (the `always` reply and this call share one
list), so a retry no longer asks — including lines a rules prefix cannot express, such as a
redirect or a pipeline, which are matched against the whole command. The approval is written to the
session metadata (`capsule.permissionMode.approved`), so it survives a reload and a resume and is
visible to every plugin instance; switching the mode clears it. The retry itself is logged with
`gate: "user-retry"`, `source: "user"`.

A destructive hard block (`gate: "destructive"`), a `forbid` rule (`gate: "configured-rule"`) and
a credential path (`gate: "sensitive-path"`) are guards rather than reviews: `allowRetry` returns an
empty `commands` list for them and the retry stays blocked.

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

- `src/index.ts` — server part: RPC, default mode, new-session initialization, the `auto` hook that dispatches a classify verdict and a reviewer outcome
- `src/rpc.ts` — `PermissionModeCapsule` contract
- `src/tui.tsx` — CLI TUI slash command and command-palette selector
- `gui/plugin.toml` — Desktop GUI manifest (Psychoscript, no build step)
- `gui/init.js` — Desktop session-header selector using native Menu, Dialog, Toast, and server RPC
- `gui/locales/` — Desktop UI messages (`en.json`, `zh.json`)
- `src/log.ts` — the denial sidecar, retry approvals and decision statistics
- `src/core/` — the deterministic layer, pure and free of `ctx` and I/O:
  - `classify.ts` — the whole deterministic step: `classify()` proves a call safe, catastrophic or a user boundary, and returns `unknown` for everything else
  - `presets.ts` — rule sets
  - `paths.ts` — workspace and symlink checks, env and credential path helpers
  - `shell/` — read-only, script, protected-write and outside-workspace detection (Bash via `unbash`): `index.ts` is the barrel, `tokens.ts` tokenises and parses, `readonly.ts` decides read-only commands, `flags.ts` holds the flags that write or run a program, `writes.ts` finds write targets, `scripts.ts` recognises opaque scripts
  - `destructive.ts` — deterministic block/ask for destructive commands
  - `allow.ts` — concrete allow-rule matching and broad-rule rejection
  - `routine.ts` — the built-in routine build/test command table
  - `rules.ts` — prefix-rule parsing and matching
  - `trusted.ts` — remembered-command entries and the prefix matcher used for them
- `src/review/` — the model layer:
  - `review.ts` — the two-stage reviewer: model selection, route cache, stage-1/stage-2 calls, timeouts and the reviewer provenance
  - `reviewer.ts` — bounded context, action projection, redaction, two-stage settings, stage-2 reason parsing, System One detection
  - `prompts.ts` — reviewer policy text and the stage suffixes
  - `tracking.ts` — denial counters and the reasons a call is handed to the user

## Config

Add to the global `~/.config/opencode/opencode.jsonc` (V2 reads the same file). The block below is the
whole minimal setup: the gate itself is in code, so a normal command is allowed with no configuration
at all. Every other key is an optional override, listed in the table below.

```jsonc
"plugins": [
  {
    "package": "/absolute/path/to/opencode-permission-mode",
    "options": {
      "defaultMode": "auto",
      "log": { "enabled": true, "maxBytes": 4194304 },
      "autoMode": {
        "inlineScripts": "read-only",
        "scratchPaths": ["$TMPDIR", "$TMP"],
        "safeDelete": [".dart_tool"]
      },
      "reviewer": {
        "stage1": { "provider": "opencode", "id": "jev-1.13" },
        "stage2": { "provider": "<provider-id>", "id": "<chat-model-id>", "reasoningEffort": "low" }
      }
    }
  }
]
```

- `defaultMode` and `log` are the only operational keys.
- `autoMode.inlineScripts` is the one gate worth turning on: a read-only `node -e` / `python -c`
  then passes without a review.
- `autoMode.routine` is not a thing: the routine set is in the code, and a project's own commands are
  added with a `permissions` rule (`{ "action": "shell", "resource": "make test *", "effect": "allow" }`),
  which skips the reviewer without any plugin option.
- `scratchPaths` and `safeDelete` only widen two boundary lists; leave them out for the defaults.
- `reviewer.stage1` / `stage2` name the models for the calls the code could not decide. Without them
  the session model is used, so a config can be as short as `{ "defaultMode": "auto" }`.
- `autoMode.rules` is the allowlist and prefix table for commands you have already decided to trust. They are optional by design: they can prove a call safe or pin a
  boundary, but they never cross a guard.
- `autoMode.inlineScripts`, `safeDelete` and `scratchPaths` are the three exceptions to the fixed
  gate that are worth configuring per machine.

The denial counters are fixed at Qwen's numbers — 3 consecutive blocks, 2 consecutive unavailable
answers, 20 denials per session. MCP tools (`magpie_*`, `mcp_*`, `<server>__<tool>`) and `execute`
are always allowed, as is every other non-shell action except a protected write. Omitting an option
falls back to the built-in defaults. Put these options only in the global config — a repository must
not be able to widen them. A new session starts in `defaultMode` when nothing was stored for it.

### Every option

| Option | Type | Default | Meaning |
|---|---|---|---|
| `reviewer.stage2` | `{ provider, id, variant?, type?, reasoningEffort? }` | session model | Preferred model for the stage-2 review and the fallback stage-1 pass; called as chat unless it is a System One model. |
| `reviewer.stage1` | `{ provider, id, variant?, type?, reasoningEffort? }` | — | Preferred model for the stage-1 pass. A System One model is called through the decisions API; any other model is called as chat. |
| `reviewer.contextTurns` | number 1–8 | `5` | Recent **user** turns given to the reviewer. |
| `autoMode.rules` | `{ action?, resource, effect }[]` | `[]` | Prefix rules in OpenCode's permission shape: `resource` is a command prefix (`"npm test"`, or `"docker compose up *"` for the native spelling), `action` may be omitted, and `effect` is `allow`, `prompt-user` or `forbid`; the most restrictive match wins. A wildcard other than the trailing ` *`, shell syntax and a bare-interpreter `allow` are dropped. A rule never crosses a forbidden action, a protected write or an outside write. |
| `autoMode.inlineScripts` | `"off"` \| `"read-only"` | `"off"` | Check `node -e`, `node -p`, `node - <<EOF` and `python -c`/`python - <<EOF` programs against a write / child-process / network deny list instead of always reviewing them. `"read-only"` lets a program that mentions none of those pass the read-only gate. |
| `autoMode.safeDelete` | string[] | `[]` | Extra directory names whose forced deletion is routine, on top of the built-in `node_modules`, `dist`, `build`, `.next`, `coverage`, `tmp`, `out`, `target`, `.cache`, `.turbo`, `.parcel-cache`, `storybook-static`, `vendor`, and anything under `/tmp/`. Each segment of the target is checked, so `rm -rf packages/ui/dist` is routine. A target containing `..`, or one with no such segment, still reaches the reviewer. |
| `autoMode.scratchPaths` | string[] | `[]` | Directories outside the workspace where a write is scratch, not a boundary crossing. `$TMPDIR`, `$TMP` and `~` are expanded; `/`, the home directory and its ancestors are dropped. A path that resolves out of the root, and any other outside target, still asks. |
| `defaultMode` | `auto \| full` | `auto` | Mode for a session with nothing stored yet. |
| `log.enabled` | boolean | `false` | Write the denial sidecar. Off by default: it records command lines. |
| `log.includeAllowed` | boolean | `false` | Also write the deterministic allows (read-only, routine, rule, in-workspace edit). Off by default: an allow a reviewer produced is always written, because that is the call that cost a model request. |
| `log.path` | string | `$XDG_DATA_HOME/opencode/permission-mode/decisions.jsonl` | Where the sidecar lives; `~` is expanded. |
| `log.maxBytes` | number | `4194304` (4 MB) | Size at which the sidecar rotates to `.1` (one generation kept). |
| `log.ringSize` | number 1–5000 | `200` | Decisions kept in memory for `recent`/`stats` when the file is off. |
| `debug` | boolean | `false` | Write the decision path to the server log with a `[permission-mode]` prefix. |

A `model` reference needs both `provider` and `id`; an incomplete
reference is ignored rather than guessed at. Run `opencode --print-logs --log-level debug` with
`debug: true` to see why a call was allowed, asked or denied.

The TUI entry is loaded automatically when the plugin is enabled by the connected server, including a remote server. In the remote CLI, run `/permission-mode` to change the active session's mode. The Desktop GUI is a Psychoscript plugin loaded directly from `gui/plugin.toml`; it needs no build step. Run `npm run typecheck` and `npm test` for checks and simulated-context permission-hook tests.
