import { HangDiagnostics } from "../../src/hang-diagnostics"

const log = process.env.F022_LOG
if (!log) throw new Error("Missing private fixture log path")
const sink = HangDiagnostics.start({ log, version: "2.2.5-fixture" })
HangDiagnostics.diagnostics.publish("fixture")
HangDiagnostics.diagnostics.encode("fixture", "http.sse", "PRIVATE_PAYLOAD_SECRET")
if (process.env.F022_PROBE === "sample") {
  // Deliberately starve the real event loop, rather than waiting for a sample with a sleep.
  const until = performance.now() + 1250
  while (performance.now() < until) {}
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  sink?.close()
}
if (process.env.F022_PROBE === "failure") {
  const second = HangDiagnostics.start({ log, version: "2.2.5-fixture" })
  if (second?.file) throw new Error("Failed sink falsely reported a file on second acquisition")
  second?.close()
  console.error("F022 ordinary logging after sink failure")
}
console.log(JSON.stringify({ enabled: HangDiagnostics.diagnostics.enabled, file: sink?.file }))
