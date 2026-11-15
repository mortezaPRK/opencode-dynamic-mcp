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
    removeSession: (id: string) => enqueue(`session/${id}`, () => storage.remove(`session/${id}`)),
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

/** Resolved native records/attachments only: no plain user text or failed tool calls. */
export async function restoreHistory(
  ctx: Plugin.Context, id: string,
  accept: (id: string, content: string) => boolean,
): Promise<boolean> {
  let changed = false
  for (const message of await ctx.session.context({ sessionID: id })) {
    if (message.type === "skill") changed = accept(message.skill, message.text) || changed
    if (message.type === "user") for (const skill of message.skills ?? []) {
      if (typeof skill.text === "string") changed = accept(skill.id, skill.text) || changed
    }
    if (message.type !== "assistant") continue
    for (const part of message.content) {
      if (part.type !== "tool" || part.name !== "skill" || part.state.status !== "completed") continue
      const skill = part.state.input.id
      if (typeof skill !== "string") continue
      const content = part.state.content.filter((part) => part.type === "text").map((part) => part.text).join("\n")
      changed = accept(skill, content) || changed
    }
  }
  return changed
}
