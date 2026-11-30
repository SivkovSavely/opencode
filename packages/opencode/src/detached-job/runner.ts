import { closeSync, constants, fsyncSync, openSync, readFileSync, writeSync } from "node:fs"
import { spawn } from "node:child_process"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { DetachedJob } from "./ledger"

export async function run(mode: string, directory: string) {
  const intent = DetachedJob.load(directory)
  DetachedJob.verifyInputs(intent)
  if (mode === "supervisor") {
    if (!DetachedJob.acquire(directory, "acquired")) return
    const child = Bun.spawn(
      [
        "/usr/bin/systemd-run",
        "--user",
        "--scope",
        `--unit=${intent.unit}`,
        "--slice=baila-build.slice",
        "--",
        intent.bun,
        intent.runner,
        "payload",
        directory,
      ],
      { env: DetachedJob.managerEnv(), stdout: "ignore", stderr: "ignore" },
    )
    await child.exited
    // This is not closure proof. The second of this record and an exact stop ack finalizes cancellation.
    DetachedJob.publish(directory, "wrapper-exit.json", { version: 1, token: intent.token })
    DetachedJob.finishCancellation(directory)
    return
  }
  if (mode !== "payload") throw new Error("Invalid internal runner mode")
  // This check and the durable execution marker precede the actual command, with no fallback.
  const current = await DetachedJob.manager(intent.unit)
  const group = readFileSync("/proc/self/cgroup", "utf8").trim()
  if (
    !/^[a-f0-9]{32}$/.test(current.InvocationID ?? "") ||
    current.ActiveState !== "active" ||
    !current.ControlGroup?.includes("/baila-build.slice/") ||
    !current.ControlGroup.endsWith(`/${intent.unit}`) ||
    group !== `0::${current.ControlGroup}`
  )
    throw new Error("Required exact scope isolation unavailable")
  const bound = {
    unit: intent.unit,
    invocation: current.InvocationID,
    controlGroup: current.ControlGroup,
    boot: DetachedJob.boot(),
  }
  if (!DetachedJob.acquire(directory, "execution")) return
  if (!DetachedJob.publish(directory, "binding.json", bound)) throw new Error("Scope binding already present")
  const streams = ["stdout", "stderr"].map((name) => ({
    fd: openSync(
      path.join(directory, name),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    ),
    retained: 0,
  }))
  const child = spawn(intent.launch.executable, [...intent.launch.args], {
    cwd: intent.launch.directory,
    env: intent.launch.env,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let outputFailed = false
  try {
    const result = await new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
      child.once("error", reject)
      child.once("exit", (code, signal) => resolve({ code, signal }))
      ;[child.stdout, child.stderr].forEach((pipe, index) =>
        pipe.on("data", (data: Buffer) => {
          const stream = streams[index]
          const chunk = data.subarray(0, Math.max(0, intent.launch.outputLimit - stream.retained))
          try {
            if (chunk.length) stream.retained += writeSync(stream.fd, chunk)
          } catch {
            outputFailed = true
            child.kill("SIGKILL")
            reject(new Error("Output persistence failed; result unknown"))
          }
        }),
      )
    })
    // Descendants may inherit the pipes. Drain only a bounded tail after the direct command exits.
    await setTimeout(50)
    child.stdout.destroy()
    child.stderr.destroy()
    if (outputFailed) throw new Error("Output persistence failed; result unknown")
    streams.forEach((stream) => fsyncSync(stream.fd))
    DetachedJob.syncDirectory(directory)
    DetachedJob.publish(directory, "terminal.json", {
      version: 1,
      kind: "completed",
      binding: bound,
      ...result,
      at: Date.now(),
    })
  } finally {
    child.stdout.destroy()
    child.stderr.destroy()
    streams.forEach((stream) => closeSync(stream.fd))
  }
}

if (import.meta.main) await run(process.argv[2], process.argv[3])
