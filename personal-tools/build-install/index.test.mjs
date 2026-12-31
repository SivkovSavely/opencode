import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"

function fixture(t, fault = "") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "f023-tmp=")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = `${root}/home`
  const bin = `${home}/.local/bin`
  const dest = `${bin}/opencode-fork`
  const tool = `${root}/personal-tools/build-install`
  const env = { HOME: home, TMPDIR: root, PATH: `${root}:/usr/bin:/bin`, NODE: process.execPath, fault }
  mkdirSync(home)
  mkdirSync(tool, { recursive: true })
  mkdirSync(`${root}/packages/cli/script`, { recursive: true })
  writeFileSync(`${root}/packages/cli/package.json`, '{"version":"9.4.1"}')
  const source = new URL("./build-and-install.sh", import.meta.url)
  assert.ok(existsSync(source), "missing build-and-install.sh")
  copyFileSync(source, `${tool}/build-and-install.sh`)

  function stub(name, body) {
    writeFileSync(`${root}/${name}`, `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o755 })
  }
  stub("node", "exit 127")
  stub("git", `[[ -z \${GIT_DIR+x} && -z \${GIT_WORK_TREE+x} && -z \${GIT_COMMON_DIR+x} ]]
[[ "$*" == "-C \${0%/*} --git-dir=.git rev-parse --short=8 HEAD" ]]
echo a123bc45f`)
  stub("bun", `echo "$*" >> "\${HOME%/*}/calls"
if [[ $1 == -e ]]; then
  exec "$NODE" -p 'require(process.argv[1]).version' "$3"
fi
[[ "$*" == "run --no-install $TMPDIR/packages/cli/script/build.ts --single --skip-install --skip-web-ui --outdir=$TMPDIR/"* ]]
[[ $OPENCODE_CHANNEL:$OPENCODE_TARGET:$OPENCODE_VERSION == local:linux-x64:9.4.1+a123bc45 ]]
out=\${7#--outdir=}
if [[ -d $out ]]; then rmdir "$out"; fi
mkdir -p "$out/cli-linux-x64/bin"
artifact="$out/cli-linux-x64/bin/opencode"
echo "$artifact" > "$TMPDIR/path"
cp "$TMPDIR/candidate" "$artifact"
if [[ $fault == permissions ]]; then chmod 600 "$artifact"; fi`)
  stub("candidate", `[[ $* == --version ]]
artifact=$(realpath -- "$0")
printf '%s\\n' "\${CALLER_SECRET+set}" "\${OPENCODE_DB+set}" "$PATH" "$(pwd -P)" "$HOME" \
  "\${TMPDIR-}" "\${XDG_CONFIG_HOME-}" "\${XDG_DATA_HOME-}" "\${XDG_CACHE_HOME-}" \
  "\${XDG_STATE_HOME-}" "\${XDG_RUNTIME_DIR-}" > "\${artifact%/opencode-build.*/out/cli-linux-x64/bin/opencode}/probed"
echo 'opencode v9.4.1${fault === "version" ? "" : "+a123bc45"}'`)
  stub("file", `case $fault in
  architecture) echo 'ELF 64-bit LSB executable, ARM aarch64' ;;
  format) echo 'Mach-O 64-bit executable x86-64' ;;
  *) echo 'ELF 64-bit LSB pie executable, x86-64, version 1' ;;
esac`)
  if (fault === "rename") stub("mv", "exit 1")
  if (fault === "bytes" || fault === "mode") {
    stub("install", `/usr/bin/install "$@"
if [[ $fault == bytes ]]; then echo corrupt >> "$4"; else chmod 600 "$4"; fi`)
  }
  function run(...args) {
    const result = spawnSync(`${tool}/build-and-install.sh`, args, { cwd: home, env, encoding: "utf8" })
    assert.ifError(result.error)
    return result
  }
  return { root, home, bin, dest, env, run }
}

test("version probe excludes caller secrets, database, home and cwd", (t) => {
  const f = fixture(t)
  f.env.CALLER_SECRET = "synthetic"
  f.env.OPENCODE_DB = `${f.home}/caller.db`
  const result = f.run("--build-only")
  assert.equal(result.status, 0, result.stderr)
  const [secret, db, path, ...dirs] = readFileSync(`${f.root}/probed`, "utf8").trimEnd().split("\n")
  assert.deepEqual([secret, db, path], ["", "", "/usr/bin:/bin"])
  const workspace = readFileSync(`${f.root}/path`, "utf8").split("/out/cli-linux-x64/")[0]
  assert.equal(dirs.length, 8)
  for (const dir of dirs) assert.ok(realpathSync(dir).startsWith(`${workspace}/`), dir)
})

test("fixtures use the configured temporary parent", (t) => {
  assert.equal(dirname(fixture(t).root), realpathSync(tmpdir()))
})

for (const kind of ["direct", "nested", "symlink"]) {
  test(`rejects ${kind} installation TMPDIR before creating files`, (t) => {
    const f = fixture(t)
    const nested = `${f.bin}/tmp`
    mkdirSync(nested, { recursive: true })
    symlinkSync(nested, `${f.root}/alias`)
    f.env.TMPDIR = { direct: f.bin, nested, symlink: `${f.root}/alias` }[kind]
    const result = f.run("--build-only")
    assert.equal(result.status, 1)
    assert.deepEqual(readdirSync(f.bin), ["tmp"])
    assert.deepEqual(readdirSync(nested), [])
    assert.match(result.stderr, /TMPDIR/)
  })
}

test("requires exactly one explicit mode before calling Bun", (t) => {
  const f = fixture(t)
  for (const args of [[], ["--unknown"], ["--build-only", "--install"]]) {
    assert.equal(f.run(...args).status, 2)
  }
  assert.ok(!existsSync(`${f.root}/calls`))
})

test("headless builds use fresh output, verify and retain the artifact without installation", (t) => {
  const f = fixture(t)
  const paths = new Set()
  for (let i = 0; i < 2; i++) {
    const result = f.run("--build-only")
    assert.equal(result.status, 0, result.stderr)
    const path = readFileSync(`${f.root}/path`, "utf8").trim()
    const parent = resolve(path, "../../../..")
    assert.equal(dirname(parent), f.root)
    assert.equal(statSync(parent).mode & 0o777, 0o700)
    assert.ok(result.stdout.includes(path))
    paths.add(path)
  }
  assert.equal(paths.size, 2)
  for (const path of paths) assert.ok(existsSync(path))
  assert.ok(existsSync(`${f.root}/probed`))
  assert.deepEqual(readdirSync(f.home), [])
})

test("version uses the build checkout despite inherited Git overrides", (t) => {
  const f = fixture(t)
  Object.assign(f.env, { GIT_DIR: "/wrong", GIT_WORK_TREE: "/wrong", GIT_COMMON_DIR: "/wrong" })
  const result = f.run("--build-only")
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /9\.4\.1\+a123bc45/)
})

test("install refuses a missing destination directory", (t) => {
  const f = fixture(t)
  assert.equal(f.run("--install").status, 1)
  assert.ok(!existsSync(f.bin))
})

for (const fault of ["architecture", "format", "permissions", "version", "bytes", "mode", "rename"]) {
  test(`${fault} failure preserves original file and leaves no stage`, (t) => {
    const f = fixture(t, fault)
    mkdirSync(f.bin, { recursive: true })
    writeFileSync(f.dest, "old", { mode: 0o600 })
    const before = statSync(f.dest)
    assert.equal(f.run("--install").status, 1)
    assert.equal(existsSync(`${f.root}/probed`), !["architecture", "format", "permissions"].includes(fault))
    assert.equal(statSync(f.dest).ino, before.ino)
    assert.equal(statSync(f.dest).mode, before.mode)
    assert.equal(readFileSync(f.dest, "utf8"), "old")
    assert.deepEqual(readdirSync(f.bin), ["opencode-fork"])
  })
}

test("a closed progress pipe cannot turn a published install into a failure", (t) => {
  const f = fixture(t)
  mkdirSync(f.bin, { recursive: true })
  const result = spawnSync("/bin/bash", ["-o", "pipefail", "-c",
    '"$TMPDIR/personal-tools/build-install/build-and-install.sh" --install | head -n 1'],
    { cwd: f.home, env: f.env, encoding: "utf8" })
  assert.deepEqual(readFileSync(f.dest), readFileSync(`${f.root}/candidate`))
  assert.equal(result.status, 0, result.stderr)
})

test("replacement publishes verified bytes at 755 while the old image runs", (t) => {
  const f = fixture(t)
  mkdirSync(f.bin, { recursive: true })
  copyFileSync("/usr/bin/sleep", f.dest)
  const old = statSync(f.dest).ino
  const child = spawn(f.dest, ["60"], { cwd: f.home, env: f.env })
  t.after(() => child.kill())
  const result = f.run("--install")
  assert.equal(result.status, 0, result.stderr)
  assert.equal(statSync(`/proc/${child.pid}/exe`).ino, old)
  assert.notEqual(statSync(f.dest).ino, old)
  assert.equal(statSync(f.dest).mode & 0o7777, 0o755)
  assert.deepEqual(readFileSync(f.dest), readFileSync(`${f.root}/candidate`))
})
