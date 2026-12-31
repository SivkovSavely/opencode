import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { buildRevision } from "../script/build-revision"

const root = path.resolve(import.meta.dirname, "../../..")

test("uses the full HEAD of the build checkout", () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim()
  expect(buildRevision(root)).toBe(head)
})

test("does not inherit a parent checkout when Git metadata is missing", () => {
  expect(buildRevision(import.meta.dirname)).toBe("")
})
