import type { SessionRequest } from "@opencode/plugin/promise/session"
import { parseInstructions, reconstructInstructions } from "./instructions.ts"
import { joinTextParts, stripTextParts } from "./request-text.ts"

export function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key] : undefined
}

/** Recognition is broader than authorization. Validate all policy edits atomically. */
export function prepareInstructions(event: SessionRequest): {
  snapshot: ReturnType<typeof reconstructInstructions>
  recognized: Set<string>
  system: SessionRequest["system"]
  messages: SessionRequest["messages"]
} {
  const recognized = new Set<string>()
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
  const system = stripTextParts(event.system, recognized)
  const messages = event.messages.map((message) => message.role !== "system" ? message : {
    ...message,
    content: stripTextParts(message.content, recognized),
  })
  return { snapshot, recognized, system, messages }
}
