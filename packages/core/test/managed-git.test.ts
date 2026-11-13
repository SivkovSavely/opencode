import { expect, test } from "bun:test"
import { chmod, cp, link, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import path from "node:path"
import { ManagedGit } from "../src/managed-git"
import { ManagedLinux } from "../src/managed-linux"
import { tmpdir } from "./fixture/tmpdir"
import { git, initRepo } from "./fixture/git"
import { managedCapability } from "./fixture/managed-capability"

async function fixture() {
  const dir = await tmpdir("f031-git-")
  try {
    const workspace = path.join(dir.path, "work")
    await mkdir(workspace)
    await initRepo(workspace)
    await writeFile(path.join(workspace, "file"), "candidate\n")
    await git(workspace, "add", "file")
    await git(workspace, "commit", "-m", "candidate")
    const metadata = path.join(workspace, ".git")
    const snapshot = path.join(dir.path, "snapshot")
    await mkdir(snapshot, { mode: 0o700 })
    for (const name of ["HEAD", "objects", "refs", "index"])
      await cp(path.join(metadata, name), path.join(snapshot, name), { recursive: true })
    await writeFile(
      path.join(snapshot, "config"),
      "[core]\nrepositoryformatversion = 0\nfilemode = true\nbare = false\nlogallrefupdates = true\n",
      { mode: 0o600 },
    )
    await writeFile(path.join(workspace, "file"), "candidate change\n")
    return { workspace, snapshot, dir, [Symbol.asyncDispose]: () => dir[Symbol.asyncDispose]() }
  } catch (error) {
    await dir[Symbol.asyncDispose]()
    throw error
  }
}

test("Git operator policy is exact, canonical, independently owned and revalidated", async () => {
  await using f = await fixture()
  const policy = ManagedGit.capture(true, f.workspace, JSON.stringify({ directory: f.workspace, snapshot: f.snapshot }))
  expect(await ManagedGit.validate(policy, f.workspace)).toEqual(policy)
  expect(ManagedGit.capture(true, f.workspace, undefined)).toBeUndefined()
  for (const value of [
    "{}",
    JSON.stringify({ ...policy, extra: 1 }),
    JSON.stringify({ directory: ".", snapshot: f.snapshot }),
    JSON.stringify({ directory: f.dir.path, snapshot: f.snapshot }),
  ])
    expect(() => ManagedGit.capture(true, f.workspace, value)).toThrow()
  await expect(ManagedGit.validate({ directory: f.workspace, snapshot: f.workspace }, f.workspace)).rejects.toThrow()
  for (const name of ["commondir", "gitdir", "worktrees", "hooks", "objects/info/alternates"]) {
    await writeFile(path.join(f.snapshot, name), "unsafe")
    await expect(ManagedGit.validate(policy, f.workspace)).rejects.toThrow()
    await rm(path.join(f.snapshot, name))
  }
  await chmod(path.join(f.snapshot, "HEAD"), 0o400)
  await link(path.join(f.snapshot, "HEAD"), path.join(f.snapshot, "alias"))
  await expect(ManagedGit.validate(policy, f.workspace)).rejects.toThrow()
  await rm(path.join(f.snapshot, "alias"))
  await symlink("HEAD", path.join(f.snapshot, "alias"))
  await expect(ManagedGit.validate(policy, f.workspace)).rejects.toThrow()
  await rm(path.join(f.snapshot, "alias"))
  for (const config of [
    "[include]\npath=/private\n",
    "[core]\nhooksPath=/private\n",
    '[filter "evil"]\nsmudge=touch /work/marker\n',
    '[remote "origin"]\nurl=file:///private\n',
  ]) {
    await writeFile(path.join(f.snapshot, "config"), config)
    await expect(ManagedGit.validate(policy, f.workspace)).rejects.toThrow()
  }
})

test("snapshot rejects missing ref targets and malformed loose objects rather than trusting shape alone", async () => {
  await using f = await fixture()
  const binding = { directory: f.workspace, snapshot: f.snapshot }
  const original = await readFile(path.join(f.snapshot, "HEAD"))
  await writeFile(path.join(f.snapshot, "HEAD"), "ref: refs/heads/missing\n")
  await expect(ManagedGit.validate(binding, f.workspace)).rejects.toThrow()
  await writeFile(path.join(f.snapshot, "HEAD"), original)
  await mkdir(path.join(f.snapshot, "objects", "00"))
  await writeFile(path.join(f.snapshot, "objects", "00", "0".repeat(38)), "not a Git object")
  await expect(ManagedGit.validate(binding, f.workspace)).rejects.toThrow()
})

test("strict native readonly and writable candidate mounts use independent Git without metadata writes", async () => {
  expect(managedCapability.available).toBe(true)
  await using f = await fixture()
  const before = await readFile(path.join(f.snapshot, "HEAD"), "utf8")
  const snapshotHashes = await hashes(f.snapshot)
  const metadataHashes = await hashes(path.join(f.workspace, ".git"))
  for (const readOnly of [true, false]) {
    await using handle = await ManagedLinux.prepare({
      workspace: f.workspace,
      readOnly,
      git: { directory: f.workspace, snapshot: f.snapshot },
      timeoutMs: 20_000,
      argv: [
        "/usr/bin/bash",
        "-c",
        `set -eu
test "$GIT_DIR" = /git; test "$GIT_WORK_TREE" = /work
git status --porcelain; git diff; git log -1 --oneline; git merge-base --is-ancestor HEAD HEAD
test ! -e /work/.git/HEAD
if printf changed > /work/file 2>/dev/null; then echo writable; else echo readonly; fi
for file in /work/.git/config /git/config /git/HEAD /git/index; do
  if printf unsafe > "$file" 2>/dev/null; then exit 77; fi
done
if git add /work/file 2>/dev/null; then exit 78; fi
if git commit -m unsafe 2>/dev/null; then exit 79; fi
if git fetch origin 2>/dev/null; then exit 80; fi
if git push origin HEAD 2>/dev/null; then exit 81; fi
mkdir /tmp/build; printf scratch > /tmp/build/result; cat /tmp/build/result
`,
      ],
    })
    const result = await handle.start()
    expect(result).toMatchObject({ cleanup: "confirmed", termination: { kind: "exit", exitCode: 0 } })
    expect(result.stdout.toString()).toContain(readOnly ? "readonly" : "writable")
    expect(result.stdout.toString()).toContain(" M file")
    expect(result.stdout.toString()).toContain("diff --git a/file b/file")
    expect(result.stdout.toString()).toContain("+candidate change")
    expect(result.stdout.toString()).toContain("scratch")
    expect(await readFile(path.join(f.snapshot, "HEAD"), "utf8")).toBe(before)
    expect(await hashes(f.snapshot)).toEqual(snapshotHashes)
    expect(await hashes(path.join(f.workspace, ".git"))).toEqual(metadataHashes)
  }
  expect(await readFile(path.join(f.workspace, "file"), "utf8")).toBe("changed")
})

test("linked pointer and absent optional snapshot never expose live common Git or host fallback", async () => {
  await using f = await fixture()
  const common = path.join(f.dir.path, "common")
  await rename(path.join(f.workspace, ".git"), common)
  const pointer = `gitdir: ${common}\n`
  await writeFile(path.join(f.workspace, ".git"), pointer)
  const before = await hashes(common)
  for (const snapshot of [f.snapshot, undefined]) {
    await using handle = await ManagedLinux.prepare({
      workspace: f.workspace,
      ...(snapshot ? { git: { directory: f.workspace, snapshot } } : {}),
      timeoutMs: 20_000,
      argv: [
        "/usr/bin/bash",
        "-c",
        `set -eu
if printf unsafe > /work/.git 2>/dev/null; then exit 77; fi
if rm /work/.git 2>/dev/null; then exit 78; fi
test ! -e ${JSON.stringify(common)}
${snapshot ? "git status --porcelain; git diff; git log -1; git merge-base --is-ancestor HEAD HEAD" : "if git status 2>/dev/null; then exit 79; fi"}
`,
      ],
    })
    expect(await handle.start()).toMatchObject({ cleanup: "confirmed", termination: { kind: "exit", exitCode: 0 } })
    expect(await readFile(path.join(f.workspace, ".git"), "utf8")).toBe(pointer)
    expect(await hashes(common)).toEqual(before)
  }
})

test("snapshot replacement after nonexecuting prepare refuses start before user code", async () => {
  await using f = await fixture()
  await using handle = await ManagedLinux.prepare({
    workspace: f.workspace,
    git: { directory: f.workspace, snapshot: f.snapshot },
    argv: ["/usr/bin/bash", "-c", "touch /work/ran"],
    timeoutMs: 20_000,
  })
  await writeFile(path.join(f.snapshot, "config"), "[core]\nhooksPath=/private\n")
  expect(await handle.start()).toMatchObject({
    reason: "setup-failed",
    cleanup: "confirmed",
    termination: { kind: "unreported" },
  })
  expect(await Bun.file(path.join(f.workspace, "ran")).exists()).toBe(false)
})

for (const kind of ["directory", "file", "symlink"] as const) {
  test(`nested ${kind} Git metadata is refused during nonexecuting preparation`, async () => {
    await using f = await fixture()
    const metadataHashes = await hashes(path.join(f.workspace, ".git"))
    const snapshotHashes = await hashes(f.snapshot)
    await nestedMetadata(f.workspace, f.snapshot, kind)
    const accepted = await ManagedLinux.prepare({
      workspace: f.workspace,
      git: { directory: f.workspace, snapshot: f.snapshot },
      argv: ["/usr/bin/bash", "-c", "printf unsafe > /work/nested/.git/HEAD; touch /work/ran"],
      timeoutMs: 20_000,
    }).then(
      async (handle) => {
        await handle[Symbol.asyncDispose]()
        return true
      },
      () => false,
    )
    expect(accepted).toBe(false)
    expect(await Bun.file(path.join(f.workspace, "ran")).exists()).toBe(false)
    expect(await hashes(path.join(f.workspace, ".git"))).toEqual(metadataHashes)
    expect(await hashes(f.snapshot)).toEqual(snapshotHashes)
  })

  test(`nested ${kind} Git metadata added after prepare refuses start before user code`, async () => {
    expect(managedCapability.available).toBe(true)
    await using f = await fixture()
    const metadataHashes = await hashes(path.join(f.workspace, ".git"))
    const snapshotHashes = await hashes(f.snapshot)
    await using handle = await ManagedLinux.prepare({
      workspace: f.workspace,
      git: { directory: f.workspace, snapshot: f.snapshot },
      argv: ["/usr/bin/bash", "-c", "printf unsafe > /work/nested/.git/HEAD; touch /work/ran"],
      timeoutMs: 20_000,
    })
    await nestedMetadata(f.workspace, f.snapshot, kind)
    expect(await handle.start()).toMatchObject({
      reason: "setup-failed",
      cleanup: "confirmed",
      termination: { kind: "unreported" },
    })
    expect(await Bun.file(path.join(f.workspace, "ran")).exists()).toBe(false)
    expect(await hashes(path.join(f.workspace, ".git"))).toEqual(metadataHashes)
    expect(await hashes(f.snapshot)).toEqual(snapshotHashes)
  })
}

async function nestedMetadata(workspace: string, snapshot: string, kind: "directory" | "file" | "symlink") {
  const directory = path.join(workspace, "nested")
  await mkdir(directory)
  if (kind === "directory") return initRepo(directory)
  if (kind === "file") return writeFile(path.join(directory, ".git"), `gitdir: ${snapshot}\n`)
  return symlink(snapshot, path.join(directory, ".git"))
}

async function hashes(directory: string): Promise<Record<string, string>> {
  const entries = await readdir(directory, { withFileTypes: true })
  return Object.fromEntries(
    (
      await Promise.all(
        entries.map(async (entry) =>
          entry.isDirectory()
            ? Object.entries(await hashes(path.join(directory, entry.name))).map(([name, hash]) => [
                `${entry.name}/${name}`,
                hash,
              ])
            : [
                [
                  entry.name,
                  createHash("sha256")
                    .update(await readFile(path.join(directory, entry.name)))
                    .digest("hex"),
                ],
              ],
        ),
      )
    ).flat(),
  )
}
