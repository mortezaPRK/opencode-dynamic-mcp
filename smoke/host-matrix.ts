// Read npm's `view ... versions dist-tags --json` output from stdin.
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export const supportedFloor = "2.2.6"

export function isHistoricalProbe(version: string) {
  return /^2\.\d+\.\d+$/.test(version) && version.localeCompare(supportedFloor, "en", { numeric: true }) < 0
}

export function hostMatrix({ versions, "dist-tags": tags }: { versions: string[]; "dist-tags"?: Record<string, string> }) {
  const minimum = "2.0.0"
  const rune = "0.0.0-dev-1415"
  const stable = versions.filter((version) => {
    const match = /^2\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version)
    return match !== null
  })
  if (!stable.includes(minimum) || !versions.includes(rune)) {
    throw new Error("npm release data is missing a pinned compatibility target")
  }
  const dev = tags?.dev
  if (typeof dev !== "string" || !/^0\.0\.0-dev-\d+$/.test(dev) || !versions.includes(dev)) {
    throw new Error("npm's dev tag is missing or has an unfamiliar version; check the OpenCode release channels")
  }
  return { host: [...new Set([minimum, ...stable, rune, dev])] }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const matrix = hostMatrix(JSON.parse(readFileSync(0, "utf8")))
  console.log(JSON.stringify(process.argv[2] === "--historical" ? matrix.host.filter(isHistoricalProbe) : matrix))
}
