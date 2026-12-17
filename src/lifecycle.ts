import type { Plugin } from "@opencode/plugin"
import { Activation, revision, skillId } from "./core.ts"

export interface Guidance {
  body: string
  revision: string
}

export interface SessionState {
  activation: Activation
  guidance: Map<string, Guidance>
  eligible: Set<string>
  known: boolean
  recognized: Set<string>
}

export const marker = (name: string, rev: string) => `[opencode-dynamic-mcp-revision:${skillId(name)}:${rev}]`

/** Per-key ordered writes. Capture snapshots before enqueueing, never in the callback. */
export function persistence(storage: Plugin.Context["storage"]) {
  const pending = new Map<string, Promise<void>>()
  const enqueue = (key: string, write: () => Promise<void>) => {
    const next = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(write)
    pending.set(key, next)
    void next.finally(() => { if (pending.get(key) === next) pending.delete(key) }).catch(() => {})
    return next
  }
  return {
    saveActivation(id: string, activation: Activation) {
      const snapshot = activation.serialize()
      return enqueue(`session/${id}`, () => storage.set(`session/${id}`, { ...snapshot }))
    },
    removeSession: (id: string) => Promise.all([
      enqueue(`session/${id}`, () => storage.remove(`session/${id}`)),
      enqueue(`skill-grants/${id}`, () => storage.remove(`skill-grants/${id}`)),
    ]).then(() => {}),
    saveGrants(id: string, skills: readonly string[]) {
      const snapshot = { version: 1, skills: [...skills] }
      return enqueue(`skill-grants/${id}`, () => storage.set(`skill-grants/${id}`, snapshot))
    },
    /** Skill IDs whose MCP servers a session may use. Corrupt entries grant nothing. */
    async grants(id: string): Promise<string[]> {
      const value: unknown = await storage.get(`skill-grants/${id}`)
      if (!value || typeof value !== "object" || Array.isArray(value)) return []
      const { version, skills } = value as { version?: unknown; skills?: unknown }
      if (version !== 1 || !Array.isArray(skills) || !skills.every((skill) => typeof skill === "string" && skill)) return []
      return skills
    },
    saveGuidance(name: string, guidance: Guidance) {
      const snapshot = { version: 1, ...guidance }
      return enqueue(`instructions/${name}`, () => storage.set(`instructions/${name}`, snapshot))
    },
    async guidance(name: string): Promise<Guidance | undefined> {
      const value: unknown = await storage.get(`instructions/${name}`)
      if (!value || Array.isArray(value) || typeof value !== "object"
        || Object.keys(value).sort().join(",") !== "body,revision,version") return
      if (!("version" in value) || !("body" in value) || !("revision" in value)
        || value.version !== 1 || typeof value.body !== "string"
        || typeof value.revision !== "string" || revision(value.body) !== value.revision) return
      return { body: value.body, revision: value.revision }
    },
    async activation(id: string) {
      try { return new Activation(await storage.get(`session/${id}`)) }
      catch { return new Activation() }
    },
    async flush() { await Promise.all([...pending.values()]) },
  }
}

/** Fold latest successful native record per skill BEFORE inspecting proof text.
 * Context can be compacted/partial; the seed callback must never replace an
 * existing grant and must check the live activation map after this async read.
 */
export async function restoreHistory(
  ctx: Plugin.Context, id: string,
  seed: (id: string, content: string) => boolean,
): Promise<boolean> {
  const latest = new Map<string, string>()
  for (const message of await ctx.session.context({ sessionID: id })) {
    if (message.type === "skill") latest.set(message.skill, message.text)
    if (message.type === "user") for (const skill of message.skills ?? []) {
      if (typeof skill.text === "string") latest.set(skill.id, skill.text)
    }
    if (message.type !== "assistant") continue
    for (const part of message.content) {
      if (part.type !== "tool" || part.name !== "skill" || part.state.status !== "completed") continue
      const skill = part.state.input.id
      if (typeof skill !== "string") continue
      const content = part.state.content.filter((part) => part.type === "text").map((part) => part.text).join("\n")
      latest.set(skill, content)
    }
  }
  let changed = false
  for (const [id, content] of latest) changed = seed(id, content) || changed
  return changed
}
