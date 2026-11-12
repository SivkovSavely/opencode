import { expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { generateKeyPairSync, sign } from "node:crypto"
import { HistoricalFence } from "../src/historical-fence.js"

const keys = generateKeyPairSync("ed25519")
const authority = HistoricalFence.authority(keys.publicKey.export({ type: "spki", format: "pem" }).toString())
const input = {
  version: 1,
  databaseID: "synthetic-database",
  projectID: "synthetic-project",
  directory: "/synthetic",
  workspaceID: null,
  rootSessionID: "ses_a",
  members: [{ sessionID: "ses_a", parentSessionID: null, role: "root" }],
  membershipCoverage: "attested-partial",
  artifact: { reference: "synthetic:not-fetched", sha256: "a".repeat(64) },
  issuer: "synthetic",
  issuedAt: 0,
  nonce: "synthetic-nonce",
} as const

const signature = (value: unknown) => sign(null, Buffer.from(JSON.stringify(value)), keys.privateKey).toString("base64")

test("canonical bytes have pinned field order, with object transport order irrelevant", async () => {
  const reordered = Object.fromEntries(Object.entries(input).reverse())
  const verified = await Effect.runPromise(authority.verify(reordered, signature(input)))
  expect(verified.payload).toBe(JSON.stringify(input))
  expect(JSON.stringify(verified.input)).toBe(JSON.stringify(input))
  expect(verified.signer).toMatch(/^[a-f0-9]{64}$/)
})

test("noncanonical signed bytes, key rotation and nonstandard base64 are refused", async () => {
  const reordered = Object.fromEntries(Object.entries(input).reverse())
  const rotated = HistoricalFence.authority(
    generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString(),
  )
  for (const effect of [
    authority.verify(reordered, signature(reordered)),
    authority.verify(input, signature(input).replace(/=+$/, "")),
    rotated.verify(input, signature(input)),
    HistoricalFence.authority(undefined).verify(input, signature(input)),
    HistoricalFence.authority("invalid").verify(input, signature(input)),
    HistoricalFence.authority(
      generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }).toString(),
    ).verify(input, signature(input)),
  ])
    expect(Result.isFailure(await Effect.runPromise(Effect.result(effect)))).toBe(true)
})

for (const [name, value] of Object.entries({
  extra: { ...input, extra: true },
  requestKey: { ...input, publicKey: keys.publicKey.export({ type: "spki", format: "pem" }).toString() },
  memberExtra: { ...input, members: [{ ...input.members[0], extra: true }] },
  artifactExtra: { ...input, artifact: { ...input.artifact, extra: true } },
  future: { ...input, issuedAt: Number.MAX_SAFE_INTEGER },
  fractional: { ...input, issuedAt: 0.5 },
  negative: { ...input, issuedAt: -1 },
  empty: { ...input, issuer: " " },
  emptyIdentity: { ...input, rootSessionID: " " },
  digest: { ...input, artifact: { ...input.artifact, sha256: "A".repeat(64) } },
  type: { ...input, databaseID: 1 },
  missing: { ...input, workspaceID: undefined },
  zero: { ...input, members: [] },
  many: {
    ...input,
    members: Array.from({ length: 1001 }, (_, i) => ({
      sessionID: `ses_${i}`,
      parentSessionID: "ses_a",
      role: "descendant",
    })),
  },
  duplicate: { ...input, members: [input.members[0], input.members[0]] },
  unsorted: {
    ...input,
    members: [{ sessionID: "ses_b", parentSessionID: "ses_a", role: "descendant" }, input.members[0]],
  },
  outside: {
    ...input,
    members: [input.members[0], { sessionID: "ses_b", parentSessionID: "ses_missing", role: "descendant" }],
  },
  cycle: {
    ...input,
    members: [
      input.members[0],
      { sessionID: "ses_b", parentSessionID: "ses_c", role: "descendant" },
      { sessionID: "ses_c", parentSessionID: "ses_b", role: "descendant" },
    ],
  },
  rootParent: { ...input, members: [{ ...input.members[0], parentSessionID: "ses_a" }] },
  secondRoot: { ...input, members: [input.members[0], { sessionID: "ses_b", parentSessionID: null, role: "root" }] },
}))
  test(`rejects ${name} before enrollment`, async () => {
    expect(Result.isFailure(await Effect.runPromise(Effect.result(authority.verify(value, signature(value)))))).toBe(
      true,
    )
  })

test("accepts the inclusive 1000-member bound and nonempty historical identity strings", async () => {
  const members = Array.from({ length: 1000 }, (_, index) => ({
    sessionID: `historical-${String(index).padStart(4, "0")}`,
    parentSessionID: index === 0 ? null : "historical-0000",
    role: index === 0 ? "root" : "descendant",
  }))
  const value = { ...input, rootSessionID: "historical-0000", members }
  expect((await Effect.runPromise(authority.verify(value, signature(value)))).input.members).toHaveLength(1000)
})
