/**
 * Read-only shell commands, decided per sub-command by construction.
 *
 * OpenCode's shell scanner hands the hook one sub-command per `resources` entry.
 * Only a plain `command args` that cannot write a file or run anything else is
 * read-only here; every other command goes to the reviewer.
 *
 * `tokens.ts` tokenises and parses, `readonly.ts` decides what may run without a
 * review, `writes.ts` finds write targets and boundary crossings, and `scripts.ts`
 * recognises opaque scripts and segments.
 */

export { isReadOnlyCommand, isReadOnlyInlineScript } from "./readonly.js"
export { writesOutsideWorkspace, writesProtectedPath } from "./writes.js"
export { shellWriteTargets } from "./writes.js"
export { commandSegments, selfApprovalTarget, runsUnknownScript } from "./scripts.js"
export { executionFlag } from "./flags.js"
export { commandPaths } from "./sensitive.js"
export { deviceWrite, writesDeviceNode } from "./writes.js"
