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
