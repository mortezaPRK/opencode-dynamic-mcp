import { parseInstructions } from "./instructions.ts"

export interface Part {
  readonly type: string
  readonly text?: unknown
}

export function joinTextParts(parts: readonly Part[]): string {
  return parts.filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n")
}

/** Parse one logical message, then project removal ranges onto its original parts. */
export function stripTextParts<T extends Part>(parts: readonly T[], recognized: ReadonlySet<string>): T[] {
  const parsed = parseInstructions(joinTextParts(parts), recognized)
  if (parsed.status === "malformed") throw new Error("Malformed MCP instructions; refusing to dispatch this request.")
  const ranges = parsed.blocks.filter((block) => block.strip)
  return projectTextRanges(parts, ranges)
}

/** Project ordered, non-overlapping ranges from the joined text span. */
export function projectTextRanges<T extends Part>(parts: readonly T[], ranges: readonly { start: number; end: number }[]): T[] {
  let offset = 0
  let first = true
  return parts.map((part) => {
    if (part.type !== "text" || typeof part.text !== "string") return part
    if (!first) offset++ // Synthetic joining newline does not belong to either part.
    first = false
    const start = offset
    offset += part.text.length
    let through = 0
    let result = ""
    for (const range of ranges) {
      const from = Math.max(start, range.start) - start
      const to = Math.min(offset, range.end) - start
      if (from >= to) continue
      result += part.text.slice(through, from)
      through = to
    }
    result += part.text.slice(through)
    return result === part.text ? part : { ...part, text: result }
  })
}
