import type { SessionDcpBlock, SessionDcpInfo } from "@opencode/client/promise"
import { createKeyed, usePanel, usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { Button } from "@opencode/ui/button"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { createDcpReader } from "./dcp"
import type definition from "./index"

export function SavedContext(props: { session: MountedSession }) {
  const ctx = usePlugin<typeof definition>()
  const panel = usePanel()
  const [visible, setVisible] = createSignal(!document.hidden)
  makeEventListener(document, "visibilitychange", () => setVisible(!document.hidden))
  const lifetime = new AbortController()
  const reader = createDcpReader(AbortSignal.any([ctx.signal, lifetime.signal]))
  onCleanup(() => lifetime.abort())

  createKeyed(
    () => {
      if (!panel.visible() || !visible() || props.session.pending || !props.session.id) return

      const location = props.session.location

      if (!location) return

      return {
        client: props.session.server.client,
        sessionID: props.session.id,
        directory: location.directory,
        workspaceID: location.workspaceID,
      }
    },
    reader.select,
    { otherwise: () => reader.select(undefined) },
  )

  const info = createMemo(() => {
    const snapshot = reader.state().snapshot

    return snapshot?.state === "available" ? snapshot : undefined
  })

  return (
    <Show when={reader.state().status !== "idle"}>
      <section data-focus-scope class="min-w-0 flex flex-col gap-3 text-12-regular [overflow-wrap:anywhere]">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="text-12-medium text-text-strong">{ctx.t("dcp.title")}</h2>
          <Button size="small" variant="ghost" disabled={reader.state().status === "loading"} onClick={reader.refresh}>
            {ctx.t("dcp.refresh")}
          </Button>
        </div>
        <p class="text-text-weak">{ctx.t("dcp.note")}</p>
        <Show
          when={info()}
          fallback={<p role="status">{ctx.t(`dcp.${reader.state().snapshot?.state ?? reader.state().status}`)}</p>}
        >
          {(value) => <SavedInfo info={value()} />}
        </Show>
      </section>
    </Show>
  )
}

function SavedInfo(props: { info: SessionDcpInfo }) {
  const ctx = usePlugin<typeof definition>()
  const blocks = createMemo(() => new Map(props.info.blocks.map((block) => [block.blockId, block])))

  const ids = (active: boolean) =>
    props.info.blocks
      .filter((block) => (block.active ?? block.status === "active") === active)
      .map((block) => block.blockId)

  return (
    <>
      <dl class="grid grid-cols-1 @[24rem]:grid-cols-2 gap-3">
        <Field label={ctx.t("dcp.updated")} value={props.info.lastUpdated} />
        <Field label={ctx.t("dcp.tokens")} value={props.info.stats.activeSummaryTokens} />
        <Field label={ctx.t("dcp.removed")} value={props.info.stats.historicalRemovedTokens} />
        <Field label={ctx.t("dcp.tools")} value={props.info.stats.prunedToolCount} />
        <Field label={ctx.t("dcp.messages")} value={props.info.stats.prunedMessageCount} />
      </dl>
      <Show when={!props.info.blocks.length}>
        <p>{ctx.t("dcp.empty")}</p>
      </Show>
      <For each={[true, false]}>
        {(active) => (
          <Show when={ids(active).length}>
            <h3 class="text-12-medium">{ctx.t(active ? "dcp.active" : "dcp.history")}</h3>
            <For each={ids(active)}>{(id) => <Block block={blocks().get(id)!} />}</For>
          </Show>
        )}
      </For>
      <h3 class="text-12-medium">{ctx.t("dcp.operations")}</h3>
      <For each={props.info.operations} fallback={<p>{ctx.t(props.info.operations ? "dcp.none" : "dcp.unknown")}</p>}>
        {(op) => (
          <div class="min-w-0 flex flex-col gap-2">
            <p>
              <bdi dir="ltr">#{op.id}</bdi> <bdi>{op.type}</bdi> <bdi>{op.topic}</bdi>
            </p>
            <dl class="grid grid-cols-1 @[24rem]:grid-cols-2 gap-3">
              <Field label={ctx.t("dcp.time")} value={op.timestamp} />
              <Field label={ctx.t("dcp.blocks")} value={op.blockIds} />
              <Field label={ctx.t("dcp.consumed")} value={op.consumedBlockIds} />
              <Field label={ctx.t("dcp.covered")} value={op.newlyCoveredMessages} />
              <Field label={ctx.t("dcp.existing")} value={op.existingBlocks} />
              <Field label={ctx.t("dcp.before")} value={op.savings?.before} />
              <Field label={ctx.t("dcp.after")} value={op.savings?.after} />
              <Field label={ctx.t("dcp.saved")} value={op.savings?.saved} />
              <Field label={ctx.t("dcp.percent")} value={op.savings?.reductionPercent} />
            </dl>
          </div>
        )}
      </For>
    </>
  )
}

function Block(props: { block: SessionDcpBlock }) {
  const ctx = usePlugin<typeof definition>()
  const [open, setOpen] = createSignal(false)

  return (
    <details
      class="min-w-0 border border-border-base rounded-md"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary class="cursor-pointer px-3 py-2 focus-visible:-outline-offset-2">
        <bdi dir="ltr">#{props.block.blockId}</bdi> <bdi>{props.block.topic}</bdi>{" "}
        {ctx.t(`dcp.status.${props.block.status}`)}
      </summary>
      <Show when={open()}>
        <div class="min-w-0 p-3 flex flex-col gap-3 border-t border-border-base">
          <p dir="auto">{props.block.batchTopic}</p>
          <dl class="grid grid-cols-1 @[24rem]:grid-cols-2 gap-3">
            <Field label={ctx.t("dcp.mode")} value={props.block.mode} />
            <Field label={ctx.t("dcp.run")} value={props.block.runId} />
            <Field label={ctx.t("dcp.start")} value={props.block.startId} />
            <Field label={ctx.t("dcp.end")} value={props.block.endId} />
            <Field label={ctx.t("dcp.created")} value={props.block.createdAt} />
            <Field label={ctx.t("dcp.deactivated")} value={props.block.deactivatedAt} />
            <Field label={ctx.t("dcp.by")} value={props.block.deactivatedByBlockId} />
            <Field label={ctx.t("dcp.included")} value={props.block.includedBlockIds} />
            <Field label={ctx.t("dcp.consumed")} value={props.block.consumedBlockIds} />
            <Field label={ctx.t("dcp.parents")} value={props.block.parentBlockIds} />
            <Field label={ctx.t("dcp.directMessages")} value={props.block.directMessageCount} />
            <Field label={ctx.t("dcp.directTools")} value={props.block.directToolCount} />
            <Field label={ctx.t("dcp.effectiveMessages")} value={props.block.effectiveMessageCount} />
            <Field label={ctx.t("dcp.effectiveTools")} value={props.block.effectiveToolCount} />
            <Field label={ctx.t("dcp.compressed")} value={props.block.compressedTokens} />
            <Field label={ctx.t("dcp.summaryTokens")} value={props.block.summaryTokens} />
            <Field label={ctx.t("dcp.duration")} value={props.block.durationMs} />
          </dl>
          <h4 class="text-12-medium">{ctx.t("dcp.summary")}</h4>
          <div dir="auto" class="min-w-0 whitespace-pre-wrap select-text">
            {props.block.summary ?? ctx.t("dcp.unknown")}
          </div>
        </div>
      </Show>
    </details>
  )
}

function Field(props: { label: string; value?: string | number | number[] }) {
  const ctx = usePlugin<typeof definition>()

  const value = () =>
    Array.isArray(props.value) ? props.value.join(", ") || ctx.t("dcp.none") : (props.value ?? ctx.t("dcp.unknown"))

  return (
    <div class="min-w-0">
      <dt class="text-text-weak">{props.label}</dt>
      <dd>
        <bdi dir="ltr">{value()}</bdi>
      </dd>
    </div>
  )
}
