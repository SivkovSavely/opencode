import { generateKeyPairSync, sign } from "node:crypto"
import { Effect } from "effect"
import { Project } from "@opencode/schema/project"
import { HistoricalFence } from "../../src/historical-fence.js"
import type { Database } from "../../src/database/database.js"
import type { SessionSchema } from "../../src/session/schema.js"

const keys = generateKeyPairSync("ed25519")
export const authority = HistoricalFence.authority(keys.publicKey.export({ type: "spki", format: "pem" }).toString())

export const proof = (
  db: Database.Interface["db"],
  root: SessionSchema.ID,
  overrides: Partial<HistoricalFence.Attestation> = {},
) =>
  Effect.gen(function* () {
    const binding = {
      databaseID: yield* HistoricalFence.identity(db),
      projectID: Project.ID.global,
      directory: "/project",
      workspaceID: null,
    }
    const input: HistoricalFence.Attestation = {
      version: 1,
      ...binding,
      rootSessionID: root,
      members: [{ sessionID: root, parentSessionID: null, role: "root" }],
      membershipCoverage: "attested-partial",
      artifact: { reference: "synthetic:not-fetched", sha256: "a".repeat(64) },
      issuer: "synthetic",
      issuedAt: 0,
      nonce: root,
      ...overrides,
    }
    const signature = sign(null, Buffer.from(HistoricalFence.canonical(input)), keys.privateKey).toString("base64")
    return { input, signature, service: HistoricalFence.make(db, binding, authority) }
  })
