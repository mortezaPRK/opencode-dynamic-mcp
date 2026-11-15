/** Small model-free host: lazy registry replay, disposal, and stable tool snapshots. */
import plugin from "../src/index.ts"

function registry(source, key = "id") {
  const transforms = []
  let cached
  const invalidate = async () => { cached = undefined }
  const list = async () => {
    if (cached) return cached
    const entries = new Map(source.map((entry) => [entry[key], { ...entry }]))
    const editor = {
      list: () => [...entries.values()],
      get: (id) => entries.get(id),
      add: (entry) => entries.set(entry[key], { ...entry }),
      update: (id, update) => {
        if (!entries.has(id)) return
        const draft = { ...entries.get(id) }
        update(draft)
        entries.set(id, draft)
      },
      remove: (id) => entries.delete(id),
    }
    for (const transform of transforms) transform(editor)
    cached = [...entries.values()]
    return cached
  }
  return {
    list, reload: invalidate,
    transform: async (callback) => {
      transforms.push(callback)
      await invalidate()
      return { dispose: async () => {
        const index = transforms.indexOf(callback)
        if (index !== -1) transforms.splice(index, 1)
        await invalidate()
      } }
    },
  }
}

export const mcpText = (entries) => `<mcp_instructions>${Object.entries(entries).map(([name, body]) =>
  `<server name="${name}">${body}</server>`).join("")}</mcp_instructions>`

export const tool = (namespace, name = "lookup", options = {}) => ({
  id: `${namespace}_${name}`, name, description: `Find ${namespace} records`,
  input: { type: "object", properties: {} },
  options: { namespace, codemode: true, ...options },
  execute: async () => ({ content: `${namespace} executed` }),
})

export async function host({ servers = ["docs"], tools = [tool("docs")], skills = [], version = "2.3.0", storage = new Map(), history = new Map() } = {}) {
  const config = servers.map((server) => typeof server === "string"
    ? { name: server, status: { status: "connected" }, config: { type: "remote", url: "https://example.test" } }
    : server)
  const hooks = { tool: new Map(), session: new Map() }
  const hook = (domain) => async (name, callback) => {
    const callbacks = hooks[domain].get(name) ?? []
    callbacks.push(callback)
    hooks[domain].set(name, callbacks)
    return { dispose: async () => {
      const index = callbacks.indexOf(callback)
      if (index !== -1) callbacks.splice(index, 1)
    } }
  }
  const fire = async (domain, name, event) => {
    for (const callback of [...(hooks[domain].get(name) ?? [])]) await callback(event)
    return event
  }
  const toolRegistry = registry(tools)
  const skillRegistry = registry(skills)
  const mcpRegistry = registry(config, "name")
  const subscribers = new Set()
  const emit = async (event) => Promise.all([...subscribers].map((subscriber) => subscriber(event)))
  const ctx = {
    app: { name: "opencode", version, channel: "stable" },
    location: { directory: "/workspace" },
    storage: {
      get: async (key) => structuredClone(storage.get(key)),
      set: async (key, value) => { storage.set(key, structuredClone(value)) },
      remove: async (key) => { storage.delete(key) },
    },
    event: {
      subscribe({ types, signal }) {
        const queue = []
        let wake
        let done = false
        const subscriber = (event) => !types.includes(event.type) ? Promise.resolve() : new Promise((resolve) => {
          queue.push({ event, resolve }); wake?.(); wake = undefined
        })
        subscribers.add(subscriber)
        signal.addEventListener("abort", () => { done = true; wake?.() }, { once: true })
        return (async function* () {
          try {
            while (!done) {
              if (!queue.length) await new Promise((resolve) => { wake = resolve })
              if (done) break
              const { event, resolve } = queue.shift()
              try { yield event } finally { resolve() }
            }
          } finally {
            subscribers.delete(subscriber)
            for (const { resolve } of queue) resolve()
          }
        })()
      },
    },
    mcp: {
      list: async () => {
        await mcpRegistry.list()
        return { data: config }
      },
      transform: (callback) => mcpRegistry.transform((editor) => callback({
        list: () => editor.list().map((entry) => [entry.name, entry.config]),
      })),
      reload: mcpRegistry.reload,
    },
    tool: { ...toolRegistry, hook: hook("tool") },
    skill: { ...skillRegistry, list: async () => ({ data: await skillRegistry.list() }) },
    session: { hook: hook("session"), context: async ({ sessionID }) => structuredClone(history.get(sessionID) ?? []) },
  }
  const cleanup = await plugin.setup(ctx)
  const after = (sessionID, input, result, status = "completed") => fire("tool", "execute.after", {
    sessionID, tool: "skill", input, status, result,
  })
  return {
    ctx, cleanup, fire, after, emit, storage, history, tools, config, skills, subscribers,
    refresh: async () => {
      await ctx.mcp.reload()
      await ctx.tool.reload()
      await ctx.skill.reload()
      await emit({ type: "mcp.status.changed", data: {} })
    },
    skill: async (id) => (await ctx.skill.list()).data.find((skill) => skill.id === id),
    context: async (sessionID = "one", entries = { docs: "private guidance" }, extra = {}) => {
      const event = {
        sessionID,
        system: [{ type: "text", text: `ordinary system\n${mcpText(entries)}`, metadata: {
          experimental: { instructions: [{ key: "core/mcp-guidance", text: mcpText(entries) }] },
        } }],
        messages: [], tools: Object.fromEntries((await ctx.tool.list()).map((tool) => [tool.id, tool])),
        ...extra,
      }
      return fire("session", "context", event)
    },
    call: async (sessionID, name, input = {}) => {
      await fire("tool", "execute.before", { sessionID, tool: name, input })
      const result = name === "skill"
        ? { content: `Loaded skill:\n${(await ctx.skill.list()).data.find((skill) => skill.id === input.id)?.content ?? ""}` }
        : await (await ctx.tool.list()).find((tool) => tool.id === name)?.execute(input, { sessionID })
      await fire("tool", "execute.after", { sessionID, tool: name, input, result, status: "completed" })
      return result
    },
  }
}
