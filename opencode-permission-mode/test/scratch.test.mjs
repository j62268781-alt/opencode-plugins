import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { scratchRoots, underScratch } from "../dist-test/core/paths.js"

const TMP = process.env.TMPDIR || process.env.TMP || "/tmp"

test("a scratch root is only a named directory under the temporary area", () => {
  const roots = scratchRoots([TMP])
  assert.ok(roots.includes(path.resolve(TMP)))
  assert.equal(underScratch(path.join(TMP, "pm-build", "out.txt"), roots), true)
  // A sibling of the root is outside it, however the path is spelled.
  assert.equal(underScratch(path.join(TMP, "..", "outside", "x.txt"), roots), false)
})

test("scratch roots expand $TMPDIR and ~", () => {
  const roots = scratchRoots(["$TMPDIR/pm-eval", "~/pm-eval"])
  assert.ok(roots.includes(path.join(TMP, "pm-eval")), "$TMPDIR")
  assert.ok(roots.includes(path.join(os.homedir(), "pm-eval")), "~")
})

test("a root that would turn the boundary off is dropped", () => {
  const home = os.homedir()
  for (const value of ["/", home, path.dirname(home), "tmp", "", 42, null, [{}]]) {
    assert.deepEqual(scratchRoots([value]), [], String(value))
  }
  // A single string is accepted where a list is expected.
  assert.ok(scratchRoots("$TMPDIR").length > 0)
  // A trailing separator names the same root.
  assert.ok(scratchRoots([`${TMP}${path.sep}`]).includes(path.resolve(TMP)))
})

test("the resolved and the written form of a root both match", () => {
  // `/tmp` is a symlink to `/private/tmp` on macOS, and the target arrives resolved.
  const roots = scratchRoots(["/tmp"])
  assert.equal(underScratch("/tmp/pm-eval/x.txt", roots), true)
  const resolved = path.join(fs.realpathSync.native("/tmp"), "pm-eval", "x.txt")
  assert.equal(underScratch(resolved, roots), true)
})
