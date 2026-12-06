import assert from "node:assert/strict"
import test from "node:test"
import {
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
  assert.equal(isReadOnlyCommand('cat "$HOME/x"'), false)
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
