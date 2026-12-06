import assert from "node:assert/strict"
import test from "node:test"
import { isRoutineCommand } from "../dist-test/routine.js"

test("routine test and build commands are recognised", () => {
  for (const command of [
    "npm test",
    "npm test -- --watch",
    "npm run build",
    "npm run lint -- --fix",
    "pnpm run typecheck",
    "yarn test",
    "bun run check",
    "pytest",
    "pytest -q tests/",
    "python -m pytest",
    "python3 -m pytest -x",
    "cargo test",
    "cargo build --release",
    "go test ./...",
    "tsc --noEmit",
    "npx tsc",
  ]) {
    assert.equal(isRoutineCommand(command), true, command)
  }
})

test("arbitrary scripts and shell syntax are not routine", () => {
  for (const command of [
    "npm run deploy",
    "npm run clean",
    "npm run",
    "npm publish",
    "npm install",
    "bun run start",
    "node app.js",
    "python app.py",
    "bash deploy.sh",
    "./scripts/build.sh",
    "make test",
    "npm test; rm -rf /",
    "npm test && npm run deploy",
    "rm -rf node_modules",
  ]) {
    assert.equal(isRoutineCommand(command), false, command)
  }
})
