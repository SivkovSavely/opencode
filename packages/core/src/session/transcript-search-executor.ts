import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import type { TranscriptSearch } from "./transcript-search"

export const childArgument = "--internal-transcript-search"
export type Operation =
  | { kind: "search"; input: typeof TranscriptSearch.Request.Type }
  | { kind: "facets" }
  | { kind: "index"; rows: number }

export class JobError extends Error {
  constructor(readonly reason: "cancelled" | "timeout" | "busy" | "failed" | "unsupported") {
    super(reason)
  }
}

const queueLimit = 12
const queueMs = 1_500
const readMs = 4_500
const indexMs = 1_500 // includes startup; the child has an independent 400 ms work deadline
const outputLimit = 8 * 1024 * 1024

type Job = {
  id: number
  operation: Operation
  queued: number
  start: () => void
  cancel: (reason: JobError["reason"]) => void
  done: Promise<void>
}

export function executor(
  filename: string,
  report: (fields: {
    id: number
    kind: Operation["kind"]
    queueMs: number
    executionMs: number
    outcome: string
  }) => void,
) {
  // Two read slots, only one of which may do background metadata work. The
  // writer has a separate slot. FIFO within each priority; ageing prevents
  // metadata starvation under continuous interactive searches.
  const queue: Job[] = []
  const running = new Set<Job>()
  let closed = false
  let id = 0

  function pump() {
    if (closed) return
    while (true) {
      const active = [...running]
      const writer = active.some((job) => job.operation.kind === "index")
      const facets = active.some((job) => job.operation.kind === "facets")
      const readers = active.length - Number(writer)
      const runnable = (job: Job) =>
        job.operation.kind === "index" ? !writer : readers < 2 && (job.operation.kind !== "facets" || !facets)
      const aged = performance.now() - queueMs / 2
      const next =
        queue.find((job) => runnable(job) && (job.operation.kind !== "facets" || job.queued < aged)) ??
        queue.find(runnable)
      if (!next) return
      queue.splice(queue.indexOf(next), 1)
      running.add(next)
      next.start()
    }
  }

  function run(operation: Operation, signal: AbortSignal): Promise<unknown> {
    if (closed || signal.aborted) return Promise.reject(new JobError("cancelled"))
    if (queue.length >= queueLimit) return Promise.reject(new JobError("busy"))
    const result = Promise.withResolvers<unknown>()
    const done = Promise.withResolvers<void>()
    const queued = performance.now()
    let started: number | undefined
    let child: ReturnType<typeof spawn> | undefined
    let reason: JobError["reason"] | undefined
    let settled = false
    const chunks: Buffer[] = []
    let size = 0
    let timer: ReturnType<typeof setTimeout>

    const finish = (outcome: JobError["reason"] | "complete", data?: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener("abort", abort)
      const index = queue.indexOf(job)
      if (index >= 0) queue.splice(index, 1)
      running.delete(job)
      if (outcome === "complete") result.resolve(data)
      else result.reject(new JobError(outcome))
      done.resolve()
      report({
        id: job.id,
        kind: operation.kind,
        queueMs: (started ?? performance.now()) - queued,
        executionMs: started === undefined ? 0 : performance.now() - started,
        outcome,
      })
      pump()
    }
    const cancel = (next: JobError["reason"]) => {
      if (settled || reason) return
      reason = next
      if (!child) return finish(next)
      // Do not release capacity on abort (or on Node's `error` event). The
      // slot stays occupied until the OS has reaped the process and its pipes.
      child.kill("SIGKILL")
    }
    const abort = () => cancel("cancelled")
    const job: Job = {
      id: ++id,
      operation,
      queued,
      cancel,
      done: done.promise,
      start() {
        started = performance.now()
        clearTimeout(timer)
        timer = setTimeout(() => cancel("timeout"), operation.kind === "index" ? indexMs : readMs)
        try {
          const nodeBundle = typeof OPENCODE_TRANSCRIPT_NODE_BUNDLE !== "undefined" && OPENCODE_TRANSCRIPT_NODE_BUNDLE
          const entry = new URL(
            nodeBundle ? "./transcript-search-child.js" : "./transcript-search-child.ts",
            import.meta.url,
          )
          const compiled = typeof OPENCODE_TRANSCRIPT_EXECUTABLE !== "undefined" && OPENCODE_TRANSCRIPT_EXECUTABLE
          const processHandle = spawn(process.execPath, compiled ? [childArgument] : [fileURLToPath(entry)], {
            stdio: ["pipe", "pipe", "ignore"],
            windowsHide: true,
          })
          child = processHandle
          processHandle.once("error", () => cancel("failed"))
          processHandle.stdin.on("error", () => cancel("failed"))
          processHandle.stdout.on("error", () => cancel("failed"))
          processHandle.stdout.on("data", (chunk: Buffer) => {
            if (reason) return
            size += chunk.length
            if (size > outputLimit) return cancel("failed")
            chunks.push(chunk)
          })
          processHandle.once("close", (code, signal) => {
            if (reason || code !== 0)
              return finish(reason ?? (operation.kind === "index" && signal === "SIGKILL" ? "timeout" : "failed"))
            try {
              finish("complete", JSON.parse(Buffer.concat(chunks).toString("utf8")))
            } catch {
              finish("failed")
            }
          })
          processHandle.stdin.end(JSON.stringify({ filename, operation }))
        } catch {
          cancel("failed")
        }
      },
    }
    queue.push(job)
    timer = setTimeout(() => cancel("timeout"), queueMs)
    signal.addEventListener("abort", abort, { once: true })
    pump()
    return result.promise
  }
  return {
    run,
    async close() {
      closed = true
      const jobs = [...running, ...queue]
      for (const job of jobs) job.cancel("cancelled")
      await Promise.all(jobs.map((job) => job.done))
    },
  }
}

declare const OPENCODE_TRANSCRIPT_EXECUTABLE: boolean
declare const OPENCODE_TRANSCRIPT_NODE_BUNDLE: boolean
