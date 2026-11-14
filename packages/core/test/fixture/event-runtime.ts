import assert from "node:assert/strict"
import { readFile, stat } from "node:fs/promises"
import { EventSource } from "../../src/database/event-source.js"
import { EventData } from "../../src/database/event-data.js"
import { envelope, frameEnvelope } from "./event-data.js"
import { payloads, sourceDDL, membershipSQL } from "./event-source.js"
import zlib from "node:zlib"
import { createHash } from "node:crypto"

const [runtime, mode, path] = process.argv.slice(2)
assert.equal(Boolean(process.versions.bun), runtime === "bun")
const data = payloads["session.next.synthetic.1"]
if (mode === "write") {
  const db = process.versions.bun
    ? new (await import("bun:sqlite")).Database(path)
    : new (await import("node:sqlite")).DatabaseSync(path)
  try {
    db.exec(sourceDDL + membershipSQL + "INSERT INTO event_sequence VALUES ('ses_test',1,NULL)")
    // Both raw adapters expose prepare().run(), with SQLite dynamic BLOB storage in TEXT declaration.
    db.prepare("INSERT INTO event VALUES (?,?,?,?,?)").run(
      "evt_text",
      "ses_test",
      0,
      "session.next.synthetic.1",
      JSON.stringify(data),
    )
    db.prepare("INSERT INTO event VALUES (?,?,?,?,?)").run(
      "evt_blob",
      "ses_test",
      1,
      "session.next.synthetic.1",
      envelope(Buffer.from(JSON.stringify(data))),
    )
  } finally {
    db.close()
  }
}
const before = await readFile(path)
const metadata = await stat(path)
const snapshot = await EventSource.scan({ path, maxBytes: 1048576, pageSize: 1 })
assert.deepEqual(
  snapshot.events.map((event) => [event.id, event.seq, event.data]),
  [
    ["evt_text", 0, data],
    ["evt_blob", 1, data],
  ],
)
const after = await readFile(path)
const afterMetadata = await stat(path)
assert.deepEqual(after, before)
assert.equal(afterMetadata.mode, metadata.mode)
const compressed = zlib.zstdCompressSync(Buffer.from(JSON.stringify(data)))
for (const tail of [Buffer.from([0]), compressed]) {
  assert.throws(
    () =>
      EventData.decode(frameEnvelope(Buffer.concat([compressed, tail]), Buffer.byteLength(JSON.stringify(data))), {
        maxBytes: 1048576,
      }),
    /trailing/,
  )
}
assert.throws(() => EventData.decode(envelope(Buffer.from([0xff])), { maxBytes: 1048576 }))
const expansion = zlib.zstdCompressSync(Buffer.from("x".repeat(100000)), {
  params: { [zlib.constants.ZSTD_c_contentSizeFlag]: 0, [zlib.constants.ZSTD_c_windowLog]: 10 },
})
assert.throws(() => EventData.decode(frameEnvelope(expansion, 1), { maxBytes: 2048 }))
console.log(
  JSON.stringify({
    runtime,
    versions: { node: process.versions.node, bun: process.versions.bun ?? null },
    mode,
    path,
    events: snapshot.events.length,
    sourceUnchanged: true,
    sourceBefore: { sha256: createHash("sha256").update(before).digest("hex"), mode: metadata.mode },
    sourceAfter: { sha256: createHash("sha256").update(after).digest("hex"), mode: afterMetadata.mode },
  }),
)
