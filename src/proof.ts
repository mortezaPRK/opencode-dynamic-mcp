/** Read only the first owned generated header, never a quotation later in a body.
 * Accept raw Skill.content or V2.3 Skill.toModelOutput's native prelude.
 */
export function readOwnedRevision(content: string, skillID: string): string | undefined {
  const prelude = /^<skill_content name="([^"\r\n]+)">\r?\n# Skill: \1\r?\n\r?\n/.exec(content)
  const body = prelude ? content.slice(prelude[0].length) : content
  const header = /^\[opencode-dynamic-mcp-revision:([^:\]\r\n]+):([a-f0-9]{64})\](?:\r?\n|$)/.exec(body)
  return header?.[1] === skillID ? header[2] : undefined
}
