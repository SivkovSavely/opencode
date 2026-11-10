/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof -- This is the owning boundary for open user-message metadata; validate it once before restoring typed selection. */
export function resolveSessionComposerSelection(
  info: { parentID?: string; agent?: string; model?: { id: string; providerID: string; variant?: string } } | undefined,
  metadata: Record<string, unknown> | undefined,
) {
  const model = metadata?.model

  const historical =
    model &&
    typeof model === "object" &&
    !Array.isArray(model) &&
    "providerID" in model &&
    "modelID" in model &&
    typeof model.providerID === "string" &&
    typeof model.modelID === "string"
      ? {
          providerID: model.providerID,
          modelID: model.modelID,
          variant: "variant" in model && typeof model.variant === "string" ? model.variant : undefined,
        }
      : undefined

  if (info?.parentID && historical)
    return {
      agent: typeof metadata?.agent === "string" ? metadata.agent : info.agent,
      model: historical,
    }

  return {
    agent: info?.agent ?? (typeof metadata?.agent === "string" ? metadata.agent : undefined),
    model: info?.model
      ? { providerID: info.model.providerID, modelID: info.model.id, variant: info.model.variant }
      : historical,
  }
}
