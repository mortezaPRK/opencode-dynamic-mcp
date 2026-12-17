/** Model-free host: immutable replay plus V2.3 Promise-adapter executor wrapping. */
import plugin from "../src/index.ts"
import { serverNamespace } from "../src/core.ts"

function registry(source, key = "id", promiseTools = false) {
  const transforms = []
  let cached
  // adapter.ts promiseExecutor() constructs a fresh wrapper on EVERY public
  // list/editor.list/editor.get/editor.update read, even without a registry edit.
  const read = (entry) => !entry || !promiseTools ? entry : {
    ...entry, execute: (input, context) => entry.execute(input, context),
  }
  const invalidate = async () => { cached = undefined }
  const list = async () => {
    if (cached) return cached.map(read)
    const entries = new Map((typeof source === "function" ? source() : source).map((entry) => [entry[key], { ...entry }]))
    const editor = {
      list: () => [...entries.values()].map(read),
      get: (id) => read(entries.get(id)),
      add: (entry) => {
        const id = promiseTools && !entry.id ? [entry.options?.namespace, entry.name].filter(Boolean).join("_") : entry[key]
        entries.set(id, { ...entry, [key]: id })
      },
      update: (id, update) => {
        if (!entries.has(id)) return
        const current = entries.get(id)
        const draft = read({ ...current, options: current.options && { ...current.options } })
        update(draft)
        const execute = draft.execute
        entries.set(id, !promiseTools ? draft : { ...draft, execute: (input, context) => execute(input, context) })
      },
      remove: (id) => entries.delete(id),
    }
    for (const transform of transforms) transform(editor)
    cached = [...entries.values()]
    return cached.map(read)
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

export async function host({ servers = ["docs"], tools = [tool("docs")], skills = [], version = "2.3.0", options = {}, storage = new Map(), history = new Map(), skillExecute, dynamic } = {}) {
  const serverRecord = (server) => typeof server === "string"
    ? { name: server, status: { status: "connected" }, config: { type: "remote", url: "https://example.test" } }
    : server
  const config = servers.map(serverRecord)
  const hooks = { tool: new Map(), session: new Map(), permission: new Map() }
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
  const assertNativePermission = async (action, sessionID, { resources = ["*"], metadata = {}, effect = "allow" } = {}) => {
    if (effect === "deny") throw new Error("host permission denied")
    const event = await fire("permission", "evaluate", {
      sessionID, action, resources, metadata, effect,
      source: { type: "tool", messageID: "message", id: "call" },
    })
    if (event.effect === "deny") throw new Error(event.message ?? "host permission denied")
    return event // Ask is approved only after evaluation; never upgraded by a hook.
  }
  let effectiveMCP = []
  let mcpSignature = ""
  const producerNamespaces = new Set(config.map((entry) => serverNamespace(entry.name)))
  // Faithful MCP producer: discovery copies config.codemode before the tool
  // registry / snapshot exists, not as a context-time repair of captured tools.
  const toolRegistry = registry(() => tools.flatMap((entry) => {
    const namespace = entry.options?.namespace
    if (!producerNamespaces.has(namespace)) return [entry]
    const server = effectiveMCP.find((server) => serverNamespace(server.name) === namespace)
    if (!server || server.status.status !== "connected") return []
    return [{ ...entry, options: { ...entry.options, codemode: server.config.codemode !== false }, execute: async (input, context) => {
      await assertNativePermission(entry.id, context.sessionID, { metadata: { input } })
      return entry.execute(input, context)
    } }]
  }), "id", true)
  const skillRegistry = registry(skills)
  const prepareSkill = async (input) => {
    const skill = (await skillRegistry.list()).find((skill) => skill.id === input.id)
    if (!skill) throw new Error(`Unable to load skill ${input.id}`)
    const directory = skill.path.startsWith("skill://") ? `skill://${skill.id}` : skill.path
    const content = [
      `<skill_content name="${skill.name}">`, `# Skill: ${skill.name}`, "", skill.content.trim(), "",
      `Base directory for this skill: ${directory}`,
      "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
      "Note: file list is sampled.", "", "<skill_files>", "</skill_files>", "</skill_content>",
    ].join("\n")
    return { output: { directory, content }, content, metadata: { name: skill.name, directory } }
  }
  const nativeSkill = {
    id: "skill", name: "skill", description: "Load a skill", input: { type: "object", properties: {} },
    options: { codemode: false },
    execute: (input, context) => skillExecute ? skillExecute(input, context, prepareSkill) : prepareSkill(input),
  }
  if (!tools.some((tool) => tool.id === "skill")) tools.push(nativeSkill)
  const mcpRegistry = registry(config, "name")
  // Faithful runtime model of the V2 MCP producer for servers that plugins add with editor.set():
  // a disabled server is never started; an enabled one connects when the host reconciles.
  // `dynamic.status(name, config)` picks the outcome (default: connected).
  const dynamicNames = new Set()
  const started = []
  const lastDynamic = new Map()
  const resolveStatus = (entry) => {
    if (entry.config.disabled) return { status: "disabled" }
    const chosen = dynamic?.status?.(entry.name, entry.config)
    return chosen ?? { status: "connected" }
  }
  const subscribers = new Set()
  const emit = async (event) => Promise.all([...subscribers].map((subscriber) => subscriber(event)))
  const ctx = {
    app: { name: "opencode", version, channel: "stable" },
    location: { directory: "/workspace" },
    options,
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
        effectiveMCP = (await mcpRegistry.list()).map((entry) => {
          if (!dynamicNames.has(entry.name)) return entry
          const status = resolveStatus(entry)
          if (status.status === "connected" && lastDynamic.get(entry.name) !== "connected") started.push(entry.name)
          lastDynamic.set(entry.name, status.status)
          return { ...entry, status }
        })
        for (const server of effectiveMCP) producerNamespaces.add(serverNamespace(server.name))
        const signature = JSON.stringify(effectiveMCP)
        if (signature !== mcpSignature) {
          mcpSignature = signature
          await toolRegistry.reload()
        }
        return { data: effectiveMCP }
      },
      transform: (callback) => mcpRegistry.transform((editor) => callback({
        list: () => editor.list().map((entry) => [entry.name, entry.config]),
        get: (name) => editor.get(name)?.config,
        update: (name, update) => editor.update(name, (entry) => {
          entry.config = { ...entry.config }
          update(entry.config)
        }),
        set: (name, value) => {
          dynamicNames.add(name)
          editor.add({ name, config: structuredClone(value), status: { status: "pending" } })
        },
        remove: (name) => editor.remove(name),
      })),
      reload: mcpRegistry.reload,
    },
    tool: { ...toolRegistry, list: async () => { await ctx.mcp.list(); return toolRegistry.list() }, hook: hook("tool") },
    skill: { ...skillRegistry, list: async () => ({ data: await skillRegistry.list() }) },
    session: { hook: hook("session"), context: async ({ sessionID }) => structuredClone(history.get(sessionID) ?? []) },
    permission: { hook: hook("permission"), assert: async (input) => {
      await assertNativePermission(input.action, input.sessionID, { resources: input.resources, metadata: input.metadata })
    } },
  }
  const cleanup = await plugin.setup(ctx)
  // Tool.snapshot() fixes these partitions BEFORE session hooks. Context gets
  // copies of definitions only, not the captured Code Mode inventory/executors.
  const snapshot = async ({ codeModeEnabled = true } = {}) => {
    const inventory = await ctx.tool.list()
    const native = new Map(inventory.filter((entry) => !codeModeEnabled || entry.options?.codemode === false)
      .map((entry) => [entry.id, entry]))
    const codeMode = new Map(inventory.filter((entry) => entry.options?.codemode !== false)
      .map((entry) => [entry.id, entry]))
    return {
      native, codeMode,
      get definitions() {
        return {
          ...Object.fromEntries([...native].map(([id, entry]) => [id, {
            description: entry.description, input: structuredClone(entry.input),
          }])),
          ...(codeModeEnabled ? { execute: { description: "Run JavaScript in a confined Code Mode runtime.", input: {
            type: "object", properties: { code: { type: "string" } }, required: ["code"],
          } } } : {}),
        }
      },
    }
  }
  const after = (sessionID, input, result, status = "completed") => fire("tool", "execute.after", {
    sessionID, tool: "skill", input, status, result,
  })
  return {
    ctx, cleanup, fire, after, emit, storage, history, tools, config, skills, subscribers, snapshot, started,
    assertNativePermission,
    refresh: async () => {
      await ctx.mcp.reload()
      await ctx.tool.reload()
      await ctx.skill.reload()
      await emit({ type: "mcp.status.changed", data: {} })
    },
    setServers: async (servers) => { config.splice(0, config.length, ...servers.map(serverRecord)); await mcpRegistry.reload() },
    setTools: async (entries) => {
      tools.splice(0, tools.length, ...entries)
      if (!tools.some((tool) => tool.id === "skill")) tools.push(nativeSkill)
      await toolRegistry.reload()
    },
    skill: async (id) => (await ctx.skill.list()).data.find((skill) => skill.id === id),
    context: async (sessionID = "one", entries = { docs: "private guidance" }, extra = {}) => {
      const event = {
        sessionID,
        system: [{ type: "text", text: `ordinary system\n${mcpText(entries)}`, metadata: {
          experimental: { instructions: [{ key: "core/mcp-guidance", text: mcpText(entries) }] },
        } }],
        messages: [], tools: (await snapshot()).definitions,
        ...extra,
      }
      return fire("session", "context", event)
    },
    call: async (sessionID, name, input = {}) => {
      await fire("tool", "execute.before", { sessionID, tool: name, input })
      const result = await (await ctx.tool.list()).find((tool) => tool.id === name)?.execute(input, { sessionID })
      await fire("tool", "execute.after", { sessionID, tool: name, input, result, status: "completed" })
      return result
    },
  }
}
