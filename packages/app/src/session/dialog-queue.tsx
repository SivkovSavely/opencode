import { For, Show, createEffect, createMemo } from "solid-js"
import { useLocation } from "@solidjs/router"
import { useDialog } from "@opencode/ui/context/dialog"
import { createStore } from "solid-js/store"
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { Button } from "@opencode/ui/button"
import { useLanguage } from "@/runtime/i18n/language"
import { createDurableQueue } from "./queue"
import { pendingQueue, queuePreview } from "./queue-state"
import type { SessionQueue } from "@opencode/schema/session-queue"
import { useData } from "@/runtime/server/current"

export function DialogQueue(props: { sessionID: string }) {
  const language = useLanguage()
  const location = useLocation()
  const dialog = useDialog()
  const data = useData()
  const origin = location.pathname
  const directory = data.session.get(props.sessionID)?.location.directory
  createEffect(() => {
    if (location.pathname !== origin || data.session.get(props.sessionID)?.location.directory !== directory)
      dialog.close()
  })
  const queue = createDurableQueue(props.sessionID)
  const [state, setState] = createStore({ confirming: false, clearing: false })
  const pending = (delivery: SessionQueue.Delivery) =>
    queue.state.snapshot ? pendingQueue(queue.state.snapshot, delivery) : []
  const move = (id: string, delivery: SessionQueue.Delivery, direction: number) => {
    if (queue.state.busy) return
    const ids = pending(delivery).map((item) => item.id)
    const index = ids.indexOf(id)
    const next = index + direction
    if (index < 0 || next < 0 || next >= ids.length) return
    ;[ids[index], ids[next]] = [ids[next], ids[index]]
    void queue.mutate({ action: "reorder", delivery, ids })
  }
  return (
    <Dialog
      containerClass="!w-[min(640px,calc(100vw-24px))] !h-auto !max-h-[calc(100dvh-24px)]"
      class="min-h-0 flex flex-col overflow-hidden"
    >
      <DialogHeader>
        <DialogTitle>{language.t("queue.title")}</DialogTitle>
      </DialogHeader>
      <DialogBody class="min-h-0 overflow-y-auto" data-scrollable>
        <Show when={queue.state.error || queue.state.mutationError}>
          <p role="alert">{language.t("queue.failure")}</p>
          <Button onClick={() => void queue.refresh()}>{language.t("queue.retry")}</Button>
        </Show>
        <Show when={queue.state.snapshot} fallback={<p>{language.t("common.loading")}</p>}>
          {(snapshot) => (
            <>
              <p>
                {language.t(snapshot().blocked ? "queue.blocked" : snapshot().paused ? "queue.paused" : "queue.active")}
              </p>
              <div class="flex flex-wrap gap-2 py-2">
                <Button
                  disabled={queue.state.busy}
                  onClick={() =>
                    void queue.mutate(
                      snapshot().paused || snapshot().blocked ? "resume" : { action: "pause", paused: true },
                    )
                  }
                >
                  {language.t(snapshot().paused || snapshot().blocked ? "queue.resume" : "queue.pause")}
                </Button>
                <Button
                  disabled={queue.state.busy || !pending("queue").length}
                  onClick={() => setState("confirming", true)}
                >
                  {language.t("queue.clear")}
                </Button>
              </div>
              <Show when={state.confirming}>
                <div role="alert" class="py-2">
                  <p>{language.t("queue.confirm")}</p>
                  <Button
                    disabled={queue.state.busy || state.clearing}
                    onClick={() => {
                      if (state.clearing) return
                      setState("clearing", true)
                      // Confirmation deliberately targets the current authoritative set, protected by its current CAS.
                      void queue
                        .refresh()
                        ?.then(() => queue.mutate({ action: "clear" }))
                        .then((ok) => {
                          if (ok) setState("confirming", false)
                        })
                        .finally(() => setState("clearing", false))
                        .catch(() => undefined)
                    }}
                  >
                    {language.t("queue.confirmAction")}
                  </Button>
                  <Button onClick={() => setState("confirming", false)}>{language.t("common.cancel")}</Button>
                </div>
              </Show>
              <For each={["steer", "queue"] as const}>
                {(delivery) => {
                  const rows = createMemo(() =>
                    snapshot()
                      .items.filter(
                        (item) =>
                          item.delivery === delivery &&
                          (item.state === "pending" || item.state === "claimed" || item.state === "uncertain"),
                      )
                      .sort((a, b) => a.position - b.position),
                  )
                  return (
                    <section
                      aria-label={language.t(delivery === "steer" ? "queue.steering" : "queue.queued")}
                      class="py-3"
                    >
                      <h3>
                        {language.t(delivery === "steer" ? "queue.steering" : "queue.queued")} (
                        {pending(delivery).length})
                      </h3>
                      <Show when={rows().length} fallback={<p>{language.t("queue.empty")}</p>}>
                        <For each={rows()}>
                          {(item) => (
                            <article class="border-b border-v2-border-border-base py-3 min-w-0">
                              <p dir="auto" class="whitespace-pre-wrap break-words line-clamp-3">
                                {queuePreview(item.payload)}
                              </p>
                              <p class="text-12 break-all">
                                <bdi>{item.payload.agent}</bdi> ·{" "}
                                <bdi>
                                  {item.payload.model.providerID}/{item.payload.model.id}
                                </bdi>{" "}
                                · <bdi>{item.payload.model.variant ?? "default"}</bdi>
                              </p>
                              <p>
                                {language.t(
                                  item.state === "claimed"
                                    ? "queue.claimed"
                                    : item.state === "uncertain"
                                      ? "queue.uncertain"
                                      : "queue.pending",
                                )}
                              </p>
                              <div class="flex flex-wrap gap-2">
                                <Button
                                  disabled={item.state !== "pending"}
                                  aria-disabled={queue.state.busy || pending(delivery)[0]?.id === item.id}
                                  onClick={() => move(item.id, delivery, -1)}
                                >
                                  {language.t("sidebar.project.moveUp")}
                                </Button>
                                <Button
                                  disabled={item.state !== "pending"}
                                  aria-disabled={queue.state.busy || pending(delivery).at(-1)?.id === item.id}
                                  onClick={() => move(item.id, delivery, 1)}
                                >
                                  {language.t("sidebar.project.moveDown")}
                                </Button>
                                <Button
                                  disabled={item.state !== "pending" || queue.state.busy}
                                  onClick={() =>
                                    void queue.mutate({
                                      action: "convert",
                                      id: item.id,
                                      delivery: delivery === "queue" ? "steer" : "queue",
                                    })
                                  }
                                >
                                  {language.t(delivery === "queue" ? "queue.toSteer" : "queue.toQueue")}
                                </Button>
                                <Button
                                  disabled={item.state !== "pending" || queue.state.busy}
                                  onClick={() => void queue.mutate({ action: "delete", id: item.id })}
                                >
                                  {language.t("common.delete")}
                                </Button>
                              </div>
                            </article>
                          )}
                        </For>
                      </Show>
                    </section>
                  )
                }}
              </For>
            </>
          )}
        </Show>
      </DialogBody>
    </Dialog>
  )
}
