import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../personal-plugins/", import.meta.url))

test("README lists every loadable plugin exactly once per TUI and server example", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8")
  const blocks = [...readme.matchAll(/^```json\r?\n([\s\S]*?)^```\r?$/gm)]
  assert.equal(blocks.length, 2)

  const expected = { tui: [], server: [] }
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name === "managed-workqueue") continue
    const folder = join(root, dir.name)
    const manifest = join(folder, "package.json")
    const exports = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).exports : undefined
    for (const kind of Object.keys(expected)) {
      const fallback = kind === "server" && existsSync(join(folder, "index.js"))
      const entry = exports?.[`./${kind}`] ?? (fallback ? "index.js" : undefined)
      if (entry === undefined) continue
      assert.doesNotMatch(entry, /\.(fixture|test)\.js$/)
      const file = join(folder, entry)
      assert.ok(statSync(file).isFile(), file)
      expected[kind].push(`/path/to/opencode/personal-plugins/${dir.name}`)
    }
  }

  for (const [index, kind] of ["tui", "server"].entries()) {
    const config = JSON.parse(blocks[index][1])
    const paths = config.plugins.map((item) => typeof item === "string" ? item : item.package)
    assert.equal(new Set(paths).size, paths.length, `Duplicate ${kind} plugin path`)
    assert.deepEqual(paths.sort(), expected[kind].sort())
  }
})
