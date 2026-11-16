/** Pure V2.3.0 MCP instruction parsing; callers must supply only trusted system text.
 * Sources: packages/core/src/{mcp/instructions,instructions/index,session/instruction-state}.ts
 * in https://github.com/anomalyco/opencode/tree/v2.3.0
 * Bodies are rendered bytes, including indentation and the Code Mode preamble: never trim them.
 */
export interface ServerInstructions {
  readonly name: string
  readonly body: string
}

interface Block {
  readonly start: number
  readonly end: number
  readonly kind: "wrapper" | "server"
  readonly entries: readonly ServerInstructions[]
  readonly strip: boolean
}

export type ParsedInstructions =
  | { readonly status: "known"; readonly entries: readonly ServerInstructions[]; readonly blocks: readonly Block[]; readonly stripped: string }
  | { readonly status: "malformed"; readonly stripped: "" }

// Deliberately only two tags, not an XML parser. Quoted attribute values may contain `>`.
const tagPattern = /<\/?(?:mcp_instructions|server)(?=[\s/>]|$)/g
const openingPattern = /^<(mcp_instructions|server)((?:\s+[A-Za-z_:][\w:.-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*>$/
const attributePattern = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

/** Capture and strip with one grammar. Bare blocks require exact eligible server names.
 * Standalone bare blocks are supported; in messages with MCP source boundaries, only
 * bare blocks inside an added/changed group are captured. Unrelated sources stay intact.
 * A recognized malformed wrapper invalidates the entire input; `stripped` is empty so
 * a caller cannot accidentally forward partially parsed instructions. Do not use on user text.
 */
export function parseInstructions(text: string, eligibleServers: ReadonlySet<string>): ParsedInstructions {
  const blocks: Block[] = []
  let wrapper: { start: number; through: number; entries: ServerInstructions[] } | undefined
  let server: { start: number; bodyStart: number; name: string; eligible: boolean } | undefined
  const malformed = (): ParsedInstructions => ({ status: "malformed", stripped: "" })
  const tags = new RegExp(tagPattern)
  for (let match; (match = tags.exec(text));) {
    const start = match.index
    let quote = ""
    let end = start + match[0].length
    for (; end < text.length; end++) {
      const char = text[end]
      if (quote) { if (char === quote) quote = "" }
      else if (char === '"' || char === "'") quote = char
      else if (char === ">") break
    }
    if (end === text.length) return malformed()
    end++
    const raw = text.slice(start, end)
    tags.lastIndex = end
    const closing = /^<\/(mcp_instructions|server)\s*>$/.exec(raw)
    if (closing) {
      if (closing[1] === "server") {
        if (!server) return malformed()
        const entry = { name: server.name, body: text.slice(server.bodyStart, start) }
        if (server.eligible) {
          if (wrapper) wrapper.entries.push(entry)
        }
        if (wrapper) wrapper.through = end
        else blocks.push({ start: server.start, end, kind: "server", entries: server.eligible ? [entry] : [], strip: server.eligible })
        server = undefined
      } else {
        if (!wrapper || server || text.slice(wrapper.through, start).trim()) return malformed()
        blocks.push({ start: wrapper.start, end, kind: "wrapper", entries: wrapper.entries, strip: true })
        wrapper = undefined
      }
      continue
    }
    const opening = openingPattern.exec(raw)
    if (!opening) return malformed()
    const attributes = new Map<string, string>()
    for (const attr of opening[2].matchAll(attributePattern)) {
      if (attributes.has(attr[1])) return malformed()
      attributes.set(attr[1], attr[2] ?? attr[3])
    }
    if (opening[1] === "mcp_instructions") {
      if (wrapper || server) return malformed()
      wrapper = { start, through: end, entries: [] }
    } else {
      if (server) return malformed()
      if (wrapper && text.slice(wrapper.through, start).trim()) return malformed()
      const name = attributes.get("name")
      if (!name?.trim()) return malformed()
      server = { start, bodyStart: end, name, eligible: !!wrapper || eligibleServers.has(name) }
    }
  }
  if (wrapper || server) return malformed()
  // Use the same top-level source grammar as reconstruction; never inspect block bodies.
  let through = 0
  const gaps = blocks.map((block) => {
    const lines = sourceLines(text.slice(through, block.start))
    through = block.end
    return lines
  })
  gaps.push(sourceLines(text.slice(through)))
  // Decide message scope before capturing preceding bare blocks, using gaps only.
  // Headings quoted inside opaque server bodies must not disable standalone capture.
  let scoped = blocks.some((block) => block.kind === "wrapper")
    || gaps.some((lines) => lines.some((line) => line.kind !== "blank" && line.kind !== "unrelated"))
  let group: "delta" | "replacement" | undefined
  const recognized = blocks.map((block, index): Block => {
    for (const line of gaps[index]) {
      if (line.kind === "blank") continue
      if (line.kind === "delta" || line.kind === "replacement") {
        scoped = true
        group = line.kind
      } else if (scoped || line.kind !== "unrelated") {
        scoped = true
        group = undefined
      }
    }
    if (block.kind === "wrapper") {
      scoped = true
      group = undefined
      return block
    }
    if (block.strip && (!scoped || group === "delta")) return block
    if (scoped) group = undefined
    return { ...block, entries: [], strip: false }
  })
  let stripped = ""
  let offset = 0
  for (const block of recognized) {
    if (!block.strip) continue
    stripped += text.slice(offset, block.start)
    offset = block.end
  }
  stripped += text.slice(offset)
  return { status: "known", entries: recognized.flatMap((block) => block.entries), blocks: recognized, stripped }
}

export type InstructionSnapshot =
  | { readonly status: "known"; readonly servers: ReadonlyMap<string, string> }
  | { readonly status: "unknown"; readonly reason: string }

const key = "core/mcp-guidance"
const added = "New MCP server instructions are available in addition to those previously listed:"
const changed = "The following MCP server instructions have changed. Each entry replaces the previously listed server with the same name:"
const replaced = "The available MCP server instructions have changed. This list supersedes the previous one."
const removedAll = "MCP server instructions are no longer available."
const removedPrefix = "Instructions for the following MCP servers are no longer available:"

/** Shared source boundaries for capture/removal and folding; bodies are skipped by callers. */
function sourceLines(part: string) {
  return part.split(/\r?\n/).map((raw) => {
    const text = raw.trim()
    const kind = !text ? "blank" : text === added || text === changed ? "delta"
      : text === replaced ? "replacement" : text === removedAll ? "removedAll"
      : text.startsWith(removedPrefix) ? "removed" : "unrelated"
    return { text, kind } as const
  })
}

/** Fold the epoch inventory, then system-message text in model-visible chronological order.
 * Pass metadata.experimental.instructions (not system.text) as `inventory`. A valid
 * inventory without core/mcp-guidance is known empty; absent/invalid inventory is unknown.
 * Updates must be from this same epoch. No history sorting, cache, revisions, or generations.
 * Only the normal context hook should promote this result into a runtime cache.
 */
export function reconstructInstructions(
  inventory: unknown,
  updates: readonly string[],
  eligibleServers: ReadonlySet<string>,
): InstructionSnapshot {
  const unknown = (reason: string): InstructionSnapshot => ({ status: "unknown", reason })
  if (!Array.isArray(inventory) || !inventory.every((item) => item !== null && typeof item === "object"
    && typeof item.key === "string" && typeof item.text === "string")) return unknown("missing or invalid baseline inventory")
  const baseline = inventory.filter((item) => item.key === key)
  if (baseline.length > 1) return unknown("duplicate MCP baseline")
  const servers = new Map<string, string>()
  const eligible = new Set(eligibleServers)
  if (baseline.length) {
    const parsed = parseInstructions(baseline[0].text, eligible)
    if (parsed.status !== "known" || parsed.blocks.length !== 1 || parsed.blocks[0].kind !== "wrapper"
      || parsed.stripped.trim()) return unknown("invalid MCP baseline")
    for (const entry of parsed.entries) {
      if (servers.has(entry.name)) return unknown("duplicate baseline server")
      servers.set(entry.name, entry.body)
      eligible.add(entry.name)
    }
  }
  for (const text of updates) {
    const parsed = parseInstructions(text, eligible)
    if (parsed.status !== "known") return unknown("malformed MCP update")
    if (parsed.blocks.filter((block) => block.kind === "wrapper").length > 1) return unknown("multiple MCP snapshots in one update")
    let offset = 0
    let group: "delta" | "replacement" | undefined
    let needsPayload = false
    let failure = false
    // One source update per message; repeated names across later messages are valid.
    const seen = new Set<string>()
    const endGroup = () => {
      if (needsPayload) failure = true
      group = undefined
      needsPayload = false
    }
    const notices = (part: string) => {
      for (const { text: line, kind } of sourceLines(part)) {
        if (kind === "blank") continue
        if (kind === "delta" || kind === "replacement") {
          endGroup()
          group = kind
          needsPayload = true
        } else if (kind === "removedAll") { endGroup(); servers.clear() }
        else if (kind === "removed") {
          endGroup()
          if (!line.endsWith(".")) { failure = true; continue }
          const payload = line.slice(removedPrefix.length, -1)
          if (!payload.trim()) { failure = true; continue }
          const list = payload.startsWith(" ") ? payload.slice(1) : payload
          const names = list.split(", ")
          // Only comma-containing names occurring at whole-token boundaries in this
          // removal list are ambiguous; unrelated historical names do not block removal.
          const boundedList = `, ${list}, `
          if ([...eligible].some((name) => name.includes(", ") && boundedList.includes(`, ${name}, `))
            || names.some((name) => !eligible.has(name))) {
            failure = true
            continue
          }
          for (const name of names) servers.delete(name)
        } else endGroup() // V2 joins unrelated source updates into this same message.
      }
    }
    for (const block of parsed.blocks) {
      notices(text.slice(offset, block.start))
      if (block.kind === "wrapper") {
        if (group === "delta") failure = true
        needsPayload = false
        servers.clear()
      } else if (group === "replacement" || !block.entries.length) {
        if (group) failure = true
        endGroup()
      }
      if (block.kind === "wrapper" || group === "delta") {
        needsPayload = false
        for (const entry of block.entries) {
          if (seen.has(entry.name)) failure = true
          seen.add(entry.name)
          servers.set(entry.name, entry.body)
          eligible.add(entry.name)
        }
      }
      if (block.kind === "wrapper") endGroup()
      offset = block.end
    }
    notices(text.slice(offset))
    endGroup()
    if (failure) return unknown("unsupported MCP payload, ambiguous removal or duplicate update")
  }
  return { status: "known", servers }
}
