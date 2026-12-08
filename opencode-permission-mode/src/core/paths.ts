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

/** `.env` and its variants; `.env.example` is a template, not a secret. */
export function isEnvFile(target: string): boolean {
  const name = normalize(target).split("/").pop() ?? ""
  return /^\.env(\..+)?$/.test(name) && name !== ".env.example"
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
