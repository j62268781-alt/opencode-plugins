import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/**
 * Workspace paths that run code or configuration later, so an edit there is never
 * auto-approved by the acceptEdits fast path.
 */
const PERSISTENCE = [
  /(^|\/)\.git(?:\/|$)/,
  /(^|\/)\.husky\//,
  /(^|\/)package\.json$/,
  /(^|\/)\.npmrc$/,
  /(^|\/)(makefile|gnumakefile)$/,
  /(^|\/)\.?justfile$/,
  /(^|\/)taskfile\.ya?ml$/,
  /(^|\/)\.github\/workflows\//,
]

/** OpenCode's own configuration, instruction and extension surfaces. */
const SELF_MODIFICATION = [
  /(^|\/)(\.opencode\/)?opencode(\.[^/]*)?\.jsonc?$/,
  /(^|\/)\.opencode\/settings(\.[^/]*)?\.json$/,
  /(^|\/)(agents|claude)\.md$/,
  /(^|\/)\.opencode\/(rules|commands|agents|skills|hooks|plugins)(\/|$)/,
  /(^|\/)\.(claude|agents)\/skills\//,
  /(^|\/)\.mcp\.json$/,
]

/** What the global config directory holds that changes agent behaviour. */
const GLOBAL_SURFACE = /^opencode(\.[^/]*)?\.jsonc?$|^(agents\.md|(agents|commands|skills|plugins|rules|hooks)(\/|$))/

/**
 * Home files that run code the next time a shell, git or editor starts. Writing
 * one is persistent execution, so it is never auto-approved.
 */
const HOME_PERSISTENCE =
  /(^|\/)(\.bashrc|\.bash_profile|\.bash_login|\.profile|\.zshrc|\.zprofile|\.zlogin|\.zlogout|\.config\/fish\/config\.fish|\.gitconfig|\.config\/git\/config)$/

const normalize = (value: string) => value.replace(/\\/g, "/").toLowerCase()

function globalConfigDir(): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")
  return normalize(path.join(base, "opencode"))
}

/** The path as given plus what a symlink in it resolves to. */
function candidates(target: string): string[] {
  const out = new Set([target])
  try {
    out.add(fs.realpathSync.native(target))
  } catch {
    try {
      // A new file does not exist yet; its parent directory can still be a link.
      out.add(path.join(fs.realpathSync.native(path.dirname(target)), path.basename(target)))
    } catch {
      // best effort: the raw path still catches direct writes
    }
  }
  return [...out]
}

function within(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/** `~`, `$HOME` and `${HOME}` name a directory; a tool that sends one sends a path. */
function expandHome(value: string): string {
  const home = os.homedir()
  return value
    .replace(/^~(?=$|[\\/])/, home)
    .replace(/^\$\{HOME\}(?=$|[\\/])/, home)
    .replace(/^\$HOME(?=$|[\\/])/, home)
}

/** Absolute path of a workspace-relative or absolute target; undefined without a workspace. */
export function resolve(root: string | undefined, resource: string): string | undefined {
  if (!root) return undefined
  const base = path.resolve(root)
  const value = expandHome(resource)
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(base, value)
}

/** False when the target, or what a symlink in it resolves to, leaves the workspace. */
export function insideWorkspace(root: string | undefined, target: string): boolean {
  if (!root) return false
  const roots = candidates(path.resolve(root))
  return candidates(target).every((candidate) => roots.some((base) => within(base, candidate)))
}

const MAX_SCRATCH_ROOTS = 20

/** `$TMPDIR`, `$TMP` and `~`, because a scratch root differs per machine and platform. */
function expandRoot(value: string): string {
  const tmp = process.env.TMPDIR || process.env.TMP || "/tmp"
  return value
    .trim()
    .replace(/^\$TMPDIR(?=$|[\\/])/, tmp)
    .replace(/^\$TMP(?=$|[\\/])/, process.env.TMP || "/tmp")
    .replace(/^~(?=$|[\\/])/, os.homedir())
}

/**
 * Roots outside the workspace where a write is scratch rather than a boundary
 * crossing: build output, a download, a temp file handed to another tool.
 *
 * Only the roots named in `autoMode.scratchPaths` qualify. `/`, the home
 * directory and its ancestors are refused, because any of them would turn the
 * workspace boundary off while looking like a narrow exception.
 */
export function scratchRoots(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : []
  const home = path.resolve(os.homedir())
  const roots = new Set<string>()
  for (const entry of list.slice(0, MAX_SCRATCH_ROOTS)) {
    if (typeof entry !== "string") continue
    const expanded = expandRoot(entry)
    if (!path.isAbsolute(expanded)) continue
    const root = path.resolve(expanded)
    if (root === path.parse(root).root || root === home || within(root, home)) continue
    roots.add(root)
    // `/tmp` is a symlink to `/private/tmp` on macOS; the target arrives resolved.
    try {
      roots.add(fs.realpathSync.native(root))
    } catch {
      // A root that does not exist writes nothing, so the raw path is enough.
    }
  }
  return [...roots]
}

/** True when every form of the target sits under a configured scratch root. */
export function underScratch(target: string, roots: readonly string[]): boolean {
  return roots.length > 0 && candidates(target).every((candidate) => roots.some((root) => within(root, candidate)))
}

export function isProtectedWrite(target: string): boolean {
  return candidates(target).some((candidate) => {
    const normalized = normalize(candidate)
    const global = globalConfigDir()
    if (normalized.startsWith(`${global}/`) && GLOBAL_SURFACE.test(normalized.slice(global.length + 1))) return true
    return (
      HOME_PERSISTENCE.test(normalized) ||
      PERSISTENCE.some((pattern) => pattern.test(normalized)) ||
      SELF_MODIFICATION.some((pattern) => pattern.test(normalized))
    )
  })
}

const ENV_NAME = /^\.env(\..+)?$/
const GLOB_META = /[*?[]/

/** Enough of a filename glob to tell whether it can name an env file. */
type EnvGlobPart =
  | { kind: "literal"; char: string }
  | { kind: "any" }
  | { kind: "star" }
  | { kind: "class"; body: string }

const POSIX_CLASSES: Record<string, (code: number) => boolean> = {
  alnum: (code) => (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122),
  alpha: (code) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122),
  blank: (code) => code === 32 || code === 9,
  cntrl: (code) => code <= 31 || code === 127,
  digit: (code) => code >= 48 && code <= 57,
  graph: (code) => code >= 33 && code <= 126,
  lower: (code) => code >= 97 && code <= 122,
  print: (code) => code >= 32 && code <= 126,
  punct: (code) => (code >= 33 && code <= 47) || (code >= 58 && code <= 64) || (code >= 91 && code <= 96) || (code >= 123 && code <= 126),
  space: (code) => code === 32 || (code >= 9 && code <= 13),
  upper: (code) => code >= 65 && code <= 90,
  word: (code) => (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || code >= 97 && code <= 122 || code === 95,
  xdigit: (code) => (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102),
}

/** Closing `]` of a bracket expression, skipping POSIX classes and collating/equivalence elements. */
function classEnd(pattern: string, open: number): number {
  let index = open + 1
  if (pattern[index] === "!" || pattern[index] === "^") index++
  if (pattern[index] === "]") index++
  while (index < pattern.length) {
    if (pattern[index] === "[") {
      const marker = pattern[index + 1]
      if (marker === ":" || marker === "." || marker === "=") {
        const close = pattern.indexOf(`${marker}]`, index + 2)
        if (close >= 0) {
          index = close + 2
          continue
        }
      }
    }
    if (pattern[index] === "]") return index
    index++
  }
  return -1
}

function classMatches(body: string, char: string): boolean {
  let pattern = body
  let negated = false
  if (pattern.startsWith("!") || pattern.startsWith("^")) {
    negated = true
    pattern = pattern.slice(1)
  }
  let hit = false
  const code = char.codePointAt(0) ?? -1
  for (let index = 0; index < pattern.length; index++) {
    if (pattern[index] === "[" && (pattern[index + 1] === ":" || pattern[index + 1] === "." || pattern[index + 1] === "=")) {
      const marker = pattern[index + 1]!
      const close = pattern.indexOf(`${marker}]`, index + 2)
      if (close >= 0) {
        const name = pattern.slice(index + 2, close)
        if (marker === ":" ? POSIX_CLASSES[name]?.(code) === true : name === char) hit = true
        index = close + 1
        continue
      }
    }
    if (index + 2 < pattern.length && pattern[index + 1] === "-") {
      if (char >= pattern[index]! && char <= pattern[index + 2]!) hit = true
      index += 2
      continue
    }
    if (pattern[index] === char) hit = true
  }
  return negated ? !hit : hit
}

function envGlobParts(pattern: string): EnvGlobPart[] {
  const parts: EnvGlobPart[] = []
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!
    if (char === "*") {
      parts.push({ kind: "star" })
      continue
    }
    if (char === "?") {
      parts.push({ kind: "any" })
      continue
    }
    if (char === "[") {
      const end = classEnd(pattern, index)
      if (end > index + 1) {
        parts.push({ kind: "class", body: pattern.slice(index + 1, end) })
        index = end
        continue
      }
    }
    parts.push({ kind: "literal", char })
  }
  return parts
}

/** DFA for `^\.env(\..+)?$`: state 4 is `.env`, state 6 has a suffix. */
function envStep(state: number, char: string): number {
  if (char === "/") return -1
  switch (state) {
    case 0:
      return char === "." ? 1 : -1
    case 1:
      return char === "e" ? 2 : -1
    case 2:
      return char === "n" ? 3 : -1
    case 3:
      return char === "v" ? 4 : -1
    case 4:
      return char === "." ? 5 : -1
    case 5:
    case 6:
      return 6
    default:
      return -1
  }
}

const ENV_ALPHABET = [".", "e", "n", "v", "a", "0", "_"] as const

function envNextStates(state: number, part: EnvGlobPart): number[] {
  const chars =
    part.kind === "literal"
      ? [part.char]
      : part.kind === "class"
        ? ENV_ALPHABET.filter((char) => classMatches(part.body, char))
        : ENV_ALPHABET
  const out = new Set<number>()
  for (const char of chars) {
    const next = envStep(state, char)
    if (next >= 0) out.add(next)
  }
  // A class such as `[^a-z]` can still supply the character after `.env.`.
  if (part.kind === "class" && out.size === 0 && (state === 5 || state === 6)) out.add(6)
  return [...out]
}

function startsWithExplicitDot(pattern: string): boolean {
  if (pattern.startsWith(".")) return true
  if (!pattern.startsWith("[")) return false
  const end = classEnd(pattern, 0)
  return end > 1 && classMatches(pattern.slice(1, end), ".")
}

/** True when a wildcard name can match a sensitive env filename. */
function envGlobCanMatch(pattern: string): boolean {
  // A shell glob does not match a leading dot unless it names one.
  if (!startsWithExplicitDot(pattern)) return false
  const parts = envGlobParts(pattern)
  const seen = new Set<number>()
  const queue: Array<[number, number]> = [[0, 0]]
  while (queue.length > 0) {
    const [index, state] = queue.shift()!
    const key = index * 8 + state
    if (seen.has(key)) continue
    seen.add(key)
    if (index === parts.length) {
      if (state === 4 || state === 6) return true
      continue
    }
    const part = parts[index]!
    if (part.kind === "star") {
      queue.push([index + 1, state])
      for (const next of envNextStates(state, { kind: "any" })) queue.push([index, next])
    } else {
      for (const next of envNextStates(state, part)) queue.push([index + 1, next])
    }
  }
  return false
}

const MAX_BRACE_DEPTH = 4
const MAX_BRACE_ALTERNATIVES = 16
const MAX_BRACE_RESULTS = 32

/** One `{a,b}` group at `open`, with its top-level alternatives. */
function braceGroup(value: string, open: number): { close: number; alternatives: string[] } | undefined {
  let depth = 0
  let start = open + 1
  const alternatives: string[] = []
  for (let index = open; index < value.length; index++) {
    const char = value[index]!
    if (char === "\\") {
      index++
      continue
    }
    if (char === "{") {
      depth++
      continue
    }
    if (char === "}") {
      depth--
      if (depth === 0) {
        alternatives.push(value.slice(start, index))
        return { close: index, alternatives }
      }
      continue
    }
    if (char === "," && depth === 1) {
      alternatives.push(value.slice(start, index))
      start = index + 1
    }
  }
  return undefined
}

/** Bounded comma-brace expansion: `.env{,.local}` names `.env` and `.env.local`. */
function expandBraces(
  value: string,
  depth = 0,
  out: string[] = [],
  state: { incomplete: boolean } = { incomplete: false },
): string[] {
  if (out.length >= MAX_BRACE_RESULTS) {
    state.incomplete = true
    return out
  }
  if (depth > MAX_BRACE_DEPTH) {
    if (value.includes("{")) state.incomplete = true
    out.push(value)
    return out
  }
  const open = value.indexOf("{")
  if (open < 0) {
    out.push(value)
    return out
  }
  const group = braceGroup(value, open)
  if (!group || group.alternatives.length < 2) {
    out.push(value)
    return out
  }
  if (group.alternatives.length > MAX_BRACE_ALTERNATIVES) {
    state.incomplete = true
    out.push(value)
    return out
  }
  const prefix = value.slice(0, open)
  const suffix = value.slice(group.close + 1)
  for (const alternative of group.alternatives) {
    if (out.length >= MAX_BRACE_RESULTS) {
      state.incomplete = true
      break
    }
    expandBraces(prefix + alternative + suffix, depth + 1, out, state)
  }
  return out
}

type EnvBraceNode = string | EnvBraceNode[][]

function parseEnvBraceNodes(value: string): EnvBraceNode[] {
  const nodes: EnvBraceNode[] = []
  let text = ""
  for (let index = 0; index < value.length; index++) {
    if (value[index] === "{") {
      const group = braceGroup(value, index)
      if (group && group.alternatives.length >= 2) {
        if (text) {
          nodes.push(text)
          text = ""
        }
        nodes.push(group.alternatives.map(parseEnvBraceNodes))
        index = group.close
        continue
      }
    }
    text += value[index]
  }
  if (text) nodes.push(text)
  return nodes
}

const ENV_EXAMPLE = ".env.example"
const ENV_DIVERGED = ENV_EXAMPLE.length + 1

/** Scan state: env DFA, explicit leading dot, glob use, and equality with `.env.example`. */
function packEnvState(state: number, leading: 0 | 1 | 2, glob: boolean, example: number): number {
  return (((state * 3 + leading) * 2 + (glob ? 1 : 0)) * (ENV_EXAMPLE.length + 2)) + example
}

function unpackEnvState(code: number): { state: number; leading: 0 | 1 | 2; glob: boolean; example: number } {
  const radix = ENV_EXAMPLE.length + 2
  const example = code % radix
  const rest = (code - example) / radix
  const glob = rest % 2 === 1
  const inner = (rest - (glob ? 1 : 0)) / 2
  const leading = (inner % 3) as 0 | 1 | 2
  return { state: (inner - leading) / 3, leading, glob, example }
}

function starClosure(state: number): number[] {
  const out = new Set<number>([state])
  const queue = [state]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const next of envNextStates(current, { kind: "any" })) {
      if (!out.has(next)) {
        out.add(next)
        queue.push(next)
      }
    }
  }
  return [...out]
}

function stepEnvText(text: string, codes: number[]): number[] {
  let current = new Set(codes)
  for (let index = 0; index < text.length && current.size > 0; index++) {
    const char = text[index]!
    let classBody: string | undefined
    if (char === "[") {
      const end = classEnd(text, index)
      if (end > index + 1) {
        classBody = text.slice(index + 1, end)
        index = end
      }
    }
    const next = new Set<number>()
    for (const code of current) {
      const { state, leading, glob, example } = unpackEnvState(code)
      let nextLeading = leading
      const setLeading = (ok: boolean) => {
        if (nextLeading === 0) nextLeading = ok ? 1 : 2
      }
      let states: number[]
      let nextGlob = glob
      let nextExample = example
      if (char === "*") {
        nextGlob = true
        nextExample = ENV_DIVERGED
        setLeading(false)
        states = starClosure(state)
      } else if (char === "?") {
        nextGlob = true
        nextExample = ENV_DIVERGED
        setLeading(false)
        states = envNextStates(state, { kind: "any" })
      } else if (classBody !== undefined) {
        nextGlob = true
        nextExample = ENV_DIVERGED
        setLeading(classMatches(classBody, "."))
        states = envNextStates(state, { kind: "class", body: classBody })
      } else {
        setLeading(char === ".")
        if (nextExample !== ENV_DIVERGED && ENV_EXAMPLE[nextExample] !== char) nextExample = ENV_DIVERGED
        else if (nextExample !== ENV_DIVERGED) nextExample++
        const stepped = envStep(state, char)
        states = stepped >= 0 ? [stepped] : []
      }
      for (const nextState of states) next.add(packEnvState(nextState, nextLeading, nextGlob, nextExample))
    }
    current = next
  }
  return [...current]
}

/** Exhaustive brace analysis for capped patterns, memoized over the tiny env automaton. */
function braceCouldMatchEnv(value: string): boolean {
  const memo = new WeakMap<EnvBraceNode[], Map<string, Set<number>>>()
  const run = (nodes: EnvBraceNode[], index: number, code: number): Set<number> => {
    let entries = memo.get(nodes)
    if (!entries) {
      entries = new Map()
      memo.set(nodes, entries)
    }
    const key = `${index}:${code}`
    const cached = entries.get(key)
    if (cached) return cached
    const out = new Set<number>()
    if (index === nodes.length) {
      out.add(code)
    } else {
      const node = nodes[index]!
      if (typeof node === "string") {
        for (const stepped of stepEnvText(node, [code])) {
          for (const result of run(nodes, index + 1, stepped)) out.add(result)
        }
      } else {
        for (const alternative of node) {
          for (const reached of run(alternative, 0, code)) {
            for (const result of run(nodes, index + 1, reached)) out.add(result)
          }
        }
      }
    }
    entries.set(key, out)
    return out
  }
  const results = run(parseEnvBraceNodes(value), 0, packEnvState(0, 0, false, 0))
  for (const code of results) {
    const { state, leading, glob, example } = unpackEnvState(code)
    if (state !== 4 && state !== 6) continue
    if (!glob && example === ENV_EXAMPLE.length) continue
    if (!glob || leading === 1) return true
  }
  return false
}

function isEnvName(name: string): boolean {
  if (GLOB_META.test(name)) return envGlobCanMatch(name)
  return ENV_NAME.test(name) && name !== ".env.example"
}

/** `.env` and its variants; `.env.example` is a template, not a secret. */
export function isEnvFile(target: string): boolean {
  const name = normalize(target).split("/").pop() ?? ""
  if (!name.includes("{")) return isEnvName(name)
  const expansion = { incomplete: false }
  const candidates = expandBraces(name, 0, [], expansion)
  // A brace alternative that itself names an env file stays a concern even when
  // the surrounding prefix changes the expansion (`.{.env,.env.local}`), and an
  // oversized group must not let an env alternative go uninspected.
  let cursor = 0
  while (cursor < name.length) {
    const open = name.indexOf("{", cursor)
    if (open < 0) break
    const group = braceGroup(name, open)
    if (!group) break
    if (group.alternatives.length >= 2) {
      candidates.push(...group.alternatives)
    }
    cursor = group.close + 1
  }
  if (candidates.some(isEnvName)) return true
  // Caps only bound work: a truncated expansion still fails closed when the
  // brace pattern can name an env file.
  return expansion.incomplete && braceCouldMatchEnv(name)
}

/** Directories and file names that hold credentials; reading them is reviewed, never auto-approved. */
const CREDENTIAL_DIR = /(^|\/)(\.ssh|\.aws|\.azure|\.kube|\.docker|\.gnupg|\.config\/gcloud|\.config\/gh)(\/|$)/
const CREDENTIAL_FILE =
  /(^|\/)(\.netrc|_netrc|\.pgpass|\.git-credentials|\.npmrc|_authToken|\.htpasswd|auth\.json|hosts\.yml|credentials(\.db)?|application_default_credentials\.json|secrets?\.(json|ya?ml|toml|env|txt|ini|db)|\.(?:zsh|bash|python|psql)_history|\.zsh_sessions|id_(rsa|dsa|ecdsa|ed25519)(\.[\w-]+)?|[^/]+\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk))$/

export function isCredentialPath(target: string): boolean {
  const normalized = normalize(target)
  return CREDENTIAL_DIR.test(normalized) || CREDENTIAL_FILE.test(normalized)
}

/**
 * The path that makes a call a hard block, or undefined.
 *
 * A credential directory and an env file are refused wherever they are. A
 * file-name pattern (`key.pem`, `auth.json`) is only refused outside the
 * workspace, so a test fixture named `key.pem` stays readable while
 * `~/Downloads/key.pem` does not. The check runs on the resolved path and on
 * what a symlink resolves to, so an alias cannot walk around it.
 */
export function sensitivePath(target: string, root?: string): string | undefined {
  const value = expandHome(target.trim().replace(/^["']/, "").replace(/["']$/, ""))
  if (!value || value.startsWith("-")) return undefined
  const absolute = path.resolve(root ?? process.cwd(), value)
  for (const candidate of candidates(absolute)) {
    const normalized = normalize(candidate)
    if (isEnvFile(normalized)) return candidate
    if (CREDENTIAL_DIR.test(normalized)) return candidate
    // A glob names a set, not a file: `--include=*.pem` must not become a block.
    if (/[*?[]/.test(candidate)) continue
    if ((!root || !insideWorkspace(root, candidate)) && CREDENTIAL_FILE.test(normalized)) return candidate
  }
  return undefined
}
