import assert from "node:assert/strict"
import test from "node:test"
import {
  commandSegments,
  isReadOnlyCommand,
  runsUnknownScript,
  writesOutsideWorkspace,
  writesProtectedPath,
} from "../dist-test/shell.js"

test("unbash splits compound commands for the read-only check", () => {
  assert.equal(isReadOnlyCommand("git status && git diff"), true)
  assert.equal(isReadOnlyCommand("git status && rm -rf /"), false)
  assert.equal(isReadOnlyCommand("if ls; then git status; fi"), true)
  assert.equal(isReadOnlyCommand("if ls; then node app.js; fi"), false)
  assert.equal(isReadOnlyCommand("ls 2>&1"), true)
  assert.equal(isReadOnlyCommand("cat file > out"), false)
  assert.equal(isReadOnlyCommand('cat "C:\\Program Files\\x\\README.md"'), true)
  // A location variable is still a path; a command substitution is not.
  assert.equal(isReadOnlyCommand('cat "$HOME/x"'), true)
  assert.equal(isReadOnlyCommand('cat "$(whoami)/x"'), false)
  assert.equal(isReadOnlyCommand('cat "$HOME/.ssh/id_rsa"'), false)
  assert.equal(isReadOnlyCommand("FOO=bar ls"), false)
  assert.equal(isReadOnlyCommand("Get-ChildItem -Recurse -File"), true)
})

test("unbash finds scripts in nested shell syntax", () => {
  assert.equal(runsUnknownScript("if ls; then node app.js; fi"), true)
  assert.equal(runsUnknownScript("echo 'node app.js'"), false)
  assert.equal(runsUnknownScript("npm ls"), false)
  assert.equal(runsUnknownScript("npm test"), true)
  assert.equal(runsUnknownScript("rg --pre ./x.sh foo"), true)
  assert.equal(runsUnknownScript("Get-ChildItem -Recurse"), false)
  assert.equal(runsUnknownScript("./deploy.sh"), true)
  assert.equal(runsUnknownScript("pwsh -File x.ps1"), true)
})

test("write targets are extracted for the boundary checks", () => {
  assert.equal(writesOutsideWorkspace("D:/proj", "cp a ../outside/b"), "../outside/b")
  assert.equal(writesOutsideWorkspace("D:/proj", "echo x > notes.txt"), undefined)
  assert.equal(writesProtectedPath("D:/proj", "echo x >> package.json"), "package.json")
  assert.equal(writesProtectedPath("D:/proj", "echo x > notes.txt"), undefined)
})

test("write targets come from the AST, not quoted text", () => {
  assert.equal(writesOutsideWorkspace("D:/proj", "if ls; then cp a ../outside/b; fi"), "../outside/b")
  assert.equal(writesOutsideWorkspace("D:/proj", "sed -i s/a/b/ ../outside/x"), "../outside/x")
  assert.equal(writesProtectedPath("D:/proj", 'git commit -m "cp a package.json"'), undefined)
  assert.equal(writesProtectedPath("D:/proj", "Set-Content -Path package.json -Value hi"), "package.json")
  assert.equal(writesProtectedPath("D:/proj", "Remove-Item -Force package.json"), "package.json")
})

test("PowerShell script blocks are judged statement by statement", () => {
  // Common read-only pipelines no longer fall through to the reviewer.
  assert.equal(isReadOnlyCommand("Get-ChildItem | Where-Object { $_.Length -gt 1MB }"), true)
  assert.equal(isReadOnlyCommand("Get-ChildItem | ForEach-Object { $_.Name }"), true)
  assert.equal(isReadOnlyCommand("Get-ChildItem | Where-Object { $_ -match 'a|b' }"), true)
  assert.equal(isReadOnlyCommand("Get-ChildItem | ForEach-Object { $_.Name } | Select-Object -First 5"), true)
  // A block that runs anything else is not read-only.
  assert.equal(isReadOnlyCommand("ForEach-Object { Remove-Item -Recurse x }"), false)
  assert.equal(isReadOnlyCommand("Get-ChildItem | ForEach-Object { Remove-Item $_.FullName }"), false)
  assert.equal(isReadOnlyCommand("Get-ChildItem | Where-Object { Invoke-WebRequest https://example.test }"), false)
  // `& $exe`, assignments and subexpressions stay under review.
  assert.equal(isReadOnlyCommand("& $exe"), false)
  assert.equal(isReadOnlyCommand("$x = Remove-Item x"), false)
  assert.equal(isReadOnlyCommand("Get-ChildItem (Get-Location)"), false)
  assert.equal(isReadOnlyCommand("Get-Item @{a=1}"), false)
})

test("a script block that runs a script is still a script", () => {
  assert.equal(runsUnknownScript("Get-ChildItem | ForEach-Object { node app.js }"), true)
  assert.equal(runsUnknownScript("ForEach-Object { $_.Name }"), false)
  assert.equal(runsUnknownScript("ForEach-Object { Set-Content -Path x.txt -Value hi }"), false)
})

test("suffixes and read-only cmdlets do not force a review", () => {
  assert.equal(isReadOnlyCommand("where.exe node"), true)
  assert.equal(isReadOnlyCommand("git.exe status"), true)
  assert.equal(isReadOnlyCommand("Get-ChildItem && Get-Date"), true)
})

test("a writer inside a script block is a write target", () => {
  assert.equal(writesOutsideWorkspace("D:/proj", "Get-ChildItem | ForEach-Object { Set-Content -Path ../outside/x -Value hi }"), "../outside/x")
  assert.equal(writesProtectedPath("D:/proj", "Get-ChildItem | ForEach-Object { Set-Content -Path package.json -Value hi }"), "package.json")
})

test("here-strings are data, not commands or write targets", () => {
  const script = "$x = @'\nnode app.js\nSet-Content ../outside/x -Value y\n'@"
  assert.equal(runsUnknownScript(script), false)
  assert.equal(writesOutsideWorkspace("D:/proj", script), undefined)
  // The same text without the here-string is a script and a write.
  assert.equal(runsUnknownScript("node app.js"), true)
  assert.equal(writesOutsideWorkspace("D:/proj", "Set-Content ../outside/x -Value y"), "../outside/x")
})

test("a Join-Path subexpression names a real write target", () => {
  assert.equal(writesProtectedPath("D:/proj", "Set-Content -Path (Join-Path $PWD package.json) -Value x"), "package.json")
  assert.equal(writesOutsideWorkspace("D:/proj", "Set-Content -Path (Join-Path $PWD ../outside/x) -Value y"), "../outside/x")
  // Anything else inside parentheses is not guessed at.
  assert.equal(writesOutsideWorkspace("D:/proj", "Set-Content -Path (Get-Location) -Value y"), undefined)
})

test("a location variable is a path, and its write is judged like one", () => {
  assert.equal(isReadOnlyCommand("Get-Content $env:TEMP\\x.log -Tail 20"), true)
  assert.equal(isReadOnlyCommand("Get-ChildItem $PWD"), true)
  assert.equal(isReadOnlyCommand("Get-Content (Get-Location)"), false)
  assert.equal(writesOutsideWorkspace("D:/proj", "Set-Content -Path $HOME/.bashrc -Value x"), "$HOME/.bashrc")
  assert.equal(writesProtectedPath("D:/proj", "Set-Content -Path $env:USERPROFILE/.config/opencode/opencode.json -Value x"), "$env:USERPROFILE/.config/opencode/opencode.json")
})

test("a backslash-escaped location variable is still an outside write", () => {
  // Bash reads `$HOME\pm` as the variable plus a literal `p`; the target must not
  // become a relative path inside the workspace.
  assert.equal(writesOutsideWorkspace("D:/proj", "Set-Content -Path $HOME\\pm-e2e-probe.txt -Value x"), "$HOME\\pm-e2e-probe.txt")
  assert.equal(writesOutsideWorkspace("D:/proj", 'Set-Content -Path "$HOME\\x.txt" -Value x'), "$HOME\\x.txt")
  assert.equal(writesOutsideWorkspace("D:/proj", "Set-Content -Path $PWD\\notes.txt -Value x"), undefined)
})

test("a printing sed and a wait are read-only, an editing one is not", () => {
  assert.equal(isReadOnlyCommand('sed -n "795,815p" src/a.ts'), true)
  assert.equal(isReadOnlyCommand('sed -n "1,5p" a'), true)
  assert.equal(isReadOnlyCommand('sed --expression="1,2p" f'), true)
  assert.equal(isReadOnlyCommand("sleep 5"), true)
  assert.equal(isReadOnlyCommand("sleep 5 | cat"), true)
  // In-place edits and anything that can write or run from the script.
  assert.equal(isReadOnlyCommand('sed -i "" "s/x/y/" f'), false)
  assert.equal(isReadOnlyCommand('sed -n --in-place "1p" f'), false)
  assert.equal(isReadOnlyCommand('sed -e "s/a/b/" f'), false)
  assert.equal(isReadOnlyCommand('sed -n "1e whoami" f'), false)
  assert.equal(isReadOnlyCommand('sed "w /tmp/x" f'), false)
  assert.equal(isReadOnlyCommand("sed -f script.sed f"), false)
  // A script cannot read a credential the way `cat` cannot.
  assert.equal(isReadOnlyCommand("sed -n p ~/.ssh/id_rsa"), false)
})

test("segments are the commands of a chain, or nothing when it is ambiguous", () => {
  assert.deepEqual(commandSegments("npm test 2>&1 | grep -E 'pass|fail'"), ["npm test 2>&1", "grep -E 'pass|fail'"])
  assert.deepEqual(commandSegments("npm test && echo done"), ["npm test", "echo done"])
  assert.deepEqual(commandSegments("git status --short ; git log --oneline -1"), ["git status --short", "git log --oneline -1"])
  // One command is not a chain, and anything with control flow or substitutions
  // is left to the whole-line check.
  assert.equal(commandSegments("cat a > out.txt"), undefined)
  assert.equal(commandSegments("x=$(git rev-parse HEAD) && npm test"), undefined)
  assert.equal(commandSegments("(cd /tmp && ls)"), undefined)
  assert.equal(commandSegments("while true; do echo x; done"), undefined)
  assert.equal(commandSegments("! ls | wc"), undefined)
  assert.equal(commandSegments("if ls; then git status; fi"), undefined)
})
