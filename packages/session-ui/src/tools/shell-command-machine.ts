type Token = { content: string; color?: string }

type Command = { source: string; interpreter?: string }

export type CommandState = Command &
  ({ status: "literal" } | { status: "pending"; display: string } | { status: "ready"; tokens: Token[] })

type Event = ({ type: "sync" } & Command) | { type: "settled"; request: CommandState; tokens?: Token[] }

const shells = new Set(["sh", "bash", "dash", "ash", "ksh", "zsh"])

export function transitionCommand(state: CommandState, event: Event): CommandState {
  if (event.type === "sync") {
    if (state.source === event.source && state.interpreter === event.interpreter) return state
    const command = { source: event.source, interpreter: event.interpreter }

    if (!command.source || !shells.has(command.interpreter ?? "")) return { ...command, status: "literal" }

    return { ...command, status: "pending", display: formatShellCommand(command.source) }
  }

  if (state !== event.request || state.status !== "pending") return state
  const command = { source: state.source, interpreter: state.interpreter }

  if (event.tokens?.map((token) => token.content).join("") !== state.display) return { ...command, status: "literal" }

  return { ...command, status: "ready", tokens: event.tokens }
}

// Only rewrite complete simple lists. A later ambiguous word invalidates all earlier breaks.
function formatShellCommand(source: string) {
  if (/[\r\n]|LINENO|BASH_EXECUTION_STRING/.test(source) || source.includes("/proc/")) return source

  const reserved =
    /^(?:if|then|else|elif|fi|for|while|until|do|done|case|esac|select|function|coproc|time|in|repeat|foreach|end|nocorrect)$/

  const reflective = /^(?:alias|unalias|eval|source|set|declare|typeset|shopt|builtin|command|exec|env|!|\.)$/
  const word = /(?:'[^']*'|"(?:\\.|[^"\\`$]|\$(?![\[({'"]))*"|\\.|\$(?![\[({'"])|[^ \t;&|<>(){}#'"`$\\])+/y
  const parts: string[] = []
  let start = 0
  let head = false
  let assignment = false
  let redirect = false

  for (let i = 0; i < source.length; ) {
    const char = source[i]

    if (char === " " || char === "\t") {
      i++
      continue
    }

    word.lastIndex = i
    const text = word.exec(source)?.[0]

    if (text) {
      if (!head) {
        if (/^[A-Za-z_]\w*\+?=/.test(text)) assignment = true
        else {
          if (reserved.test(text) || reflective.test(text)) return source

          if (!/^[\w./:+-]+$/.test(text) || /^\d+[<>]/.test(source.slice(i))) return source

          head = true
        }
      }

      redirect = false
      i += text.length
      continue
    }

    if (redirect || (!head && !assignment)) return source
    const pair = source.slice(i, i + 2)

    if (char === ">" || char === "<") {
      if (!head || pair === "<<") return source
      redirect = true
      i += pair === ">>" || pair === ">&" ? 2 : 1
      continue
    }

    if (char === "|" && pair !== "||") {
      i++
    } else {
      if (char !== ";" && pair !== "&&" && pair !== "||") return source
      const end = i + (char === ";" ? 1 : 2)
      let next = end

      while (source[next] === " " || source[next] === "\t") next++

      if (next === source.length && char === ";") break
      parts.push(
        source.slice(start, i),
        char === ";" ? "; \\\n" : `${/[ \t]/.test(source[i - 1]!) ? "" : " "}\\\n  ${pair} `,
      )
      start = next
      i = next
    }

    head = false
    assignment = false
  }

  if (redirect || (!head && !assignment)) return source

  return parts.join("") + source.slice(start)
}

export async function highlightShellCommand(display: string): Promise<Token[]> {
  const { codeToTokens } = await import("@pierre/highlights")
  const { OpenCodeTheme } = await import("@opencode/ui/context/highlight-theme")
  const { tokens } = codeToTokens(display, { lang: "bash", theme: OpenCodeTheme })

  return tokens.flatMap<Token>((line, index) => (index ? [{ content: "\n" }, ...line] : line))
}
