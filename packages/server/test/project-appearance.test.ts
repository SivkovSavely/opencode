import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Effect } from "effect"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live("authenticates and serializes sparse directory appearance independently of membership", () =>
  Effect.gen(function* () {
    const host = yield* ServerFetch.make({
      password: "fixture",
      database: { path: ":memory:" },
      config: { project: false },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    yield* Effect.promise(async () => {
      const url = "http://host/api/experimental/project-appearance"
      const authorization = `Basic ${btoa("opencode:fixture")}`
      for (const method of ["GET", "PATCH"]) {
        expect((await host(new Request(url, { method }))).status).toBe(401)
      }
      const client = OpenCode.make({
        baseUrl: "http://host",
        headers: { authorization },
        fetch: Object.assign((input: URL | RequestInfo, init?: RequestInit) => host(new Request(input, init)), {
          preconnect() {},
        }),
      }).experimental
      const appearance = client.projectAppearance
      expect(await appearance.list()).toEqual({ revision: 0, entries: {} })
      const directory = "C:/Repo"
      await client.projects.update({ operation: { type: "add", directory } })
      const icon = "data:image/png;base64,AAAA"
      const replies = await Promise.all([
        appearance.update({ directory: "C:\\Repo\\", name: "One", icon }),
        appearance.update({ directory, color: "red" }),
      ])
      expect(replies.map((reply) => reply.revision).sort()).toEqual([1, 2])
      await client.projects.update({ operation: { type: "remove", directory } })
      const saved = { revision: 3, entries: { [directory]: { name: null, icon, color: "red" } } }
      expect(await appearance.update({ directory, name: null })).toEqual(saved)
      for (const patch of [
        ...[" ", "\0", "__proto__///"].map((directory) => ({ directory })),
        { directory, icon: "data:image/png;base64,abc" },
        { directory, icon: icon + "A".repeat(8 * 1024 * 1024) },
      ]) {
        const response = await host(new Request(url, {
          method: "PATCH",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(patch),
        }))
        expect(response.status).toBe(400)
      }
      expect(await appearance.list()).toEqual(saved)
      const large = "data:image/png;base64," + "A".repeat(8 * 1024 * 1024 - 24)
      const result = await appearance.update({ directory: "C:\\", icon: large })
      expect(result.entries["C:/"]?.icon?.length).toBe(large.length)
    })
  }),
)
