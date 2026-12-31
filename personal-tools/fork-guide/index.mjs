import { readFileSync } from "node:fs"

export function render(markdown) {
  const lines = markdown.split(/\r?\n/).map((line) => line.trim())
  const start = lines.indexOf("| Task | Solid TUI | Rune desktop | Scope |")
  if (start < 0 || !/^\|(?:\s*-{3,}\s*\|){4}$/.test(lines[start + 1])) {
    throw new Error("Missing workflow table or separator")
  }

  const articles = []
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith("|")) {
      if (line.includes("|")) throw new Error("Invalid workflow table row")
      break
    }
    const cells = line.slice(1, -1).split("|").map((cell) => cell.trim())
    if (!line.endsWith("|") || cells.length !== 4 || cells.includes("")) throw new Error("Invalid workflow table row")
    const [task, tui, rune, scope] = cells.map((cell) => cell
      .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
      .replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>"))
    articles.push(`<article>
  <h2>${task}</h2>
  <p><strong>Solid TUI:</strong> ${tui}</p>
  <p><strong>Rune desktop:</strong> ${rune}</p>
  <p><strong>Scope:</strong> ${scope}</p>
</article>`)
  }
  if (!articles.length) throw new Error("Empty workflow table")

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fork workflow guide</title>
<style>
body { max-width: 46rem; margin: auto; padding: 1rem; font: 1rem/1.55 system-ui; color: #172f36; background: #faf9f5; overflow-wrap: anywhere }
h1, h2 { font-family: Georgia, serif; line-height: 1.2 }
label { display: inline-block; margin: 0 1rem 1rem 0; max-width: 100% }
input, select { display: block; box-sizing: border-box; max-width: 100%; padding: .5rem; font: inherit }
article { border-top: 1px solid #a2b5b4; padding-bottom: 1rem }
p { margin: .4rem 0 }
code, output { color: #006056 }
</style>
</head>
<body>
<main>
<h1>Fork workflow guide</h1>
<label>Search workflows<input type="search" id="search" autocomplete="off" spellcheck="false"></label>
<label>Client<select id="client" autocomplete="off">
  <option value="">Both clients</option>
  <option value="1">Solid TUI</option>
  <option value="2">Rune desktop</option>
</select></label>
<output id="count" aria-live="polite"></output>
${articles.join("\n")}
</main>
<script>
const search = document.getElementById("search")
const client = document.getElementById("client")
const count = document.getElementById("count")
const articles = document.querySelectorAll("article")
function update() {
  const query = search.value.toLowerCase()
  let visible = 0
  for (const article of articles) {
    const fields = article.children
    fields[1].hidden = client.value === "2"
    fields[2].hidden = client.value === "1"
    article.hidden = !Array.from(fields).some(field => !field.hidden && field.textContent.toLowerCase().includes(query))
    if (!article.hidden) visible++
  }
  count.textContent = visible + " of " + articles.length + " workflows"
}
search.oninput = update
client.onchange = update
update()
</script>
</body>
</html>\n`
}

if (import.meta.main) {
  const guide = new URL("../../docs/FORK-GUIDE.md", import.meta.url)
  process.stdout.write(render(readFileSync(guide, "utf8")))
}
