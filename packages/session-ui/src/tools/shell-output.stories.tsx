import { OpenCode, type SessionMessageShell } from "@opencode/client/promise"
import { createStore } from "solid-js/store"
import { DataProvider } from "../context/data"
import { SessionShellMessage } from "./tool-renderer"

export default { title: "OpenCode/Work/Shell Cursor", id: "shell-cursor" }

export const ColdOutput = {
  render: () => {
    const client = OpenCode.make({ baseUrl: window.location.origin })

    const [state, setState] = createStore<{ message: SessionMessageShell }>({
      message: {
        id: "msg_f033_gui",
        type: "shell",
        shellID: "sh_f033_gui",
        command: "private-cursor-command",
        status: "running",
        time: { created: 1 },
      },
    })

    let captured = ""

    const finish = (status: "exited" | "killed") =>
      setState("message", (message) => ({
        ...message,
        status,
        exit: status === "exited" ? 0 : undefined,
        output: { output: captured, cursor: captured.length, size: captured.length, truncated: false },
        time: { created: 1, completed: 2 },
      }))

    return (
      <section class="mx-auto flex w-full max-w-[720px] flex-col gap-4 p-6">
        <button type="button" onClick={() => finish("exited")}>
          Finish command
        </button>
        <button type="button" onClick={() => finish("killed")}>
          Cancel command
        </button>
        <DataProvider
          directory="/private-fixture"
          data={{ session: [], session_status: {}, session_diff: {} }}
          shellOutput={async (input, options) => {
            const response = await client.shell.output(input, options)
            captured += response.data.output

            return response
          }}
        >
          <SessionShellMessage message={state.message} defaultOpen />
        </DataProvider>
      </section>
    )
  },
}
