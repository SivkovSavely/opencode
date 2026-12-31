import type { FileAttachment } from "@opencode/schema/prompt"
import { createHash } from "node:crypto"

export function attachmentIdentity(messageID: string, ordinal: number, file: FileAttachment): string {
  const metadata = JSON.stringify([
    messageID,
    ordinal,
    file.mime,
    file.source.type,
    file.source.type === "uri" ? file.source.uri : null,
    file.name,
    file.description,
    file.mention && [file.mention.start, file.mention.end, file.mention.text],
  ])
  return createHash("sha256").update(metadata).update(file.data).digest("hex")
}

export function filterAttachments(
  messageID: string,
  files: readonly FileAttachment[],
  excluded: ReadonlyMap<number, string>,
): readonly FileAttachment[] {
  if (!excluded.size) return files
  return files.filter((file, ordinal) => {
    const identity = excluded.get(ordinal)
    return identity === undefined || identity !== attachmentIdentity(messageID, ordinal, file)
  })
}
