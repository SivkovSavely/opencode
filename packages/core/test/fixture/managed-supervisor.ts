import { dlopen } from "bun:ffi"
import { readFileSync, writeSync } from "node:fs"
import { ManagedLinux } from "../../src/managed-linux.js"
import { ManagedPidfd } from "../../src/managed-linux/pidfd.js"
import { ManagedWait } from "../../src/managed-linux/wait.js"

if (process.argv[3] === "setup") {
  const native = await ManagedPidfd.load()
  const signals = dlopen("libc.so.6", {
    pidfd_open: { args: ["i32", "u32"], returns: "i32" },
    pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
  })
  const self = signals.symbols.pidfd_open(process.pid, 0)
  if (self < 0) throw new Error("Cannot pin owned supervisor")
  await ManagedWait.create(process.argv[2]!, native, () => {
    const children = readFileSync(`/proc/self/task/${process.pid}/children`, "utf8").trim()
    if (!children) return
    // This real check runs before compile-gate publication. Stop the supervisor
    // synchronously so the parent can kill it while that check has not returned.
    writeSync(1, "closed-gate-ready\n")
    if (signals.symbols.pidfd_send_signal(self, 19, null, 0) !== 0) throw new Error("Cannot stop owned supervisor")
    throw new Error("Stopped supervisor unexpectedly resumed")
  })
} else {
  const handle = await ManagedLinux.prepare({
    workspace: process.argv[2]!,
    argv: ["/usr/bin/touch", "/work/escaped"],
    timeoutMs: 30_000,
  })
  if (!(await handle.startPaused())) throw new Error(JSON.stringify(await handle.completion))
  console.log("closed-gate-ready")
  await handle.completion
}
