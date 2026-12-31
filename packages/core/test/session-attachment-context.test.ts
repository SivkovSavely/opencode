import type { FileAttachment } from "@opencode/schema/prompt"
import { expect, test } from "bun:test"
import { attachmentIdentity, filterAttachments } from "../src/session/attachment-context"

const file: FileAttachment = Object.freeze({
  data: "YWJj",
  mime: "text/plain",
  source: { type: "uri", uri: "file:///private.txt" },
  name: "private.txt",
  description: "notes",
  mention: { start: 0, end: 2, text: "@a" },
} satisfies FileAttachment)

test("identity is opaque and stable across property order", () => {
  const id = attachmentIdentity("m", 0, file)
  expect(id).toMatch(/^[a-f0-9]{64}$/)
  expect(attachmentIdentity("m", 0, {
    ...file,
    source: { uri: "file:///private.txt", type: "uri" },
    mention: { text: "@a", end: 2, start: 0 },
  })).toBe(id)
})

test("an exclusion cannot follow identical content to another message or ordinal", () => {
  const id = attachmentIdentity("m", 0, file)
  expect(attachmentIdentity("other", 0, file)).not.toBe(id)
  expect(attachmentIdentity("m", 1, file)).not.toBe(id)
  expect(filterAttachments("other", [file], new Map([[0, id]]))).toEqual([file])
  expect(filterAttachments("m", [file, file], new Map([[1, id]]))).toHaveLength(2)
})

test("changed content or metadata invalidates a same-slot exclusion", () => {
  const excluded = new Map([[0, attachmentIdentity("m", 0, file)]])
  const changes: Partial<FileAttachment>[] = [
    { data: "YWJk" },
    { mime: "text/csv" },
    { source: { type: "inline" } },
    { source: { type: "uri", uri: "file:///other.txt" } },
    { name: "other.txt" },
    { description: "edited" },
    { mention: { start: 1, end: 3, text: "@a" } },
  ]
  for (const change of changes) {
    const replacement = { ...file, ...change }
    expect(attachmentIdentity("m", 0, replacement)).not.toBe(excluded.get(0))
    expect(filterAttachments("m", [replacement], excluded)[0]).toBe(replacement)
  }
})

test("multiple exclusions use original slots and preserve duplicate references and history for restore", () => {
  const duplicate = { ...file }
  const last = { ...file, name: "last" }
  const files = Object.freeze([file, duplicate, file, last])
  const excluded = new Map([0, 2].map((ordinal) => [ordinal, attachmentIdentity("m", ordinal, file)] as const))
  const kept = filterAttachments("m", files, excluded)
  expect(kept).toHaveLength(2)
  expect(kept[0]).toBe(duplicate)
  expect(kept[1]).toBe(last)
  excluded.delete(0)
  expect(filterAttachments("m", files, excluded)).toEqual([file, duplicate, last])
  expect(filterAttachments("m", files, new Map())).toEqual([file, duplicate, file, last])
})
