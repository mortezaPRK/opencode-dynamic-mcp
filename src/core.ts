/** Pure metadata and activation helpers; no OpenCode or storage dependencies. */
import { createHash } from "node:crypto"

const HASH_PREFIX_LENGTH = 8
const DESCRIPTION_LIMIT = 320
const TOOL_DESCRIPTION_LIMIT = 140

export interface ToolInfo {
  readonly name: string
  readonly description?: string
}

/** The only accepted persisted activation format. */
export interface ActivationSnapshot {
  version: 1
  active: Record<string, string>
}

function requireText(value: string, label: string): string {
  if (typeof value !== "string") throw new TypeError(`${label} must be a string`)
  if (!value.trim()) throw new Error(`${label} must not be empty`)
  return value
}

/** Mirror V2's MCP tool namespace: replace each unsupported character with `_`. */
export function serverNamespace(name: string): string {
  return requireText(name, "server name").replace(/[^A-Za-z0-9_-]/g, "_")
}

/** SHA-256 of the exact UTF-8 content, without whitespace normalization. */
export function revision(text: string): string {
  if (typeof text !== "string") throw new TypeError("text must be a string")
  return createHash("sha256").update(text, "utf8").digest("hex")
}

/** Safe slugs stay short; normalized names get a hash of the original name. */
export function skillId(name: string): string {
  requireText(name, "server name")
  const slug = name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  if (slug === name) return `mcp-${slug}`
  return `mcp-${slug || "server"}-${revision(name).slice(0, HASH_PREFIX_LENGTH)}`
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

function clip(value: string, limit: number): string {
  if (value.length <= limit) return value
  // Avoid splitting a UTF-16 surrogate pair at the truncation boundary.
  const prefix = value.slice(0, limit - 3).replace(/[\uD800-\uDBFF]$/, "").trimEnd()
  return `${prefix}...`
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Deterministic, single-line server summary bounded to 320 UTF-16 code units. */
export function describe(name: string, tools: readonly ToolInfo[]): string {
  const server = clip(oneLine(requireText(name, "server name")), 64)
  const discovered = new Map<string, string>()
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!tool || typeof tool.name !== "string") continue
    const toolName = oneLine(tool.name)
    if (!toolName) continue
    const raw = typeof tool.description === "string" ? oneLine(tool.description) : ""
    const description = clip(raw.replace(/[.!?]+$/g, ""), TOOL_DESCRIPTION_LIMIT)
    const previous = discovered.get(toolName)
    if (previous === undefined || (description && (!previous || description < previous))) {
      discovered.set(toolName, description)
    }
  }

  const entries = [...discovered].sort(([left], [right]) => compare(left, right))
  if (!entries.length) return `MCP server ${JSON.stringify(server)} exposes no tools.`
  const noun = entries.length === 1 ? "tool" : "tools"
  const base = `MCP server ${JSON.stringify(server)} exposes ${entries.length} ${noun}: ${entries.map(([tool]) => tool).join(", ")}.`
  const capabilities = entries
    .map(([, description]) => description)
    .filter(Boolean)
    .map((description) => description.endsWith("...") ? description : `${description}.`)
  return clip(capabilities.length
    ? `${base} Capabilities: ${capabilities.join(" ")}`
    : `${base} Use this skill when a task needs these tools.`, DESCRIPTION_LIMIT)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Fail-closed grants for exact server-name/revision pairs. */
export class Activation {
  readonly #active = new Map<string, string>()

  constructor(state: unknown = undefined) {
    if (state === undefined) return
    if (!isRecord(state)) throw new TypeError("activation state must be an object")
    const keys = Reflect.ownKeys(state)
    if (keys.length !== 2 || !Object.hasOwn(state, "version") || !Object.hasOwn(state, "active")) {
      throw new Error("activation state must contain only version and active")
    }
    if (state.version !== 1) throw new Error("unsupported activation version")
    if (!isRecord(state.active)) throw new TypeError("activation active must be an object")
    for (const name of Reflect.ownKeys(state.active)) {
      if (typeof name !== "string") throw new TypeError("server name must be a string")
      const rev = state.active[name]
      if (typeof rev !== "string") throw new TypeError("revision must be a string")
      this.open(name, rev)
    }
  }

  /** Read-only view for inspecting grants; use open() to change them. */
  get active(): ReadonlyMap<string, string> {
    return this.#active
  }

  open(name: string, rev: string): void {
    this.#active.set(requireText(name, "server name"), requireText(rev, "revision"))
  }

  allows(name: string, rev: string): boolean {
    return typeof name === "string" && typeof rev === "string"
      && this.#active.has(name) && this.#active.get(name) === rev
  }

  /** Fresh JSON-compatible objects, with stable key ordering and safe own keys. */
  serialize(): ActivationSnapshot {
    return { version: 1, active: Object.fromEntries([...this.#active].sort(([a], [b]) => compare(a, b))) }
  }
}
