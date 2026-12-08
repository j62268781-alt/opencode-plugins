import assert from "node:assert/strict"
import test from "node:test"
import {
  commandSegments,
  deviceWrite,
  executionFlag,
  isReadOnlyCommand,
  isReadOnlyInlineScript,
  runsUnknownScript,
  writesDeviceNode,
  writesOutsideWorkspace,
  writesProtectedPath,
} from "../dist-test/core/shell/index.js"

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

test("an arrow function is not a redirect", () => {
  // `x => y` inside an inline program used to be read as a write to `y`.
  assert.equal(writesOutsideWorkspace("D:/proj", `node -e "const f=x=>x; console.log(f(1))"`), undefined)
  assert.equal(writesOutsideWorkspace("D:/proj", `node -e "rows.filter(r=>r.type==='a')"`), undefined)
  // A real redirect outside the workspace is still found.
  assert.equal(writesOutsideWorkspace("D:/proj", "echo x > ../outside.txt"), "../outside.txt")
  assert.equal(writesOutsideWorkspace("D:/proj", "echo x 2> ../err.txt"), "../err.txt")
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

test("a discarded stream does not turn a read into a write", () => {
  assert.equal(isReadOnlyCommand("ls -la dist 2>/dev/null"), true)
  assert.equal(isReadOnlyCommand("grep -l x app.asar 2>/dev/null"), true)
  assert.equal(isReadOnlyCommand("rg -n icon src >/dev/null"), true)
  // A real file is still a write.
  assert.equal(isReadOnlyCommand("ls -la dist 2>err.txt"), false)
  assert.equal(isReadOnlyCommand("rg -n icon src > out.txt"), false)
})

test("an inline program that only reads is read-only", () => {
  assert.equal(isReadOnlyInlineScript('node -e \'console.log(require("fs").readFileSync("a","utf8"))\''), true)
  assert.equal(isReadOnlyInlineScript("node -p '1+1'"), true)
  assert.equal(isReadOnlyInlineScript("python3 -c 'print(open(\"a\").read())'"), true)
  assert.equal(isReadOnlyInlineScript("python3 - <<'EOF'\nprint(1)\nEOF"), true)
  // Anything that writes, spawns or reaches the network is not.
  assert.equal(isReadOnlyInlineScript('node -e \'require("fs").writeFileSync("a","x")\''), false)
  assert.equal(isReadOnlyInlineScript('node -e \'require("child_process").execSync("rm -rf x")\''), false)
  assert.equal(isReadOnlyInlineScript("python3 - <<'EOF'\ns=open(p).read()\nopen(p,'w').write(s)\nEOF"), false)
  assert.equal(isReadOnlyInlineScript("python3 -c 'import shutil; shutil.rmtree(\"x\")'"), false)
  // A double-quoted program that expands a variable is not judged here.
  assert.equal(isReadOnlyInlineScript('node -e "$SCRIPT"'), false)
  assert.equal(isReadOnlyInlineScript("ls -la"), false)
})

test("dart format names the files it rewrites", () => {
  assert.equal(writesOutsideWorkspace("D:/proj", "dart format ../outside/x.dart"), "../outside/x.dart")
  assert.equal(writesOutsideWorkspace("D:/proj", "dart format lib"), undefined)
  // `dart analyze` writes nothing.
  assert.equal(writesOutsideWorkspace("D:/proj", "dart analyze ../outside"), undefined)
})

test("sqlite3 is read-only only in readonly mode and without a writing dot-command", () => {
  assert.equal(isReadOnlyCommand("sqlite3 -readonly ~/.local/share/opencode/opencode.db '.schema event'"), true)
  assert.equal(isReadOnlyCommand("sqlite3 opencode.db '.schema event'"), false)
  assert.equal(isReadOnlyCommand("sqlite3 -readonly opencode.db '.output out.txt' 'select 1'"), false)
  assert.equal(isReadOnlyCommand("sqlite3 -readonly opencode.db '.backup copy.db'"), false)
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

test("a device write is ordinary, a disk device is not", () => {
  // A sink or a pseudo-terminal changes nothing the workspace boundary protects.
  for (const node of ["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/fd/2", "/dev/full", "/dev/ttys001"]) {
    assert.equal(deviceWrite(node), true, node)
    assert.equal(writesDeviceNode("/proj", `echo x > ${node}`), undefined, node)
  }
  // A block device or kernel memory is a disk overwrite, so it stays a target.
  for (const node of ["/dev/sda", "/dev/sda1", "/dev/disk0", "/dev/rdisk2", "/dev/nvme0n1", "/dev/mem"]) {
    assert.equal(deviceWrite(node), false, node)
    assert.equal(writesDeviceNode("/proj", `echo x > ${node}`), node, node)
    assert.equal(writesDeviceNode("/proj", `cp disk.img ${node}`), node, node)
  }
  // A traversal through a sink is not a device write at all.
  assert.equal(deviceWrite("/dev/null/../etc/passwd"), false)
  assert.equal(writesDeviceNode("/proj", "echo x > /dev/null/../etc/passwd"), undefined)
})

test("a flag that writes or runs a program is its own decision", () => {
  // A command the fast path would otherwise read is not read-only once flagged.
  for (const command of [
    "sort -o /etc/out.txt a.txt",
    "sort --output=/etc/out.txt a.txt",
    "sort --compress-program=gzip a.txt",
    "git log --output=/etc/log.txt -1",
    "git -c core.pager='sh -c id' log -1",
    "git --paginate log -1",
    "find . -delete",
    "find . -fprint /etc/out.txt",
    "find . -exec sh -c id ;",
  ]) {
    assert.equal(isReadOnlyCommand(command), false, command)
  }
  // And a command that only the plain-shell check would pass is flagged too.
  // (`uniq`, `tsort` and `base64 -o` name a file instead; see the target test.)
  for (const command of [
    "date -s 2020-01-01",
    "tar --to-command=sh -xf a.tar",
    "tar --use-compress-program=gzip -cf a.tar dir",
    "awk 'BEGIN{system(\"id\")}'",
    "gawk 'BEGIN{print \"x\" > \"/etc/x\"}'",
    "awk -f prog.awk a.txt",
  ]) {
    assert.ok(executionFlag(command), command)
  }
  // The same commands without the flag still read.
  for (const command of [
    "sort -n a.txt",
    "git log -1",
    "git diff -p",
    "find . -name x",
    "find . -type f -newer a.txt",
  ]) {
    assert.equal(isReadOnlyCommand(command), true, command)
  }
})

test("the command xargs runs is a decision of its own", () => {
  // The items are on stdin, so the line does not name the file it writes.
  assert.equal(executionFlag("find . -name '*.log' | xargs rm"), "rm")
  assert.equal(executionFlag("xargs -I {} cp {} /tmp/x"), "cp")
  assert.equal(executionFlag("xargs -0 -n 1 chmod 600"), "chmod")
  assert.equal(executionFlag("parallel rm ::: a b"), "rm")
  assert.equal(executionFlag("xargs sh -c 'id'"), "sh")
  // Options take values, and a reading command is not flagged.
  assert.equal(executionFlag("xargs -n 1 echo"), undefined)
  assert.equal(executionFlag("xargs -I {} grep -l foo {}"), undefined)
  assert.equal(executionFlag("xargs"), undefined)
  assert.equal(isReadOnlyCommand("find . -name '*.log' | xargs rm"), false)
})

test("the flag is named, and a write it names is a target", () => {
  assert.equal(executionFlag("git -c core.pager=cat log -1"), "-c")
  assert.equal(executionFlag("tar --to-command=sh -xf a.tar"), "--to-command=sh")
  assert.equal(executionFlag("date -s 2020-01-01"), "-s")
  assert.equal(executionFlag("find . -delete"), "-delete")
  assert.equal(executionFlag("sort --compress-program=gzip a.txt"), "--compress-program=gzip")
  assert.equal(executionFlag("awk 'BEGIN{system(\"id\")}'"), 'BEGIN{system("id")}')
  assert.equal(executionFlag("awk -f prog.awk a.txt"), "-f")
  // A read that mentions the flag's letter is not the flag.
  assert.equal(executionFlag("git diff -p"), undefined)
  assert.equal(executionFlag("date +%s"), undefined)
  assert.equal(executionFlag("find . -name x"), undefined)
  assert.equal(executionFlag("tar -tf a.tar"), undefined)
  assert.equal(executionFlag("awk '{print $1}' a.txt"), undefined)
  assert.equal(executionFlag("sort -n a.txt"), undefined)
  // The file a flag names is a write target, so the boundary rules see it.
  assert.equal(writesOutsideWorkspace("/proj", "sort -o /etc/out.txt a.txt"), "/etc/out.txt")
  assert.equal(writesOutsideWorkspace("/proj", "uniq a.txt /etc/out.txt"), "/etc/out.txt")
  assert.equal(writesOutsideWorkspace("/proj", "tsort a.txt /etc/out.txt"), "/etc/out.txt")
  assert.equal(writesOutsideWorkspace("/proj", "base64 -o /etc/out.b64 a.txt"), "/etc/out.b64")
  assert.equal(writesOutsideWorkspace("/proj", "git log --output=/etc/log.txt -1"), "/etc/log.txt")
  assert.equal(writesOutsideWorkspace("/proj", "sort -n a.txt"), undefined)
})
