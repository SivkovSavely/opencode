import { describe, expect, test } from "bun:test"
import { OpenCode } from "@opencode/client/promise"
import { createData } from "@opencode/client/solid"
import { createRoot } from "solid-js"
import { createWorktree } from "./create"

describe("worktree creation", () => {
  test.each(["linked", "owner changed", "source returned"])("F015 New from a linked folder: %s", async (scenario) => {
    const source = { id: "proj_linked", directory: "/linked", canonical: "/primary" }
    const requests: Request[] = []

    const api = OpenCode.make({
      baseUrl: "http://fixture.invalid",
      fetch: Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init)
          requests.push(request)

          if (request.method === "POST")
            return Response.json({ directory: scenario === "source returned" ? "/linked" : "/actual" })

          const directory = new URL(request.url).searchParams.get("location[directory]")
          const canonical = scenario === "owner changed" ? "/clone" : source.canonical

          return Response.json({ directory, project: { ...source, directory, canonical } })
        },
        { preconnect() {} },
      ),
    })

    await createRoot(async (dispose) => {
      const data = createData({
        api: () => api,
        directory: "/linked/sub",
        event: { on: () => () => {}, listen: () => () => {} },
      })

      try {
        const name = scenario === "linked" ? "api-debugging" : undefined
        const result = createWorktree({ api, data, directory: "/linked/sub", project: source, name })

        if (scenario === "linked") expect(await result).toBe("/actual")
        else await expect(result).rejects.toBeDefined()
        expect(requests.some((item) => item.method === "DELETE")).toBe(false)
        expect(await requests.find((item) => item.method === "POST")?.json()).toEqual({
          projectID: source.id,
          from: "/linked",
          ...(name && { name }),
        })
      } finally {
        dispose()
      }
    })
  })
  test("F015 waits for destination bootstrap after the checkout response", async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const project = { id: "proj_ready", directory: "/primary", canonical: "/primary" }

    const api = OpenCode.make({
      baseUrl: "http://fixture.invalid",
      fetch: Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init)

          if (request.method === "POST") return Response.json({ directory: "/ready" })
          entered.resolve()
          await release.promise

          return Response.json({ directory: "/ready", project: { ...project, directory: "/ready" } })
        },
        { preconnect() {} },
      ),
    })

    await createRoot(async (dispose) => {
      const data = createData({
        api: () => api,
        directory: "/primary",
        event: { on: () => () => {}, listen: () => () => {} },
      })

      let completed = false

      try {
        const result = createWorktree({ api, data, directory: "/primary", project }).then((directory) => {
          completed = true

          return directory
        })

        await entered.promise
        expect(completed).toBe(false)
        expect(data.location.info({ directory: "/ready" })).toBeUndefined()
        release.resolve()
        expect(await result).toBe("/ready")
        expect(data.location.info({ directory: "/ready" })?.project.id).toBe(project.id)
      } finally {
        release.resolve()
        dispose()
      }
    })
  })

  test.each(["cancel", "bootstrap", "cleanup"])(
    "F015 acknowledged creation handles %s without deleting an existing selection",
    async (failure) => {
      const controller = new AbortController()
      const requests: Request[] = []
      const project = { id: "proj_owned", directory: "/primary", canonical: "/primary" }

      const api = OpenCode.make({
        baseUrl: "http://fixture.invalid",
        fetch: Object.assign(
          async (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init)
            requests.push(request)

            if (request.method === "POST") {
              if (failure === "cancel") controller.abort()

              return Response.json({ directory: "/owned-created" })
            }

            if (request.method === "DELETE")
              return failure === "cleanup"
                ? Response.json({ message: "dirty checkout" }, { status: 500 })
                : new Response(null, { status: 204 })

            return failure === "cancel"
              ? Response.json({ directory: "/owned-created", project: { ...project, directory: "/owned-created" } })
              : Response.json({ message: "bootstrap failed" }, { status: 500 })
          },
          { preconnect() {} },
        ),
      })

      await createRoot(async (dispose) => {
        const data = createData({
          api: () => api,
          directory: "/primary",
          event: { on: () => () => {}, listen: () => () => {} },
        })

        try {
          const result = createWorktree({ api, data, directory: "/primary", project, signal: controller.signal })

          if (failure === "cancel") expect(await result).toBeUndefined()

          if (failure === "bootstrap") await expect(result).rejects.toBeDefined()

          if (failure === "cleanup")
            await expect(result).rejects.toMatchObject({
              directory: "/owned-created",
              message: expect.stringContaining("/owned-created"),
              cause: {
                initialization: { reason: "UnexpectedStatus", cause: { status: 500 } },
                cleanup: { reason: "UnexpectedStatus", cause: { status: 500 } },
              },
            })
          expect(requests.map((request) => request.method)).toEqual(["POST", "GET", "DELETE"])
          expect(await requests[2].json()).toEqual({ projectID: project.id, directory: "/owned-created", force: false })
        } finally {
          dispose()
        }
      })
    },
  )

  test.each(
    [
      { name: "clone", directory: "/copies/repo", root: "/copies/repo", canonical: "/copies/repo" },
      {
        name: "clone subdirectory",
        directory: "/copies/repo/packages/app",
        root: "/copies/repo",
        canonical: "/copies/repo",
      },
      {
        name: "linked worktree subdirectory",
        directory: "/linked/task/packages/app",
        root: "/linked/task",
        canonical: "/copies/repo",
      },
      {
        name: "Windows clone",
        directory: "C:\\copies\\repo\\packages\\app",
        root: "C:\\copies\\repo",
        canonical: "C:\\copies\\repo",
      },
    ].flatMap((input) => [true, false].map((cached) => ({ ...input, cached }))),
  )("uses the server destination and clone-local main for $name (cached: $cached)", async (input) => {
    const project = { id: "proj_clone", directory: input.root, canonical: input.canonical }
    const requests: Request[] = []

    const api = OpenCode.make({
      baseUrl: "http://localhost:3000",
      fetch: Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init)
          requests.push(request)

          if (request.method === "POST") return Response.json({ directory: "/created" })

          const directory = new URL(request.url).searchParams.get("location[directory]")

          return Response.json({ directory, project: directory === "/created" ? { ...project, directory } : project })
        },
        { preconnect() {} },
      ),
    })

    await createRoot(async (dispose) => {
      const data = createData({
        api: () => api,
        directory: input.directory,
        event: { on: () => () => {}, listen: () => () => {} },
      })

      try {
        expect(
          await createWorktree({
            api,
            data,
            directory: input.directory,
            project: input.cached ? project : undefined,
            branch: "clone-only",
          }),
        ).toBe("/created")
        expect(await requests.find((request) => request.method === "POST")?.json()).toEqual({
          projectID: project.id,
          from: input.canonical,
          branch: "clone-only",
        })
        expect(requests.find((request) => request.method === "POST")?.url).toBe("http://localhost:3000/api/worktree")
        expect(
          requests.flatMap((request) =>
            request.method === "GET" ? [new URL(request.url).searchParams.get("location[directory]")] : [],
          ),
        ).toEqual(input.cached ? ["/created"] : [input.directory, "/created"])
        expect(data.location.info({ directory: "/created" })).toEqual({
          directory: "/created",
          project: { ...project, directory: "/created" },
        })
        const count = requests.length
        await data.location.syncInfo({ directory: "/created" })
        expect(requests).toHaveLength(count)
      } finally {
        dispose()
      }
    })
  })

  test("does not fall back to a shared project when location lookup fails", async () => {
    const requests: Request[] = []

    const api = OpenCode.make({
      baseUrl: "http://localhost:3000",
      fetch: Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          requests.push(new Request(input, init))

          return Response.json({ message: "unavailable" }, { status: 503 })
        },
        { preconnect() {} },
      ),
    })

    await createRoot(async (dispose) => {
      const data = createData({
        api: () => api,
        directory: "/copies/repo",
        event: { on: () => () => {}, listen: () => () => {} },
      })

      try {
        await expect(createWorktree({ api, data, directory: "/copies/repo" })).rejects.toMatchObject({
          reason: "UnexpectedStatus",
          cause: { status: 503 },
        })
        expect(requests.map((request) => request.method)).toEqual(["GET"])
      } finally {
        dispose()
      }
    })
  })

  test("Stop during project lookup prevents checkout creation", async () => {
    const stop = new AbortController()
    const methods: string[] = []

    const api = OpenCode.make({
      baseUrl: "http://fixture.invalid",
      fetch: Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init)
          methods.push(request.method)

          if (request.method === "POST") return Response.json({ directory: "/unexpected" })

          if (request.method === "DELETE") return new Response(null, { status: 204 })
          stop.abort()

          return Response.json({
            directory: "/primary",
            project: { id: "proj_stop", directory: "/primary", canonical: "/primary" },
          })
        },
        { preconnect() {} },
      ),
    })

    await createRoot(async (dispose) => {
      const data = createData({
        api: () => api,
        directory: "/primary",
        event: { on: () => () => {}, listen: () => () => {} },
      })

      try {
        expect(await createWorktree({ api, data, directory: "/primary", signal: stop.signal })).toBeUndefined()
        expect(methods).toEqual(["GET"])
      } finally {
        dispose()
      }
    })
  })
})
