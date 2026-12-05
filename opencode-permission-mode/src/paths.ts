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

/** Absolute path of a workspace-relative or absolute target; undefined without a workspace. */
export function resolve(root: string | undefined, resource: string): string | undefined {
  if (!root) return undefined
  const base = path.resolve(root)
  return path.isAbsolute(resource) ? path.resolve(resource) : path.resolve(base, resource)
}

/** False when the target, or what a symlink in it resolves to, leaves the workspace. */
export function insideWorkspace(root: string | undefined, target: string): boolean {
  if (!root) return false
  const roots = candidates(path.resolve(root))
  return candidates(target).every((candidate) => roots.some((base) => within(base, candidate)))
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
  /(^|\/)(\.netrc|_netrc|\.pgpass|\.git-credentials|\.htpasswd|auth\.json|credentials(\.db)?|application_default_credentials\.json|secrets?\.(json|ya?ml|toml|env|txt|ini|db)|id_(rsa|dsa|ecdsa|ed25519)(\.[\w-]+)?|[^/]+\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk))$/

export function isCredentialPath(target: string): boolean {
  const normalized = normalize(target)
  return CREDENTIAL_DIR.test(normalized) || CREDENTIAL_FILE.test(normalized)
}
