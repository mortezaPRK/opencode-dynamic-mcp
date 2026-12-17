import type { SessionRequest } from "@opencode/plugin/promise/session"
import { parseInstructions, reconstructInstructions } from "./instructions.ts"
import { serverNamespace } from "./core.ts"
import { joinTextParts, projectTextRanges, stripTextParts, type Part } from "./request-text.ts"

const routingConflict = (detail: string): never => {
  throw new Error(`MCP Code Mode routing conflict (${detail}). Remove the conflicting routing override and start a fresh session; retrying this session cannot clear its catalog baseline.`)
}

/** V2.3 keeps EVERY Code Mode namespace row, including '(N tools, none shown)'.
 * Reject, never rewrite/fold away, contaminated baselines or chronological history.
 * The MCP producer policy owns healthy routing before the immutable snapshot exists.
 */
function assertNativeCatalog(sources: readonly string[], names: ReadonlySet<string>) {
  const namespaces = new Map([...names].map((name) => {
    const namespace = serverNamespace(name)
    const escaped = namespace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    return [namespace, new RegExp(`^tools(?:\\.${escaped}(?![\\w$-])|\\[["']${escaped}["']\\])`)] as const
  }))
  for (const source of sources) for (const line of source.split(/\r?\n/)) {
    // namespaceLine() always includes a tool COUNT. The global search signature
    // is '- search({...})', not a namespace; intro/searchNote prose also uses
    // 'tools.ns.tool_name' as an example, not an actual tool listing.
    const row = /^- ([A-Za-z0-9_-]+) \(\d+ tools?(?:, (?:none shown|\d+ shown))?\)(?: \/\/.*)?$/.exec(line)?.[1]
    if (row && namespaces.has(row)) routingConflict(`namespace ${row}`)
    const listing = /^  - (tools(?:\.|\[).*)$/.exec(line)?.[1]
    const removedPrefix = "The following tools are no longer available and must not be called: "
    const removed = line.startsWith(removedPrefix) ? line.slice(removedPrefix.length).split(", ") : []
    for (const [namespace, expression] of namespaces) {
      if ((listing !== undefined && expression.test(listing)) || removed.some((path) => expression.test(path))
        || (line.startsWith("The following tool namespaces are no longer available")
        && line.includes(`\`${namespace}\``))) routingConflict(`namespace ${namespace}`)
    }
  }
}

export function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key] : undefined
}

export function text(value: unknown): string {
  if (typeof value === "string") return value
  if (!Array.isArray(value)) return ""
  return value.filter((part) => field(part, "type") === "text")
    .map((part) => field(part, "text")).filter((part) => typeof part === "string").join("\n")
}

/** Remove our prior system-only reinjections before adding current guidance. */
function stripLoadedParts<T extends Part>(parts: readonly T[]): T[] {
  const value = joinTextParts(parts)
  let start: number | undefined
  const ranges: { start: number; end: number }[] = []
  for (const tag of value.matchAll(/<\/?loaded_mcp_skill(?=[\s/>]|$)/g)) {
    const end = value.indexOf(">", tag.index) + 1
    const raw = value.slice(tag.index, end)
    if (/^<loaded_mcp_skill name="mcp-[a-z0-9-]+-[a-f0-9]{8}">$/.test(raw) && start === undefined) {
      start = tag.index
    } else if (raw === "</loaded_mcp_skill>" && start !== undefined) {
      ranges.push({ start, end })
      start = undefined
    } else throw new Error("Malformed MCP instructions; refusing to dispatch this request.")
  }
  if (start !== undefined) throw new Error("Malformed MCP instructions; refusing to dispatch this request.")
  return projectTextRanges(parts, ranges)
}

/** Recognition is broader than authorization. Validate all policy edits atomically. */
export function prepareInstructions(event: SessionRequest, names: ReadonlySet<string>): {
  snapshot: ReturnType<typeof reconstructInstructions>
  recognized: Set<string>
  system: SessionRequest["system"]
  messages: SessionRequest["messages"]
} {
  const recognized = new Set(names)
  const inventories = event.system.map((part) => field(field(part.metadata, "experimental"), "instructions"))
    .filter((inventory) => inventory !== undefined)
  // V2.3's outgoing SYSTEM conversion can lose the stored notice metadata.
  // Fold the epoch-filtered model-visible text in order; the renderer grammar
  // (not a user/assistant quotation or metadata flag) identifies MCP updates.
  const updates = event.messages.filter((message) => message.role === "system")
    .map((message) => joinTextParts(message.content))
  const parse = (value: string) => {
    const parsed = parseInstructions(value, recognized)
    if (parsed.status === "malformed") throw new Error("Malformed MCP instructions; refusing to dispatch this request.")
    return parsed
  }
  const discover = (source: string, notice: boolean) => {
    const parsed = parse(source)
    const candidates = new Set(recognized)
    for (const block of parsed.blocks) {
      const entries = block.kind === "wrapper" ? block.entries
        : parse(`<mcp_instructions>${source.slice(block.start, block.end)}</mcp_instructions>`).entries
      for (const entry of entries) {
        candidates.add(entry.name)
        if (block.kind === "wrapper") recognized.add(entry.name)
      }
    }
    if (!notice) return
    for (const block of parsed.blocks) {
      const evidence = reconstructInstructions([], [source.slice(0, block.end)], candidates)
      if (evidence.status === "known") for (const name of evidence.servers.keys()) recognized.add(name)
    }
  }
  for (const inventory of inventories) {
    if (!Array.isArray(inventory)) continue
    for (const entry of inventory) {
      if (field(entry, "key") !== "core/mcp-guidance") continue
      const source = field(entry, "text")
      if (typeof source === "string") discover(source, false)
    }
  }
  for (const update of updates) discover(update, true)
  const snapshot = reconstructInstructions(inventories.length === 1 ? inventories[0] : undefined, updates, recognized)
  const system = stripLoadedParts(stripTextParts(event.system, recognized))
  const messages = event.messages.map((message) => message.role !== "system" ? message : {
    ...message,
    content: stripLoadedParts(stripTextParts(message.content, recognized)),
  })
  const catalogs = inventories.flatMap((inventory) => Array.isArray(inventory)
    ? inventory.filter((entry) => field(entry, "key") === "core/codemode") : [])
  if (recognized.size && (catalogs.length > 1 || catalogs.some((entry) => typeof field(entry, "text") !== "string")))
    routingConflict("unsupported core/codemode evidence")
  assertNativeCatalog([
    ...catalogs.map((entry) => text(field(entry, "text"))),
    joinTextParts(system),
    ...messages.filter((message) => message.role === "system").map((message) => joinTextParts(message.content)),
  ], recognized)
  return { snapshot, recognized, system, messages }
}
