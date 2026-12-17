import assert from "node:assert/strict"
import { test } from "node:test"
import { hostMatrix, isHistoricalProbe } from "../smoke/host-matrix.ts"
import { summarizeHosts } from "../smoke/host-summary.ts"

const minimum = "2.0.0"
const rune = "0.0.0-dev-1415"
const dev = "0.0.0-dev-1419"

test("CI keeps its compatibility anchors and picks up new stable V2 releases and dev builds", () => {
  const versions = ["1.9.0", rune, minimum, "2.4.6", "2.10.0", dev, "2.2.7", "3.0.0", "2.5.0-beta.1", "0.0.0-beta-19507"]
  assert.deepEqual(hostMatrix({ versions, "dist-tags": { latest: "3.0.0", dev } }), {
    host: [minimum, "2.4.6", "2.10.0", "2.2.7", rune, dev],
  })
  assert.deepEqual(hostMatrix({ versions, "dist-tags": { dev: rune } }), {
    host: [minimum, "2.4.6", "2.10.0", "2.2.7", rune],
  })
})

test("CI fails discovery instead of silently dropping a required target", () => {
  assert.throws(() => hostMatrix({ versions: [rune, dev], "dist-tags": { dev } }), /pinned compatibility target/)
  assert.throws(() => hostMatrix({ versions: [minimum, rune], "dist-tags": { dev } }), /dev tag/)
})

test("historical probes do not include the supported floor, newer releases, or dev", () => {
  for (const version of ["2.0.32", "2.1.4", "2.2.5"]) assert.equal(isHistoricalProbe(version), true)
  for (const version of ["2.3.0", "2.10.0", dev]) assert.equal(isHistoricalProbe(version), false)
  for (const version of ["2.2.6", "2.2.10"]) assert.equal(isHistoricalProbe(version), true)
})

test("summary distinguishes earliest pass from the contiguous floor", () => {
  const outcomes = new Map([[minimum, "success"], ["2.10.0", "success"], ["2.2.7", "failure"], [dev, "success"]])
  const summary = summarizeHosts(["2.10.0", minimum, "2.2.7", "2.4.0", dev], (host) => outcomes.get(host) ?? "missing")
  assert.match(summary, /Oldest stable release that passed: \*\*2\.0\.0\*\*/)
  assert.match(summary, /through the newest tested stable: \*\*2\.10\.0\*\*/)
  assert.match(summary, /\| 2\.4\.0 \| Not verified \|/)
  assert.match(summarizeHosts([minimum, dev], (host) => host === dev ? "success" : "failure"), /Oldest stable release that passed: \*\*none\*\*/)
})
