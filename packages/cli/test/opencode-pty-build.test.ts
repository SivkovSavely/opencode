import { createHash } from "node:crypto"
import { expect, test } from "bun:test"
import { chmod, mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { isolatedEnv } from "./fixture/environment"

const linuxX64 = process.platform === "linux" && process.arch === "x64"

test.skipIf(!linuxX64)("default fork resolver reuses one checkout daemon for Bun and Node", async () => {
  const result = await resolve("checkout")
  expect(result.stderr).toBe("")
  expect(result.code).toBe(0)
  expect(result.assets.version).toBe("local")
  expect(result.assets.sha256).toBe(
    createHash("sha256")
      .update(await readFile("/usr/bin/true"))
      .digest("hex"),
  )
  expect(result.nodeSource).toBe(result.assets.source)
  expect(result.cargo).toBe("x86_64-unknown-linux-gnu\n")
})

test.skipIf(!linuxX64)("checkout daemon build errors are not replaced with the published binary", async () => {
  const result = await resolve("fail")
  expect(result.code).not.toBe(0)
  expect(result.stderr).toContain("fixture cargo failed")
  expect(result.cargo).toBe("x86_64-unknown-linux-gnu\n")
})

test.skipIf(!linuxX64)("published mode keeps the platform package without using Cargo", async () => {
  const result = await resolve("published")
  expect(result.code).toBe(0)
  expect(result.stderr).toContain("published")
  expect(result.assets.source).toContain("@opencode/pty-linux-x64-gnu")
  expect(result.cargo).toBe("")
})

test.skipIf(!linuxX64)("portable mode builds the checkout daemon against glibc 2.30", async () => {
  const result = await resolve("portable")
  expect(result.stderr).toBe("")
  expect(result.code).toBe(0)
  expect(result.assets.version).toBe("local")
  expect(result.nodeSource).toBe(result.assets.source)
  expect(result.cargo).toBe("x86_64-unknown-linux-gnu.2.30\n")
})

test.skipIf(!linuxX64)("portable mode rejects a linked daemon newer than its glibc budget", async () => {
  const result = await resolve("too-new")
  expect(result.code).not.toBe(0)
  expect(result.stderr).toContain("GLIBC_2.34")
  expect(result.cargo).toBe("x86_64-unknown-linux-gnu.2.30\n")
})

async function resolve(mode: "checkout" | "fail" | "published" | "portable" | "too-new") {
  await using root = await tmpdir()
  const tools = path.join(root.path, "tools")
  await mkdir(tools)
  await Bun.write(path.join(tools, "zig"), "#!/bin/sh\necho 0.16.0\n")
  await Bun.write(path.join(tools, "cargo-zigbuild"), "#!/bin/sh\nexit 1\n")
  await Bun.write(
    path.join(tools, "cargo"),
    `#!/bin/sh
set -eu
test "$PWD" = "$FIXTURE_DAEMON_DIR"
case "$FIXTURE_MODE" in
  portable|too-new) test "$*" = 'zigbuild --locked --release --target x86_64-unknown-linux-gnu.2.30 --bin opencode-pty' ;;
  *) test "$*" = 'build --locked --release --target x86_64-unknown-linux-gnu --bin opencode-pty' ;;
esac
printf '%s\n' "$5" >> "$HOME/cargo"
if [ "$FIXTURE_MODE" = fail ]; then echo 'fixture cargo failed' >&2; exit 27; fi
mkdir -p "$CARGO_TARGET_DIR/x86_64-unknown-linux-gnu/release"
cp /usr/bin/true "$CARGO_TARGET_DIR/x86_64-unknown-linux-gnu/release/opencode-pty"
`,
  )
  await Bun.write(
    path.join(tools, "readelf"),
    `#!/bin/sh
echo '  0x0010: Name: GLIBC_2.2.5  Flags: none  Version: 2'
echo '  0x0020: Name: GLIBC_2.30   Flags: none  Version: 3'
if [ "$FIXTURE_MODE" = too-new ]; then echo '  0x0030: Name: GLIBC_2.34   Flags: none  Version: 4'; fi
`,
  )
  await Promise.all(["cargo", "zig", "readelf", "cargo-zigbuild"].map((name) => chmod(path.join(tools, name), 0o755)))
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { opencodePtyMode, resolveOpencodePty } = await import('./script/opencode-pty.ts')
const target = { platform: 'linux', arch: 'x64', libc: 'glibc' }
const published = process.env.FIXTURE_MODE === 'published'
const mode = opencodePtyMode(published ? ['--published-pty'] : ['portable', 'too-new'].includes(process.env.FIXTURE_MODE) ? ['--portable-pty'] : [])
const assets = await resolveOpencodePty(target, mode)
const node = new Map()
if (!published && process.env.FIXTURE_MODE !== 'fail') {
  const { collectNodeAssets } = await import('./script/node-assets.ts')
  const { nodeTarget } = await import('./src/node/target.ts')
  for (const asset of await collectNodeAssets(nodeTarget('linux', 'x64'), mode, process.execPath)) node.set(asset.key, asset.source)
}
console.log(JSON.stringify({ assets, nodeSource: node.get('opencode-pty/opencode-pty') }))`,
    ],
    {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: isolatedEnv(root.path, {
        PATH: `${tools}:/usr/bin:/bin`,
        TMPDIR: root.path,
        FIXTURE_DAEMON_DIR: path.resolve(import.meta.dirname, "../../process-daemon"),
        FIXTURE_MODE: mode,
        OPENCODE_PTY_BIN: path.join(root.path, "not-a-build-input"),
      }),
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  const cargo = Bun.file(path.join(root.path, "cargo"))
  return {
    ...(code === 0 ? JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") : {}),
    code,
    stderr,
    cargo: (await cargo.exists()) ? await cargo.text() : "",
  }
}
