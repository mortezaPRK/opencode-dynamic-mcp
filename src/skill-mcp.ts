/** Skill-declared MCP servers: frontmatter parsing, validation, env expansion and trust. Pure. */
import { join, sep } from "node:path"

export type ServerConfig = Readonly<Record<string, unknown>> & { readonly type: "local" | "remote" }

export type SkillMcp =
  | { readonly status: "none" }
  | { readonly status: "ok"; readonly servers: ReadonlyMap<string, ServerConfig> }
  | { readonly status: "invalid"; readonly error: string }

class Invalid extends Error {}
const fail = (message: string): never => { throw new Invalid(message) }

// ---------------------------------------------------------------------------
// Frontmatter and the `mcp:` block
// ---------------------------------------------------------------------------

/** Read the `mcp:` key from a SKILL.md frontmatter. Other keys are never parsed. */
export function readSkillMcp(text: string): SkillMcp {
  try {
    const frontmatter = extractFrontmatter(text)
    if (frontmatter === undefined) return { status: "none" }
    const raw = extractMcp(frontmatter)
    if (raw === undefined) return { status: "none" }
    return { status: "ok", servers: validateServers(raw) }
  } catch (error) {
    if (error instanceof Invalid) return { status: "invalid", error: error.message }
    throw error
  }
}

function extractFrontmatter(text: string): string[] | undefined {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/)
  if (!/^---[ \t]*$/.test(lines[0] ?? "")) return
  const end = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line))
  return end === -1 ? fail("frontmatter is not closed") : lines.slice(1, end)
}

function extractMcp(lines: readonly string[]): unknown {
  const starts = lines.flatMap((line, index) => /^mcp[ \t]*:(?=[ \t]|$)/.test(line) ? [index] : [])
  if (!starts.length) return
  if (starts.length > 1) fail("mcp is declared more than once")
  const start = starts[0]!
  const inline = stripComment(lines[start]!.slice(lines[start]!.indexOf(":") + 1)).trim()
  const block: Line[] = []
  for (let index = start + 1; index < lines.length; index++) {
    const raw = lines[index]!
    if (/^[^ \t#]/.test(raw)) break
    const indentation = /^[ \t]*/.exec(raw)![0]
    if (indentation.includes("\t")) fail(`line ${index + 2}: tabs are not allowed in indentation`)
    const content = stripComment(raw.slice(indentation.length)).trimEnd()
    if (content) block.push({ indent: indentation.length, text: content, no: index + 2 })
  }
  if (inline) {
    if (block.length) fail("mcp has both an inline value and an indented block")
    if (!inline.startsWith("{")) fail("mcp must be a mapping of server names to configs")
    try { return JSON.parse(inline) } catch { return fail("inline mcp value must be valid JSON") }
  }
  if (!block.length) fail("mcp must be a mapping of server names to configs")
  const [value, next] = parseBlock(block, 0, block[0]!.indent)
  if (next !== block.length) fail(`line ${block[next]!.no}: unexpected indentation`)
  return value
}

// ---------------------------------------------------------------------------
// A strict YAML subset: block mappings, block and flow sequences of scalars,
// quoted and plain scalars. Anchors, tags, block scalars and nesting inside
// sequences are rejected rather than guessed.
// ---------------------------------------------------------------------------

interface Line { readonly indent: number; readonly text: string; readonly no: number }

function stripComment(text: string): string {
  let quote = ""
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quote) {
      if (quote === '"' && char === "\\") index++
      else if (char === quote) quote = ""
    } else if (char === '"' || char === "'") quote = char
    else if (char === "#" && (index === 0 || /[ \t]/.test(text[index - 1]!))) return text.slice(0, index)
  }
  return text
}

function parseBlock(lines: readonly Line[], index: number, indent: number): [unknown, number] {
  const sequence = /^-(?:[ \t]|$)/.test(lines[index]!.text)
  const result: unknown[] | Record<string, unknown> = sequence ? [] : Object.create(null)
  while (index < lines.length && lines[index]!.indent === indent) {
    const line = lines[index]!
    if (/^-(?:[ \t]|$)/.test(line.text) !== sequence) fail(`line ${line.no}: cannot mix sequence items and mapping keys`)
    if (sequence) {
      const item = line.text.slice(1).trim()
      if (!item || splitKey(item, line.no)) fail(`line ${line.no}: sequence items must be scalars`)
      ;(result as unknown[]).push(scalar(item, line.no))
      index++
      continue
    }
    const entry = splitKey(line.text, line.no) ?? fail(`line ${line.no}: expected "key: value"`)
    const map = result as Record<string, unknown>
    if (Object.hasOwn(map, entry.key)) fail(`line ${line.no}: duplicate key "${entry.key}"`)
    index++
    if (entry.rest) map[entry.key] = scalar(entry.rest, line.no)
    else if (index < lines.length && lines[index]!.indent > indent) {
      const [value, next] = parseBlock(lines, index, lines[index]!.indent)
      map[entry.key] = value
      index = next
    } else fail(`line ${line.no}: "${entry.key}" has no value`)
  }
  if (index < lines.length && lines[index]!.indent > indent) fail(`line ${lines[index]!.no}: unexpected indentation`)
  return [result, index]
}

function splitKey(text: string, no: number): { key: string; rest: string } | undefined {
  let quote = ""
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quote) {
      if (quote === '"' && char === "\\") index++
      else if (char === quote) quote = ""
      continue
    }
    if (char === '"' || char === "'") {
      if (index !== 0) continue
      quote = char
      continue
    }
    if (char === ":" && (index + 1 === text.length || /[ \t]/.test(text[index + 1]!))) {
      const rawKey = text.slice(0, index).trim()
      if (!rawKey || "[{".includes(rawKey[0]!)) return
      const key = rawKey[0] === '"' || rawKey[0] === "'" ? scalar(rawKey, no) : rawKey
      if (typeof key !== "string") fail(`line ${no}: keys must be strings`)
      return { key: key as string, rest: text.slice(index + 1).trim() }
    }
  }
}

function scalar(text: string, no: number): unknown {
  if (text[0] === '"') {
    try { const value: unknown = JSON.parse(text); if (typeof value === "string") return value } catch {}
    return fail(`line ${no}: invalid double-quoted string`)
  }
  if (text[0] === "'") {
    if (!/^'(?:[^']|'')*'$/.test(text)) fail(`line ${no}: invalid single-quoted string`)
    return text.slice(1, -1).replace(/''/g, "'")
  }
  if (text[0] === "[") return flowSequence(text, no)
  if (text[0] === "{") {
    try { return JSON.parse(text) } catch { return fail(`line ${no}: flow mappings must be valid JSON`) }
  }
  if (/^[&*!%@`|>]/.test(text)) fail(`line ${no}: anchors, tags and block scalars are not supported`)
  if (/:[ \t]/.test(text)) fail(`line ${no}: quote values that contain ": "`)
  if (/^(?:true|True|TRUE)$/.test(text)) return true
  if (/^(?:false|False|FALSE)$/.test(text)) return false
  if (/^(?:null|Null|NULL|~)$/.test(text)) return null
  if (/^[-+]?(?:0|[1-9]\d*)$/.test(text)) return Number(text)
  if (/^[-+]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?$/.test(text)) return Number(text)
  return text
}

function flowSequence(text: string, no: number): unknown[] {
  if (!text.endsWith("]")) fail(`line ${no}: unterminated flow sequence`)
  const body = text.slice(1, -1)
  const items: string[] = []
  let quote = ""
  let current = ""
  for (let index = 0; index < body.length; index++) {
    const char = body[index]!
    if (quote) {
      current += char
      if (quote === '"' && char === "\\") current += body[++index] ?? ""
      else if (char === quote) quote = ""
    } else if (char === '"' || char === "'") { quote = char; current += char }
    else if (char === ",") { items.push(current.trim()); current = "" }
    else if (char === "[" || char === "{") fail(`line ${no}: nested flow collections are not supported`)
    else current += char
  }
  if (quote) fail(`line ${no}: unterminated string in flow sequence`)
  if (current.trim() || items.length) items.push(current.trim())
  if (items.length && items.at(-1) === "") items.pop()
  if (items.some((item) => !item)) fail(`line ${no}: empty flow sequence item`)
  return items.map((item) => scalar(item, no))
}

// ---------------------------------------------------------------------------
// Validation against the OpenCode MCP server config shape
// ---------------------------------------------------------------------------

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const PROTOCOLS = new Set(["legacy", "auto", "2026-07-28"])
const COMMON = new Set(["type", "timeout", "protocol", "pool"])
const LOCAL = new Set([...COMMON, "command", "cwd", "environment"])
const REMOTE = new Set([...COMMON, "url", "headers", "oauth"])
const OAUTH_STRINGS = new Set(["client_id", "client_secret", "scope", "redirect_uri", "auth_server_metadata_url"])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

function validateServers(raw: unknown): ReadonlyMap<string, ServerConfig> {
  if (!isRecord(raw)) fail("mcp must be a mapping of server names to configs")
  const servers = new Map<string, ServerConfig>()
  for (const name of Object.keys(raw as Record<string, unknown>)) {
    if (!NAME.test(name)) fail(`mcp server name "${name}" must match ${NAME}`)
    servers.set(name, validateServer(name, (raw as Record<string, unknown>)[name]))
  }
  if (!servers.size) fail("mcp declares no servers")
  return servers
}

function validateServer(name: string, raw: unknown): ServerConfig {
  const at = (key: string) => `mcp.${name}.${key}`
  if (!isRecord(raw)) fail(`mcp.${name} must be a mapping`)
  const config = raw as Record<string, unknown>
  if (config.type !== "local" && config.type !== "remote") fail(`${at("type")} must be "local" or "remote"`)
  for (const key of ["disabled", "codemode"]) {
    if (Object.hasOwn(config, key)) fail(`${at(key)} is managed by opencode-dynamic-mcp; remove it`)
  }
  const allowed = config.type === "local" ? LOCAL : REMOTE
  for (const key of Object.keys(config)) if (!allowed.has(key)) fail(`${at(key)} is not a supported ${config.type} server key`)
  const out: [string, unknown][] = [["type", config.type]]
  if (config.type === "local") {
    const command = config.command
    if (!Array.isArray(command) || !command.length || !command.every((part) => typeof part === "string" && part))
      fail(`${at("command")} must be a non-empty list of strings`)
    out.push(["command", [...(command as string[])]])
    if (Object.hasOwn(config, "cwd")) out.push(["cwd", text(config.cwd, at("cwd"))])
    if (Object.hasOwn(config, "environment")) out.push(["environment", strings(config.environment, at("environment"))])
  } else {
    const url = text(config.url, at("url"))
    if (!/^https?:\/\//.test(url) && !/^\{env:[^}]+\}/.test(url)) fail(`${at("url")} must be an http(s) URL`)
    out.push(["url", url])
    if (Object.hasOwn(config, "headers")) out.push(["headers", strings(config.headers, at("headers"))])
    if (Object.hasOwn(config, "oauth")) out.push(["oauth", oauth(config.oauth, at("oauth"))])
  }
  if (Object.hasOwn(config, "timeout")) out.push(["timeout", timeout(config.timeout, at("timeout"))])
  if (Object.hasOwn(config, "protocol")) {
    if (!PROTOCOLS.has(config.protocol as string)) fail(`${at("protocol")} must be one of ${[...PROTOCOLS].join(", ")}`)
    out.push(["protocol", config.protocol])
  }
  if (Object.hasOwn(config, "pool")) {
    if (typeof config.pool !== "boolean") fail(`${at("pool")} must be true or false`)
    out.push(["pool", config.pool])
  }
  return Object.fromEntries(out) as ServerConfig
}

function text(value: unknown, path: string): string {
  return typeof value === "string" && value ? value : fail(`${path} must be a non-empty string`)
}

function strings(value: unknown, path: string): Record<string, string> {
  if (!isRecord(value)) fail(`${path} must be a mapping of strings`)
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.some(([, item]) => typeof item !== "string")) fail(`${path} values must be strings`)
  return Object.fromEntries(entries) as Record<string, string>
}

function timeout(value: unknown, path: string) {
  if (!isRecord(value)) fail(`${path} must be a mapping`)
  const out: [string, number][] = []
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (!["startup", "catalog", "execution"].includes(key)) fail(`${path}.${key} is not a supported timeout`)
    if (!Number.isSafeInteger(item) || (item as number) <= 0) fail(`${path}.${key} must be a positive integer (milliseconds)`)
    out.push([key, item as number])
  }
  return Object.fromEntries(out)
}

function oauth(value: unknown, path: string) {
  if (value === false) return false
  if (!isRecord(value)) fail(`${path} must be false or a mapping`)
  const out: [string, unknown][] = []
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (OAUTH_STRINGS.has(key)) out.push([key, text(item, `${path}.${key}`)])
    else if (key === "callback_port" && Number.isSafeInteger(item) && (item as number) > 0) out.push([key, item])
    else fail(`${path}.${key} is not supported`)
  }
  return Object.fromEntries(out)
}

// ---------------------------------------------------------------------------
// Environment expansion, identity and trust
// ---------------------------------------------------------------------------

/** Replace every `{env:NAME}` in string values. A missing variable fails closed. */
export function expandEnv(name: string, config: ServerConfig, env: Readonly<Record<string, string | undefined>>): ServerConfig {
  const expand = (value: unknown): unknown => {
    if (typeof value === "string") return value.replace(/\{env:([^}]+)\}/g, (_match, variable: string) => {
      const resolved = env[variable]
      if (resolved === undefined) throw new Error(`MCP server ${name} needs environment variable ${variable}, which is not set.`)
      return resolved
    })
    if (Array.isArray(value)) return value.map(expand)
    if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]))
    return value
  }
  return expand(config) as ServerConfig
}

/** Order-independent identity, so two skills declaring the same server can share it. */
export function configKey(config: ServerConfig): string {
  return JSON.stringify(config, (_key, value: unknown) => isRecord(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : value)
}

/** Directories whose skills may declare MCP servers. v1: the global OpenCode skill folders only. */
export function trustedSkillRoots(env: Readonly<Record<string, string | undefined>>, home: string): string[] {
  const config = env.XDG_CONFIG_HOME || join(home, ".config")
  return [join(config, "opencode", "skills"), join(config, "opencode", "skill")]
}

/** Both paths must already be resolved with realpath, so symlinks cannot escape a root. */
export function isTrusted(realSkillPath: string, realRoots: readonly string[]): boolean {
  return realRoots.some((root) => realSkillPath.startsWith(root.endsWith(sep) ? root : root + sep))
}
