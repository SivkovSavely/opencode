import { expect, test } from "bun:test"
import { chmod, link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { ManagedSkill } from "../src/skill/managed"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Tool } from "../src/tool"
import { Skill } from "../src/skill"
import { SkillInstructions } from "../src/skill/instructions"
import { SkillTool } from "../src/tool/plugin/skill"
import { Config } from "../src/config"
import { Image } from "../src/image"
import { Location } from "../src/location"
import { Project } from "../src/project"
import { AbsolutePath } from "../src/schema"
import { Permission } from "../src/permission"
import { ManagedProfile } from "../src/managed-profile"
import { Session } from "../src/session"
import { executeTool, registerToolPlugin, toolDefinitions, toolIdentity } from "./lib/tool"
import { permissionLayer } from "./lib/permission"
import { imagePassthrough } from "./lib/image"
import { testEffect } from "./lib/effect"
import { readInitial } from "./lib/instructions"

async function fixture() {
  // The shared /tmp/opencode ancestor is writable without sticky protection.
  const directory = await mkdtemp("/tmp/f031-skill-")
  return { path: directory, [Symbol.asyncDispose]: () => rm(directory, { recursive: true }) }
}

const text = "---\nname: review\ndescription: Inspect only\n---\nApproved text."

test("operator Skill exact map and descriptor validation exclude unsafe inputs without path output", async () => {
  await using dir = await fixture()
  const candidate = path.join(dir.path, "candidate")
  const operator = path.join(dir.path, "operator")
  await mkdir(candidate)
  await mkdir(operator, { mode: 0o700 })
  const file = path.join(operator, "SKILL.md")
  await writeFile(file, text, { mode: 0o600 })
  const policy = ManagedSkill.capture(JSON.stringify({ review: file }))
  expect(await ManagedSkill.list(policy, [candidate])).toEqual([{ name: "review", description: "Inspect only" }])
  expect(await ManagedSkill.read(policy, "review", [candidate])).toEqual({
    name: "review",
    description: "Inspect only",
    content: "Approved text.",
  })
  expect(await ManagedSkill.read(policy, "review-extra", [candidate])).toBeUndefined()
  expect(ManagedSkill.capture(undefined)).toEqual({})
  expect(ManagedSkill.capture("not json")).toEqual({})
  expect(await ManagedSkill.list(ManagedSkill.capture(JSON.stringify({ "../review": file })), [])).toEqual([])
  expect(await ManagedSkill.list(policy, [operator])).toEqual([])
  await symlink(file, path.join(dir.path, "alias"))
  expect(
    await ManagedSkill.list(ManagedSkill.capture(JSON.stringify({ review: path.join(dir.path, "alias") })), []),
  ).toEqual([])
  await link(file, path.join(operator, "copy"))
  expect(await ManagedSkill.list(policy, [])).toEqual([])
})

test("operator Skill is reread at use and rejects content, mode and parent replacements", async () => {
  await using dir = await fixture()
  const operator = path.join(dir.path, "operator")
  await mkdir(operator, { mode: 0o700 })
  const file = path.join(operator, "SKILL.md")
  const policy = ManagedSkill.capture(JSON.stringify({ review: file }))
  for (const content of [
    "plain",
    text.replace("name: review", "name: other"),
    text + "\0",
    Buffer.from([0xff]),
    "x".repeat(128 * 1024 + 1),
  ]) {
    await writeFile(file, content, { mode: 0o600 })
    expect(await ManagedSkill.read(policy, "review", [])).toBeUndefined()
  }
  await writeFile(file, text)
  expect(await ManagedSkill.list(policy, [])).toHaveLength(1)
  await chmod(file, 0o666)
  expect(await ManagedSkill.read(policy, "review", [])).toBeUndefined()
  await chmod(file, 0o600)
  await chmod(operator, 0o777)
  expect(await ManagedSkill.read(policy, "review", [])).toBeUndefined()
  await chmod(operator, 0o700)
  await rename(file, path.join(operator, "old"))
  await symlink(path.join(operator, "old"), file)
  expect(await ManagedSkill.read(policy, "review", [])).toBeUndefined()
})

const it = testEffect(Layer.empty)
it.live("native managed Skill receipt authorizes exact identity then revalidates, without ordinary host context", () =>
  Effect.acquireRelease(Effect.promise(fixture), (dir) => Effect.promise(() => dir[Symbol.asyncDispose]())).pipe(
    Effect.flatMap((dir) =>
      Effect.gen(function* () {
        const candidate = path.join(dir.path, "candidate")
        const operator = path.join(dir.path, "operator")
        yield* Effect.promise(() => Promise.all([mkdir(candidate), mkdir(operator, { mode: 0o700 })]))
        const file = path.join(operator, "SKILL.md")
        yield* Effect.promise(() => writeFile(file, text, { mode: 0o600 }))
        const assertions: Permission.AssertInput[] = []
        let swap = false
        let deny = false
        const node = makeLocationNode({
          name: "test/managed-skill-tool",
          layer: Layer.effectDiscard(registerToolPlugin(SkillTool.Plugin)),
          deps: [Tool.node, FSUtil.node, Skill.node, Permission.node],
        })
        yield* Effect.gen(function* () {
          const tools = yield* Tool.Service
          const definition = (yield* toolDefinitions(tools)).find((entry) => entry.name === "skill")
          expect(JSON.stringify(definition)).not.toContain(operator)
          const instructions = yield* SkillInstructions.Service
          const guidance = yield* instructions.load(Permission.Policy.empty).pipe(Effect.flatMap(readInitial))
          expect(guidance.text).toContain("Inspect only")
          expect(guidance.text).not.toContain(operator)
          expect(yield* Skill.Service.use((skills) => skills.list())).toEqual([])
          const call = (input: Record<string, unknown> = { id: "review" }) =>
            executeTool(tools, {
              sessionID: Session.ID.make("ses_managed_skill"),
              ...toolIdentity,
              call: { type: "tool-call", id: "call-managed-skill", name: "skill", input },
            })
          const reason = "Check the proposed change."
          for (const input of [{ name: "review", reason }, { id: "review", reason: false }, { id: "review", reason: {} }]) {
            expect(yield* call(input)).toMatchObject({
              status: "error",
              error: { message: expect.stringContaining("Invalid arguments") },
            })
          }
          expect(yield* call({ id: "unlisted", reason })).toMatchObject({
            status: "error",
            error: { message: "Unable to load skill unlisted" },
          })
          expect(assertions).toHaveLength(0)
          expect(structuredClone(definition)).toMatchObject({
            description: expect.stringMatching(/optional reason.*short.*task-specific.*generic praise/i),
            inputSchema: {
              required: ["id"],
              properties: {
                id: { type: "string" },
                reason: { type: "string", description: expect.stringMatching(/short.*task-specific.*generic praise/i) },
              },
            },
          })
          const receipt = yield* call()
          expect(receipt).toMatchObject({
            status: "completed",
            metadata: { name: "review", directory: "managed:review" },
          })
          expect(JSON.stringify(receipt)).toContain("Approved text.")
          expect(JSON.stringify(receipt)).not.toContain(dir.path)
          expect(JSON.stringify(receipt)).not.toContain("skill_files")
          expect(assertions).toMatchObject([{ action: "skill", resources: ["review"], save: ["review"] }])
          const request = { id: "review", reason }
          expect(yield* call(request)).toEqual(receipt)
          expect(assertions[1]).toEqual(assertions[0])
          deny = true
          expect(yield* call(request)).toEqual({
            status: "error",
            error: { type: "permission.rejected", message: "Permission denied: skill" },
          })
          deny = false
          swap = true
          expect(yield* call(request)).toMatchObject({ status: "error", error: { message: "Unable to load skill review" } })
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(LayerNode.group([Tool.node, node, Skill.node, SkillInstructions.node]), [
              Config.node.replace(Config.testLayer()),
              Image.node.replace(imagePassthrough),
              Permission.node.replace(
                permissionLayer({
                  assert: (input) =>
                    Effect.gen(function* () {
                      assertions.push(input)
                      if (deny)
                        return yield* new Permission.BlockedError({
                          rules: [],
                          permission: input.action,
                          resources: input.resources,
                        })
                      if (swap) yield* Effect.promise(() => chmod(file, 0o666))
                    }),
                }),
              ),
            ]).pipe(
              Layer.provide(Layer.succeed(ManagedProfile.Policy, ManagedProfile.capture("1", undefined, candidate))),
              Layer.provide(Layer.succeed(ManagedSkill.Policy, ManagedSkill.capture(JSON.stringify({ review: file })))),
              Layer.provide(
                Layer.succeed(Location.Service, {
                  directory: AbsolutePath.make(candidate),
                  project: {
                    id: Project.ID.make("managed-skill-test"),
                    directory: AbsolutePath.make(candidate),
                    canonical: AbsolutePath.make(candidate),
                  },
                }),
              ),
            ),
          ),
          Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined, candidate)),
        )
      }),
    ),
  ),
)
