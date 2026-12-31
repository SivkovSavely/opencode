import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { runInNewContext } from "node:vm"

test("CLI emits only the offline workflow guide from another cwd", () => {
  const result = spawnSync(process.execPath, ["personal-tools/fork-guide/index.mjs"], { cwd: new URL("../../", import.meta.url), encoding: "utf8" })
  assert.equal(result.status, 0)
  assert.equal(result.stderr, "")
  assert.match(result.stdout, /^<!doctype html>/i)
  assert.equal(result.stdout.match(/<article>/g)?.length, 14)
  const commands = [...result.stdout.matchAll(/<code>\/(.*?)<\/code>/g)].map(match => match[1])
  assert.deepEqual(commands.sort(), [
    "attachment-context", "bookmark", "bookmarks", "dcp", "image-tokens", "model-catalog", "model-organize",
    "queue", "queues", "retry-now", "server-version", "shellgrep", "subagent-search", "transcript-search", "unbookmark",
  ])
  assert.match(result.stdout, /Inspect loaded tool call/)
  assert.match(result.stdout, /DCP Context/)
  assert.doesNotMatch(result.stdout, /Models and allowances|<script[^>]+src|localStorage|fetch\(|console\./)
})

const header = `| Task | Solid TUI | Rune desktop | Scope |
| --- | --- | --- | --- |`

const row = "| Save | /mark | Pin | Local |"
for (const position of ["middle", "last"]) {
  test(`rejects truncated cells in the ${position} row`, async () => {
    const { render } = await import("./index.mjs")
    const tail = position === "middle" ? `\n${row}` : ""
    for (const broken of ["Open | /open | Open", "Open | /open"]) {
      assert.throws(() => render(`${header}\n${row}\n${broken}${tail}`), /Invalid workflow table row/)
    }
  })

  test(`rejects a missing leading pipe in the ${position} row`, async () => {
    const { render } = await import("./index.mjs")
    const tail = position === "middle" ? `\n${row}` : ""
    assert.throws(() => render(`${header}\n${row}\nOpen | /open | Open | Local |${tail}`), /Invalid workflow table row/)
  })
}

test("ordinary prose ends the workflow table", async () => {
  const { render } = await import("./index.mjs")
  assert.equal(render(`${header}\n${row}\nNext section`), render(`${header}\n${row}`))
})

test("only table cells become content and markup stays inert", async () => {
  const { render } = await import("./index.mjs")
  const html = render(`${header}\n| </script><img> & | /go | Go | Local |\n\n| unrelated |`)
  assert.match(html, /&lt;\/script&gt;&lt;img&gt; &amp;/)
  assert.doesNotMatch(html, /<img>|unrelated/)
  for (const bad of ["", header, header + "\n| short |"]) assert.throws(() => render(bad), /workflow table/i)
})

test("inline search matches literals only in shared and selected fields", async () => {
  const { render } = await import("./index.mjs")
  const html = render(`${header}\n| Save | /mark | Pin | Local |`)
  const search = { value: "/MARK" }
  const client = { value: "" }
  const count = {}
  const fields = ["Save", "/mark", "Pin", "Local"].map((textContent) => ({ textContent }))
  const article = { children: fields }
  const document = {
    getElementById: (id) => ({ search, client, count })[id],
    querySelectorAll: () => [article],
  }
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], { document })
  assert.equal(article.hidden, false)
  client.value = "2"
  client.onchange()
  assert.equal(fields[1].hidden, true)
  assert.equal(article.hidden, true)
  for (const value of [".*", "Pin", "LOCAL", "Save", ""]) {
    search.value = value
    search.oninput()
    assert.equal(article.hidden, value === ".*")
    assert.match(count.textContent, value === ".*" ? /^0/ : /^1/)
  }
})
