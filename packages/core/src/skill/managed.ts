export * as ManagedSkill from "./managed.js"

import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Option, Schema } from "effect"
import { ConfigMarkdown } from "../config/markdown.js"
import { Location } from "../location.js"
import { ManagedProfile } from "../managed-profile.js"

const MapSchema = Schema.Record(Schema.String, Schema.String)
const Frontmatter = Schema.Struct({ name: Schema.String, description: Schema.String })
const safeName = (name: string) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && name.length <= 64

export function capture(value: string | undefined): Readonly<Record<string, string>> {
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(MapSchema))(value)
  return Object.freeze(
    Option.isNone(decoded) ? {} : Object.fromEntries(Object.entries(decoded.value).filter(([name]) => safeName(name))),
  )
}

export const startup = capture(process.env.OPENCODE_MANAGED_SKILLS)
export const Policy = Context.Reference<Readonly<Record<string, string>>>("@opencode/ManagedSkill", {
  defaultValue: () => startup,
})

export const context = Effect.gen(function* () {
  const profile = yield* ManagedProfile.Policy
  const policy = yield* Policy
  const location = yield* Effect.serviceOption(Location.Service)
  const excluded = Option.isSome(location) ? [location.value.directory, location.value.project.directory] : []
  const approved =
    profile.enabled &&
    Option.isSome(location) &&
    location.value.workspaceID === undefined &&
    profile.workspace === location.value.directory
      ? policy
      : {}
  return {
    enabled: profile.enabled,
    list: () => Effect.promise(() => list(approved, excluded)),
    read: (name: string) => Effect.promise(() => read(approved, name, excluded)),
  }
})

/** Paths remain operator authority; neither the native catalog nor tool output receives them. */
export async function read(policy: Readonly<Record<string, string>>, name: string, excluded: readonly string[]) {
  const file = Object.hasOwn(policy, name) ? policy[name] : undefined
  if (!safeName(name) || !file || !path.isAbsolute(file) || path.basename(file) !== "SKILL.md") return
  try {
    if ((await realpath(file)) !== file) return
    for (const directory of excluded) {
      const canonical = await realpath(directory)
      if (file === canonical || file.startsWith(`${canonical}/`)) return
    }
    const uid = process.getuid?.()
    if (uid === undefined) return
    const components = [
      file,
      ...file
        .split(path.sep)
        .slice(1, -1)
        .map((_, index, parts) => path.sep + parts.slice(0, index + 1).join(path.sep)),
    ]
    const identities = await Promise.all(components.map((component) => lstat(component)))
    if (
      identities.some(
        (stat, index) =>
          stat.isSymbolicLink() ||
          (index !== 0 && !stat.isDirectory()) ||
          (stat.uid !== uid && (index === 0 || stat.uid !== 0)) ||
          ((stat.mode & 0o022) !== 0 && !(index !== 0 && stat.uid === 0 && (stat.mode & 0o1000) !== 0)),
      )
    )
      return
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (
        !stat.isFile() ||
        stat.uid !== uid ||
        stat.nlink !== 1 ||
        (stat.mode & 0o022) !== 0 ||
        stat.size > 128 * 1024 ||
        stat.ino !== identities[0].ino ||
        stat.dev !== identities[0].dev
      )
        return
      const current = await Promise.all(components.map((component) => lstat(component)))
      if (
        current.some(
          (entry, index) =>
            entry.ino !== identities[index].ino ||
            entry.dev !== identities[index].dev ||
            entry.mode !== identities[index].mode,
        )
      )
        return
      const bytes = Buffer.alloc(stat.size + 1)
      const result = await handle.read(bytes, 0, bytes.length, 0)
      const after = await handle.stat()
      if (
        result.bytesRead !== stat.size ||
        after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs ||
        after.ctimeMs !== stat.ctimeMs
      )
        return
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, stat.size))
      if (text.includes("\0") || (!text.startsWith("---\n") && !text.startsWith("---\r\n"))) return
      const parsed = ConfigMarkdown.parseOption(text)
      if (!parsed) return
      const data = Schema.decodeUnknownOption(Frontmatter)(parsed.data)
      if (Option.isNone(data) || data.value.name !== name || !data.value.description.trim()) return
      return { name, description: data.value.description, content: parsed.content.trim() }
    } finally {
      await handle.close()
    }
  } catch {
    // Unavailable operator entries never export host paths or parser diagnostics.
    return
  }
}

export async function list(policy: Readonly<Record<string, string>>, excluded: readonly string[]) {
  return (await Promise.all(Object.keys(policy).map((name) => read(policy, name, excluded)))).flatMap((entry) =>
    entry ? [{ name: entry.name, description: entry.description }] : [],
  )
}
