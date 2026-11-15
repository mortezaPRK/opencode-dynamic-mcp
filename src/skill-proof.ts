const prefix = "[opencode-dynamic-mcp-revision:"

function firstHeader(text: string) {
  const rendered = text.trim()
  const native = /^<skill_content name="([^\n]*)">\n# Skill: \1\n\n/.exec(rendered)
  const start = native ? native[0].length : 0
  if (!rendered.startsWith(prefix, start)) return undefined
  const end = rendered.indexOf("\n", start)
  const line = rendered.slice(start, end < 0 ? undefined : end)
  const match = /^\[opencode-dynamic-mcp-revision:([^:\]\r\n]+):([a-f0-9]{64})\]$/.exec(line)
  return match ? { start, id: match[1], revision: match[2] } : undefined
}

/** Read the first owned header, never a proof quoted inside a server's body. */
export function readOwnedRevision(text: string, skillID: string): string | undefined {
  const header = firstHeader(text)
  return header?.id === skillID ? header.revision : undefined
}

/** Compare the actual V2 virtual-skill payload, preserving internal whitespace. */
export function matchesSnapshot(text: string, skillID: string, expectedRev: string, expectedCanonicalSkillContent: string): boolean {
  const header = firstHeader(text)
  if (!header || header.id !== skillID || header.revision !== expectedRev) return false
  const expected = expectedCanonicalSkillContent.trim()
  // V2 Skill.Info also exposes raw canonical content. It must match completely;
  // a header alone is never sufficient proof of loading.
  if (text.trim() === expected) return true
  const footer = `\n\nBase directory for this skill: skill://${skillID}\nRelative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.\nNote: file list is sampled.`
  const rendered = text.trim()
  const end = rendered.lastIndexOf(footer)
  return rendered.startsWith("<skill_content name=\"") && end > header.start
    && rendered.slice(header.start, end).trim() === expected
}
