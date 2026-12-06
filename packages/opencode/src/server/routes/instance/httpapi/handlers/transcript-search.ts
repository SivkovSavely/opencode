import { TranscriptSearch } from "@opencode-ai/core/session/transcript-search"
import { TranscriptSearchService } from "@opencode-ai/core/session/transcript-search-service"
import { JobError } from "@opencode-ai/core/session/transcript-search-executor"
import { Effect } from "effect"
import { HttpServerRequest } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { IncomingMessage } from "node:http"
import { RootHttpApi } from "../api"
import { InvalidRequestError, ServiceUnavailableError, TimeoutError } from "../errors"

function unavailable(error: JobError) {
  const message =
    error.reason === "unsupported"
      ? "Transcript search requires a file-backed database."
      : error.reason === "busy"
        ? "Transcript search is busy. Retry shortly."
        : "Transcript search could not run. Retry shortly."
  return new ServiceUnavailableError({ message, service: "transcript-search" })
}

function jobError(error: JobError, operation: string) {
  return error.reason === "timeout"
    ? new TimeoutError({ message: "Transcript search exceeded its time budget.", operation })
    : unavailable(error)
}

// Effect's Node adapter listens to ServerResponse.close. Bun 1.3's HTTP socket
// can drop its native handle without emitting close after a POST body is read.
// Its public localPort getter only reports a port while that handle exists.
function whileConnected<A, E>(request: HttpServerRequest.HttpServerRequest, work: Effect.Effect<A, E>) {
  if (!(request.source instanceof IncomingMessage)) return work
  const { socket } = request.source
  if (!process.versions.bun?.startsWith("1.3.")) return work
  return Effect.raceFirst(
    Effect.callback<never>((resume) => {
      if (socket.destroyed || socket.localPort === undefined) return resume(Effect.interrupt)
      const cleanup = () => {
        clearInterval(check)
        socket.off("close", close)
      }
      const close = () => {
        cleanup()
        resume(Effect.interrupt)
      }
      const check = setInterval(() => {
        if (socket.localPort === undefined) close()
      }, 100)
      socket.once("close", close)
      return Effect.sync(cleanup)
    }),
    work,
  )
}

export const transcriptSearchHandlers = HttpApiBuilder.group(RootHttpApi, "transcriptSearch", (handlers) =>
  Effect.gen(function* () {
    const search = yield* TranscriptSearchService.Service
    return handlers
      .handle("search", ({ payload, request }) =>
        whileConnected(
          request,
          search
            .search(payload)
            .pipe(
              Effect.mapError((error) =>
                error instanceof TranscriptSearch.InvalidQuery
                  ? new InvalidRequestError({ message: error.message })
                  : jobError(error, "search"),
              ),
            ),
        ),
      )
      .handle("status", () => search.status().pipe(Effect.orDie))
      .handle("backfill", () =>
        search
          .advance()
          .pipe(
            Effect.mapError((error) =>
              error instanceof JobError
                ? unavailable(error)
                : new ServiceUnavailableError({ message: "Transcript index is unavailable." }),
            ),
          ),
      )
      .handle("facets", ({ request }) =>
        whileConnected(
          request,
          search
            .facets()
            .pipe(
              Effect.mapError((error) =>
                error instanceof JobError
                  ? jobError(error, "facets")
                  : new ServiceUnavailableError({ message: "Transcript facets are unavailable." }),
              ),
            ),
        ),
      )
  }),
)
