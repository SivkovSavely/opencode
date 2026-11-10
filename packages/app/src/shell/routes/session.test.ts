import { describe, expect, test } from "bun:test"
import { ServerConnection } from "@/runtime/server/registry"
import { requireServerKey, rootSession, sessionHref } from "./session"

describe("session routes", () => {
  test("builds and decodes a server-keyed session route", () => {
    const server = ServerConnection.Key.make("https://example.com:4096")
    const href = sessionHref(server, "session-1")

    expect(href).toBe("/server/aHR0cHM6Ly9leGFtcGxlLmNvbTo0MDk2/session/session-1")
    expect(requireServerKey(href.split("/")[2])).toBe(server)
  })

  test("rejects malformed server keys", () => {
    expect(() => requireServerKey("not-base64")).toThrow("Invalid server route")
  })

  test("F016 rejects an ancestor response for a different identity", async () => {
    await expect(
      rootSession<{ id: string; parentID?: string }>({ id: "child", parentID: "parent" }, async () => ({
        id: "foreign",
      })),
    ).rejects.toThrow("Session parent mismatch")
  })

  test("resolves the root session", async () => {
    // oxlint-disable-next-line anti-slop/no-known-value-widening -- sparse ancestor lookup is the fixture contract
    const sessions: Record<string, { id: string; parentID?: string }> = {
      child: { id: "child", parentID: "parent" },
      parent: { id: "parent", parentID: "root" },
      root: { id: "root" },
    }

    expect(
      await rootSession(sessions.child, async (id) => {
        const session = sessions[id]

        if (!session) throw new Error(`Missing session: ${id}`)

        return session
      }),
    ).toBe(sessions.root)
  })

  test("rejects a parent cycle", async () => {
    // oxlint-disable-next-line anti-slop/no-known-value-widening -- sparse ancestor lookup is the fixture contract
    const sessions: Record<string, { id: string; parentID?: string }> = {
      child: { id: "child", parentID: "parent" },
      parent: { id: "parent", parentID: "child" },
    }

    await expect(rootSession(sessions.child, async (id) => sessions[id]!)).rejects.toThrow(
      "Session parent cycle: child",
    )
  })
})
