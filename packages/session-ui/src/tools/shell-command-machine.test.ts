import { expect, test } from "bun:test"
import { highlightShellCommand, transitionCommand, type CommandState } from "./shell-command-machine"

const empty: CommandState = { status: "literal", source: "" }

function prepare(source: string, interpreter?: string) {
  return transitionCommand(empty, { type: "sync", source, interpreter })
}

test("only confirmed basenames enable display breaks, without changing the copy source", () => {
  const source = `printf 'a;b' | cat && echo "a || b";echo a\\;b||true; `
  const display = `printf 'a;b' | cat \\\n  && echo "a || b"; \\\necho a\\;b \\\n  || true; `

  for (const shell of ["sh", "bash", "dash", "ash", "ksh", "zsh"]) {
    expect(prepare(source, shell)).toMatchObject({ source, display })
  }

  for (const shell of [undefined, "", "fish", "BASH", "/bin/bash", "bash.exe", "posh"]) {
    expect(prepare(source, shell)).toMatchObject({ status: "literal", source })
  }
})

for (const source of [
  "echo first; echo $[1&&0]",
  'echo "$[1&&0]"; pwd',
  "cat /proc/$$/cmdline && pwd",
  'cat /proc/"$$"/cmdline && pwd',
  'cat /proc/"$$/cmdline" && pwd',
  'echo first; cat /proc/"$BASHPID"/cmdline',
]) {
  test(`preserves the full invocation: ${source}`, () => {
    expect(prepare(source, "bash")).toMatchObject({ source, display: source })
  })
}

for (const [source, display] of [
  ["git add . && git status", "git add . \\\n  && git status"],
  ["echo command; pwd", "echo command; \\\npwd"],
] as const) {
  test(`formats ordinary arguments: ${source}`, () => {
    expect(prepare(source, "bash")).toMatchObject({ source, display })
  })
}

test("an unsupported tail preserves the entire list", () => {
  for (const tail of [
    "echo $(date)",
    "echo `date`",
    "echo ${x}",
    "echo $LINENO",
    "echo # comment",
    "if true; then :; fi",
    "a\\lias",
    "A=x 'alias'",
    "eval x",
    "A=x command pwd",
    ". ./settings",
    "$cmd",
    "A=x 2>log echo x",
    "cat <<EOF",
    "cat >",
    "a &&",
    "b |",
    "a;;b",
    "echo 'broken",
    "echo x\\",
    "echo a\necho b",
    "echo a\rb",
  ]) {
    const source = `echo first; ${tail}`

    expect(prepare(source, "sh")).toMatchObject({ display: source })
  }
})

test("stale completions cannot replace a newer command; failure or lossy tokens restore source", () => {
  const old = prepare("echo old", "bash")
  const source = "true; false"
  const request = transitionCommand(old, { type: "sync", source, interpreter: "sh" })

  expect(transitionCommand(request, { type: "settled", request: old })).toBe(request)

  for (const tokens of [undefined, [{ content: "partial" }]]) {
    expect(transitionCommand(request, { type: "settled", request, tokens })).toMatchObject({
      status: "literal",
      source,
    })
  }
})

test("themed text reconstructs a 500-member chain and stays ready through 30 output updates", async () => {
  const members = Array(500).fill("echo '<b>&</b>'")
  const source = members.join(" && ")
  const request = prepare(source, "bash")

  if (request.status !== "pending") throw new Error("Expected a highlight request")

  expect(request.display).toBe(members.join(" \\\n  && "))
  const tokens = await highlightShellCommand(request.display)
  const ready = transitionCommand(request, { type: "settled", request, tokens })

  expect(ready.status).toBe("ready")
  expect(tokens.some((token) => token.color?.startsWith("var(--syntax-"))).toBe(true)

  for (let i = 0; i < 30; i++) {
    expect(transitionCommand(ready, { type: "sync", source, interpreter: "bash" })).toBe(ready)
  }
})
