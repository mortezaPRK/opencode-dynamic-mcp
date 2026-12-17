/** Lifecycle of MCP servers declared by skills: discover, register disabled, connect on load, disconnect when idle. */
import { readFile, realpath } from "node:fs/promises"
import { isAbsolute } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { serverNamespace } from "./core.ts"
import { configKey, expandEnv, isTrusted, readSkillMcp, trustedSkillRoots, type ServerConfig } from "./skill-mcp.ts"

type Context = Plugin.Context
type Editor = Parameters<Parameters<Context["mcp"]["transform"]>[0]>[0]

export type Declaration =
  | { readonly kind: "servers"; readonly names: readonly string[] }
  | { readonly kind: "untrusted" }
  | { readonly kind: "invalid"; readonly error: string }

export interface Outcome {
  readonly name: string
  readonly status: "connected" | "failed" | "needs_auth" | "timeout" | "blocked"
  readonly tools?: number
  readonly error?: string
}

export interface SkillServerOptions {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly home: string
  /** Disconnect a server after this long without a request from a session that loaded its skill. 0 disables. */
  readonly idleMs: number
  readonly grants: {
    readonly load: (sessionID: string) => Promise<string[]>
    readonly save: (sessionID: string, skills: readonly string[]) => Promise<void>
  }
}

const DEFAULT_STARTUP_MS = 20_000
const DEFAULT_CATALOG_MS = 10_000
const EMPTY_CATALOG_GRACE_MS = 1_000
const POLL_MS = 50
/** After a failed or timed-out connection, requests don't retry it for this long. Loading the skill always retries. */
const RETRY_MS = 60_000
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const clip = (text: string, limit = 300) => text.length <= limit ? text : `${text.slice(0, limit - 3)}...`

export function skillServers(ctx: Context, options: SkillServerOptions) {
  let declarations = new Map<string, Declaration>()
  let configs = new Map<string, ServerConfig>()
  let owners = new Map<string, readonly string[]>()
  let signature = ""
  let supported = true
  const blocked = new Map<string, string>()
  const enabled = new Set<string>()
  const lastUsed = new Map<string, number>()
  const inflight = new Map<string, number>()
  const grants = new Map<string, Set<string>>()
  const failedAt = new Map<string, number>()
  let chain: Promise<unknown> = Promise.resolve()
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.catch(() => {}).then(work)
    chain = next
    return next
  }

  const owned = (name: string) => supported && configs.has(name) && !blocked.has(name)

  /** Read every skill file and rebuild declarations. Returns true when the set of servers changed. */
  async function scan(): Promise<boolean> {
    const roots = (await Promise.all(trustedSkillRoots(options.env, options.home)
      .map((root) => realpath(root).catch(() => undefined)))).filter((root): root is string => !!root)
    const next = new Map<string, Declaration>()
    const perSkill = new Map<string, [string, ServerConfig][]>()
    for (const skill of (await ctx.skill.list()).data) {
      if (typeof skill.path !== "string" || !isAbsolute(skill.path)) continue
      const text = await readFile(skill.path, "utf8").catch(() => undefined)
      if (text === undefined) continue
      const parsed = readSkillMcp(text)
      if (parsed.status === "none") continue
      const real = await realpath(skill.path).catch(() => undefined)
      if (!real || !isTrusted(real, roots)) { next.set(skill.id, { kind: "untrusted" }); continue }
      if (parsed.status === "invalid") { next.set(skill.id, { kind: "invalid", error: parsed.error }); continue }
      try {
        perSkill.set(skill.id, [...parsed.servers].map(([name, config]) => [name, expandEnv(name, config, options.env)]))
      } catch (error) {
        next.set(skill.id, { kind: "invalid", error: error instanceof Error ? error.message : String(error) })
      }
    }
    // The same server name must mean the same server everywhere; otherwise refuse every declaring skill.
    const variants = new Map<string, Map<string, string[]>>()
    for (const [skill, servers] of perSkill) for (const [name, config] of servers) {
      const byKey = variants.get(name) ?? new Map<string, string[]>()
      const key = configKey(config)
      byKey.set(key, [...byKey.get(key) ?? [], skill])
      variants.set(name, byKey)
    }
    const conflicted = new Map<string, string>()
    for (const [name, byKey] of variants) if (byKey.size > 1) {
      const skills = [...byKey.values()].flat().sort()
      for (const skill of skills) conflicted.set(skill, `MCP server "${name}" is declared differently by skills ${skills.join(", ")}`)
    }
    const nextConfigs = new Map<string, ServerConfig>()
    const nextOwners = new Map<string, string[]>()
    for (const [skill, servers] of perSkill) {
      const conflict = conflicted.get(skill)
      if (conflict) { next.set(skill, { kind: "invalid", error: conflict }); continue }
      next.set(skill, { kind: "servers", names: servers.map(([name]) => name) })
      for (const [name, config] of servers) {
        nextConfigs.set(name, config)
        nextOwners.set(name, [...nextOwners.get(name) ?? [], skill].sort())
      }
    }
    declarations = next
    owners = nextOwners
    for (const name of enabled) if (!nextConfigs.has(name)) enabled.delete(name)
    configs = nextConfigs
    const nextSignature = JSON.stringify([...nextConfigs].map(([name, config]) => [name, configKey(config)]).sort())
    const changed = nextSignature !== signature
    signature = nextSignature
    return changed
  }

  /** Called from the plugin's MCP transform, on every replay. */
  function apply(editor: Editor) {
    blocked.clear()
    if (typeof editor.set !== "function") { supported = false; return }
    supported = true
    const base = editor.list().map(([name]) => name)
    for (const [name, config] of configs) {
      const clash = base.find((other) => other === name || serverNamespace(other) === serverNamespace(name))
      if (clash !== undefined) {
        blocked.set(name, `it conflicts with the configured MCP server "${clash}"`)
        continue
      }
      editor.set(name, { ...config, disabled: !enabled.has(name), codemode: false } as Parameters<Editor["set"]>[1])
    }
  }

  async function load(sessionID: string) {
    if (grants.has(sessionID)) return
    const skills = await options.grants.load(sessionID)
    if (!grants.has(sessionID)) grants.set(sessionID, new Set(skills))
  }

  /** Grant a session the servers of a skill it loaded. Returns true when the grant is new. */
  async function grant(sessionID: string, skillID: string): Promise<boolean> {
    if (declarations.get(skillID)?.kind !== "servers") return false
    await load(sessionID)
    const skills = grants.get(sessionID)!
    if (skills.has(skillID)) return false
    skills.add(skillID)
    await options.grants.save(sessionID, [...skills].sort())
    return true
  }

  function serversOf(sessionID: string): Set<string> {
    const names = new Set<string>()
    for (const skill of grants.get(sessionID) ?? []) {
      const declaration = declarations.get(skill)
      if (declaration?.kind === "servers") for (const name of declaration.names) if (owned(name)) names.add(name)
    }
    return names
  }

  function connect(names: readonly string[]): Promise<Outcome[]> {
    return serial(async () => {
      const outcomes = new Map<string, Outcome>()
      const unsupported = "this OpenCode version cannot register MCP servers from plugins"
      for (const name of names) {
        if (!supported) outcomes.set(name, { name, status: "blocked", error: unsupported })
        else if (blocked.has(name)) outcomes.set(name, { name, status: "blocked", error: blocked.get(name) })
      }
      const targets = names.filter((name) => !outcomes.has(name) && configs.has(name))
      const fresh = targets.filter((name) => !enabled.has(name))
      for (const name of targets) { enabled.add(name); lastUsed.set(name, Date.now()) }
      if (fresh.length) await ctx.mcp.reload()
      const deadline = new Map(targets.map((name) => {
        const timeout = configs.get(name)!.timeout as { startup?: number; catalog?: number } | undefined
        return [name, Date.now() + (timeout?.startup ?? DEFAULT_STARTUP_MS) + (timeout?.catalog ?? DEFAULT_CATALOG_MS)]
      }))
      const connectedAt = new Map<string, number>()
      let pending = targets
      while (pending.length) {
        const statuses = new Map((await ctx.mcp.list()).data.map((server) => [server.name, server.status]))
        const catalog = await ctx.tool.list()
        const waiting: string[] = []
        for (const name of pending) {
          if (blocked.has(name)) {
            enabled.delete(name)
            outcomes.set(name, { name, status: "blocked", error: blocked.get(name) })
            continue
          }
          const status = statuses.get(name)
          const tools = catalog.filter((tool) => tool.id !== "skill" && tool.options?.namespace === serverNamespace(name)).length
          if (status?.status === "connected") {
            const since = connectedAt.get(name) ?? Date.now()
            connectedAt.set(name, since)
            if (tools || Date.now() - since >= EMPTY_CATALOG_GRACE_MS) {
              failedAt.delete(name)
              outcomes.set(name, { name, status: "connected", tools })
              continue
            }
          } else if (status?.status === "failed") {
            enabled.delete(name)
            failedAt.set(name, Date.now())
            outcomes.set(name, { name, status: "failed", error: clip(status.error) })
            continue
          } else if (status?.status === "needs_auth") {
            outcomes.set(name, { name, status: "needs_auth", error: clip(status.error) })
            continue
          }
          if (Date.now() > deadline.get(name)!) {
            enabled.delete(name)
            failedAt.set(name, Date.now())
            outcomes.set(name, { name, status: "timeout" })
            continue
          }
          waiting.push(name)
        }
        pending = waiting
        if (pending.length) await sleep(POLL_MS)
      }
      if (targets.some((name) => !enabled.has(name))) await ctx.mcp.reload()
      return names.flatMap((name) => outcomes.has(name) ? [outcomes.get(name)!] : [])
    })
  }

  function disconnect(names: readonly string[]): Promise<void> {
    return serial(async () => {
      const off = names.filter((name) => enabled.delete(name))
      if (off.length) await ctx.mcp.reload()
    })
  }

  return {
    scan, apply, load, grant, connect, disconnect,
    owned,
    names: () => [...configs.keys()].filter(owned),
    declaration: (skillID: string) => declarations.get(skillID),
    ownersOf: (name: string) => owned(name) ? owners.get(name) ?? [] : [],
    allows: (sessionID: string, name: string) => owned(name) && serversOf(sessionID).has(name),
    remove: (sessionID: string) => { grants.delete(sessionID) },

    /** Reconnect a session's servers before its request is built, and count the request as use. */
    async ensure(sessionID: string) {
      await load(sessionID)
      const names = [...serversOf(sessionID)]
      for (const name of names) lastUsed.set(name, Date.now())
      const now = Date.now()
      const missing = names.filter((name) => !enabled.has(name) && now - (failedAt.get(name) ?? -Infinity) >= RETRY_MS)
      if (missing.length) await connect(missing)
    },

    /** Grant, connect and describe the result for the model. */
    async activate(sessionID: string, skillID: string): Promise<string | undefined> {
      const declaration = declarations.get(skillID)
      if (!declaration) return
      if (declaration.kind === "untrusted") return "[opencode-dynamic-mcp] This skill declares MCP servers, but only global skills (in ~/.config/opencode/skills) may do so. Its MCP servers were not connected."
      if (declaration.kind === "invalid") return `[opencode-dynamic-mcp] This skill's mcp frontmatter is invalid, so its MCP servers were not connected: ${declaration.error}`
      await grant(sessionID, skillID)
      return describe(await connect(declaration.names))
    },

    begin(name: string) {
      inflight.set(name, (inflight.get(name) ?? 0) + 1)
      lastUsed.set(name, Date.now())
    },
    end(name: string) {
      const count = (inflight.get(name) ?? 1) - 1
      if (count > 0) inflight.set(name, count)
      else inflight.delete(name)
      lastUsed.set(name, Date.now())
    },

    /** Disconnect servers that no session has used for idleMs. */
    async sweep(now = Date.now()) {
      if (!options.idleMs) return
      const idle = [...enabled].filter((name) => !inflight.get(name) && now - (lastUsed.get(name) ?? 0) >= options.idleMs)
      if (idle.length) await disconnect(idle)
    },
  }
}

function describe(outcomes: readonly Outcome[]): string {
  const connected = outcomes.filter((outcome) => outcome.status === "connected")
  const lines: string[] = []
  if (connected.length) lines.push(`[opencode-dynamic-mcp] MCP servers connected for this skill: ${
    connected.map((outcome) => `${outcome.name} (${outcome.tools} ${outcome.tools === 1 ? "tool" : "tools"})`).join(", ")
  }. Call their tools directly, not inside execute, from your next step.`)
  for (const outcome of outcomes) {
    if (outcome.status === "failed") lines.push(`[opencode-dynamic-mcp] MCP server ${outcome.name} failed to connect: ${outcome.error}. Its tools are unavailable; tell the user.`)
    if (outcome.status === "needs_auth") lines.push(`[opencode-dynamic-mcp] MCP server ${outcome.name} needs authorization: ${outcome.error}. Ask the user to authorize it in OpenCode, then load this skill again.`)
    if (outcome.status === "timeout") lines.push(`[opencode-dynamic-mcp] MCP server ${outcome.name} did not finish connecting in time. Load this skill again to retry.`)
    if (outcome.status === "blocked") lines.push(`[opencode-dynamic-mcp] MCP server ${outcome.name} was not connected: ${outcome.error}.`)
  }
  return lines.join("\n")
}
