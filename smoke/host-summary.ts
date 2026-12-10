import { existsSync, readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export function summarizeHosts(hosts: readonly string[], outcome: (version: string) => string) {
  const stable = hosts.filter((version) => /^2\.\d+\.\d+$/.test(version))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
  const results = new Map(hosts.map((version) => [version, outcome(version)]))
  const oldest = stable.find((version) => results.get(version) === "success")
  const lastNonpass = stable.findLastIndex((version) => results.get(version) !== "success")
  const continuous = stable[lastNonpass + 1]
  return [
    "## OpenCode compatibility",
    "",
    `- Oldest stable release that passed: **${oldest ?? "none"}**`,
    `- Lowest stable release with no failures or missing results through the newest tested stable: **${continuous ?? "none"}**`,
    "",
    "| Host SDK | Smoke test |",
    "| --- | --- |",
    ...hosts.map((version) => {
      const result = results.get(version)
      return `| ${version} | ${result === "success" ? "Pass" : result === "failure" ? "Fail" : "Not verified"} |`
    }),
    "",
    "A pass means the packed plugin kept closed MCP tools hidden, activated a server through its skill, and completed one MCP call in an isolated host.",
  ].join("\n")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const matrix: { host: string[] } = JSON.parse(process.env.HOST_MATRIX ?? "{}")
  console.log(summarizeHosts(matrix.host, (version) => {
    const path = `results/${version}.txt`
    return existsSync(path) ? readFileSync(path, "utf8").trim() : "missing"
  }))
}
