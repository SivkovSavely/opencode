import { createHash } from "node:crypto"
import { constants, rmSync } from "node:fs"
import { access, mkdtemp, readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { NativeArch } from "../../../script/native-arch"

export type OpencodePtyAsset = {
  readonly source: string
  readonly version: string
  readonly sha256: string
}

export type OpencodePtyMode = "checkout" | "portable" | "published"

type Target = {
  readonly platform: string
  readonly arch: string
  readonly libc?: "glibc" | "musl"
}

const core = createRequire(path.resolve(import.meta.dirname, "../../core/package.json"))
const daemon = path.resolve(import.meta.dirname, "../../process-daemon")
const checkout = new Map<"checkout" | "portable", Promise<OpencodePtyAsset>>()
const glibcMinor = 30
const glibcBaseline = `2.${glibcMinor}`

export function opencodePtyMode(args: readonly string[]): OpencodePtyMode {
  if (args.includes("--portable-pty")) {
    if (args.includes("--published-pty")) throw new Error("--portable-pty and --published-pty cannot be combined")
    return "portable"
  }
  return args.includes("--published-pty") ? "published" : "checkout"
}

export async function resolveOpencodePty(
  target: Target,
  mode: OpencodePtyMode = "checkout",
): Promise<OpencodePtyAsset | undefined> {
  if (target.platform !== "darwin" && target.platform !== "linux" && target.platform !== "win32") return undefined
  if (target.arch !== "arm64" && target.arch !== "x64") return undefined
  if (mode !== "published" && target.platform === "linux" && target.arch === "x64" && target.libc !== "musl") {
    if (process.platform !== "linux" || process.arch !== "x64") {
      throw new Error(
        "The fork's Linux x64 glibc daemon must be built on a Linux x64 host; use --published-pty for the published cross-build",
      )
    }
    const pending = checkout.get(mode)
    if (pending) return pending
    const building = buildCheckoutDaemon(mode === "portable")
    checkout.set(mode, building)
    return building
  }

  const suffix = [target.platform, target.arch, target.platform === "linux" ? (target.libc ?? "glibc") : undefined]
    .filter(Boolean)
    .map((value) => (value === "glibc" ? "gnu" : value))
    .join("-")
  const name = `@opencode/pty-${suffix}`
  // OPENCODE_PTY_BIN is a runtime override, not a build input. In particular, never bypass signing with it.
  const signedRoot = process.env.OPENCODE_SIGNED_HELPERS_DIR
  const signed =
    signedRoot && target.platform === "win32"
      ? path.resolve(signedRoot, "opencode-pty", `win32-${target.arch}`, "opencode-pty.exe")
      : undefined
  if (signed && !(await Bun.file(signed).exists())) {
    throw new Error(`Missing signed opencode-pty helper for win32-${target.arch}: ${signed}`)
  }
  const pty = createRequire(core.resolve("@opencode/pty/package.json"))
  const source = signed ?? pty.resolve(`${name}/bin/${target.platform === "win32" ? "opencode-pty.exe" : "opencode-pty"}`)
  const manifest: unknown = JSON.parse(await readFile(pty.resolve(`${name}/package.json`), "utf8"))
  if (!manifest || typeof manifest !== "object" || !("version" in manifest) || typeof manifest.version !== "string")
    throw new Error(`Invalid package metadata for ${name}`)

  console.warn(
    `Using published ${name}@${manifest.version}; persistent shell capture requires daemon feature pipe-drain`,
  )
  return asset(source, manifest.version)
}

async function buildCheckoutDaemon(portable: boolean) {
  const zig = Bun.which("zig")
  const cargo = Bun.which("cargo")
  if (!cargo || !zig || Bun.spawnSync([zig, "version"]).stdout.toString().trim() !== "0.16.0") {
    throw new Error("Building the checkout opencode-pty requires Cargo (Rust 1.90.0) and Zig 0.16.0 on PATH")
  }
  const readelf = portable ? Bun.which("readelf") : undefined
  if (portable && (!Bun.which("cargo-zigbuild") || !readelf)) {
    throw new Error("--portable-pty requires cargo-zigbuild and readelf to build and verify the glibc baseline")
  }
  const target = "x86_64-unknown-linux-gnu"
  const buildTarget = portable ? `${target}.${glibcBaseline}` : target
  const build = await mkdtemp(path.join(os.tmpdir(), "opencode-pty-build-"))
  process.once("exit", () => rmSync(build, { recursive: true, force: true }))
  console.log(`Building checkout opencode-pty for ${buildTarget}`)
  const child = Bun.spawn(
    [cargo, portable ? "zigbuild" : "build", "--locked", "--release", "--target", buildTarget, "--bin", "opencode-pty"],
    {
      cwd: daemon,
      env: { ...process.env, CARGO_TARGET_DIR: build, OPENCODE_ZIG_CPU: "baseline" },
      stdout: "inherit",
      stderr: "inherit",
    },
  )
  if ((await child.exited) !== 0) throw new Error("Could not build checkout opencode-pty")
  const source = path.join(build, target, "release", "opencode-pty")
  await access(source, constants.X_OK)
  await NativeArch.verify(source, "x64")
  if (readelf) {
    const result = Bun.spawnSync([readelf, "--version-info", "--wide", source], {
      env: { ...process.env, LC_ALL: "C" },
      stderr: "inherit",
    })
    const versions = [...result.stdout.toString().matchAll(/\bName: (GLIBC_\S+)/g)].map((match) => match[1])
    if (result.exitCode !== 0 || !versions.length) throw new Error("Could not verify opencode-pty glibc requirements")
    const incompatible = versions.find((name) => {
      const match = /^GLIBC_2\.(\d+)(?:\.(\d+))?$/.exec(name)
      if (!match) return true
      const minor = Number(match[1])
      return minor > glibcMinor || (minor === glibcMinor && Number(match[2] ?? 0) > 0)
    })
    if (incompatible)
      throw new Error(`opencode-pty requires ${incompatible}, above the glibc ${glibcBaseline} baseline`)
    console.log(`Checked opencode-pty symbol requirements against glibc ${glibcBaseline}`)
  }
  const built = await asset(source, "local")
  console.log(`Using checkout opencode-pty (SHA-256 ${built.sha256})`)
  return built
}

async function asset(source: string, version: string): Promise<OpencodePtyAsset> {
  return {
    source,
    version,
    sha256: createHash("sha256")
      .update(await readFile(source))
      .digest("hex"),
  }
}
