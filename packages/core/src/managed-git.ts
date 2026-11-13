export * as ManagedGit from "./managed-git.js"

import { lstat, readFile, readdir, realpath } from "node:fs/promises"
import path from "node:path"
import { createHash } from "node:crypto"
import { inflateSync } from "node:zlib"
import { Context, Option, Schema } from "effect"
import { ManagedWorkspace } from "./managed-workspace.js"

const Binding = Schema.Struct({ directory: Schema.String, snapshot: Schema.String })
export type Binding = typeof Binding.Type
const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)

export function capture(
  enabled: boolean,
  directory: string | undefined,
  value: string | undefined,
): Binding | undefined {
  if (!enabled || value === undefined) return
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(Binding), { onExcessProperty: "error" })(value)
  if (
    Option.isNone(decoded) ||
    !directory ||
    decoded.value.directory !== directory ||
    !path.isAbsolute(decoded.value.directory) ||
    !path.isAbsolute(decoded.value.snapshot)
  )
    throw new Error("Invalid managed Git policy")
  return Object.freeze(decoded.value)
}

export const startup = capture(
  process.env.OPENCODE_MANAGED_PROFILE === "1",
  ManagedWorkspace.startup?.directory,
  process.env.OPENCODE_MANAGED_GIT,
)
export const Policy = Context.Reference<Binding | undefined>("@opencode/ManagedGit", { defaultValue: () => startup })

/** Only a narrow inert Git data format is accepted. Validation never invokes host Git. */
export async function validate(binding: Binding | undefined, workspace: string) {
  if (!binding) return
  const snapshot = binding.snapshot
  const invalid = () => {
    throw new Error("Unsafe managed Git snapshot")
  }
  if (
    binding.directory !== workspace ||
    (await realpath(workspace)) !== workspace ||
    (await realpath(binding.snapshot)) !== binding.snapshot ||
    overlaps(workspace, binding.snapshot)
  )
    invalid()
  const pointer = await lstat(path.join(workspace, ".git")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (pointer?.isSymbolicLink() || (pointer && !pointer.isFile() && !pointer.isDirectory())) invalid()
  if (pointer?.isFile()) {
    const text = await readFile(path.join(workspace, ".git"), "utf8")
    const match = /^gitdir: ([^\r\n\0]+)\r?\n?$/.exec(text)
    if (!match || overlaps(path.resolve(workspace, match[1]), binding.snapshot)) invalid()
  }
  const uid = process.getuid?.()
  if (uid === undefined) invalid()
  const files = new Set<string>()
  async function inspect(directory: string) {
    const stat = await lstat(directory)
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o022) !== 0) invalid()
    for (const entry of await readdir(directory)) {
      const file = path.join(directory, entry)
      const name = path.relative(snapshot, file).replaceAll(path.sep, "/")
      const current = await lstat(file)
      if (current.isSymbolicLink() || current.uid !== uid || (current.mode & 0o022) !== 0) invalid()
      if (current.isDirectory()) {
        if (!/^(?:objects(?:\/(?:[0-9a-f]{2}|info|pack))?|refs(?:\/(?:heads|tags)(?:\/[A-Za-z0-9_-]+)*)?)$/.test(name))
          invalid()
        await inspect(file)
        continue
      }
      if (!current.isFile() || current.nlink !== 1) invalid()
      if (
        !/^(?:HEAD|config|index|packed-refs|description|shallow|refs\/(?:heads|tags)\/[A-Za-z0-9_\/-]+|objects\/[0-9a-f]{2}\/[0-9a-f]{38}|objects\/pack\/pack-[0-9a-f]{40}\.(?:pack|idx|rev))$/.test(
          name,
        )
      )
        invalid()
      files.add(name)
      if (/^refs\//.test(name) && !/^[0-9a-f]{40}\n?$/.test(await readFile(file, "utf8"))) invalid()
      if (/^objects\/[0-9a-f]{2}\//.test(name)) {
        if (current.size > 128 * 1024 * 1024) invalid()
        const object = inflateSync(await readFile(file), { maxOutputLength: 128 * 1024 * 1024 })
        const header = /^(blob|tree|commit|tag) (0|[1-9][0-9]*)$/.exec(
          object.subarray(0, object.indexOf(0)).toString("ascii"),
        )
        if (
          !header ||
          object.indexOf(0) < 0 ||
          Number(header[2]) !== object.length - object.indexOf(0) - 1 ||
          createHash("sha1").update(object).digest("hex") !== name.slice(8).replace("/", "")
        )
          invalid()
      }
      if (/^objects\/pack\//.test(name)) {
        if (current.size > 128 * 1024 * 1024) invalid()
        const bytes = await readFile(file)
        if (
          bytes.length < 32 ||
          createHash("sha1").update(bytes.subarray(0, -20)).digest("hex") !== bytes.subarray(-20).toString("hex")
        )
          invalid()
        if (
          name.endsWith(".pack") &&
          (bytes.toString("ascii", 0, 4) !== "PACK" || ![2, 3].includes(bytes.readUInt32BE(4)))
        )
          invalid()
        if (
          name.endsWith(".idx") &&
          (bytes.readUInt32BE(0) !== 0xff744f63 || bytes.readUInt32BE(4) !== 2 || bytes.length < 1072)
        )
          invalid()
      }
    }
  }
  await inspect(binding.snapshot)
  if (!files.has("HEAD") || !files.has("config")) invalid()
  if (
    !(await lstat(path.join(snapshot, "objects"))).isDirectory() ||
    !(await lstat(path.join(snapshot, "refs"))).isDirectory()
  )
    invalid()
  const head = (await readFile(path.join(binding.snapshot, "HEAD"), "utf8")).trim()
  if (!/^[0-9a-f]{40}$/.test(head) && !/^ref: refs\/(?:heads|tags)\/[A-Za-z0-9_\/-]+$/.test(head)) invalid()
  const config = await readFile(path.join(binding.snapshot, "config"), "utf8")
  if (config.includes("\0")) invalid()
  let section = ""
  for (const line of config
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)) {
    if (line === "[core]") {
      section = "core"
      continue
    }
    if (
      section !== "core" ||
      !/^(?:repositoryformatversion\s*=\s*0|filemode\s*=\s*(?:true|false)|bare\s*=\s*false|logallrefupdates\s*=\s*(?:true|false))$/i.test(
        line,
      )
    )
      invalid()
  }
  if (files.has("packed-refs")) {
    const refs = await readFile(path.join(binding.snapshot, "packed-refs"), "utf8")
    if (
      refs
        .split("\n")
        .some(
          (line) =>
            line &&
            !/^# pack-refs with: (?:peeled |fully-peeled |sorted )*$/.test(line) &&
            !/^[0-9a-f]{40} refs\/(?:heads|tags)\/[A-Za-z0-9_\/-]+$/.test(line) &&
            !/^\^[0-9a-f]{40}$/.test(line),
        )
    )
      invalid()
  }
  const target = head.startsWith("ref: ")
    ? files.has(head.slice(5))
      ? (await readFile(path.join(snapshot, head.slice(5)), "utf8")).trim()
      : files.has("packed-refs")
        ? (await readFile(path.join(snapshot, "packed-refs"), "utf8"))
            .split("\n")
            .find((line) => line.endsWith(` ${head.slice(5)}`))
            ?.slice(0, 40)
        : undefined
    : head
  if (
    !target ||
    (!files.has(`objects/${target.slice(0, 2)}/${target.slice(2)}`) &&
      ![...files].some((file) => file.endsWith(".pack")))
  )
    invalid()
  if (
    files.has("shallow") &&
    (await readFile(path.join(binding.snapshot, "shallow"), "utf8"))
      .split("\n")
      .some((line) => line && !/^[0-9a-f]{40}$/.test(line))
  )
    invalid()
  return Object.freeze({ directory: binding.directory, snapshot })
}
