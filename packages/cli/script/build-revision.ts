import { spawnSync } from "node:child_process"

export function buildRevision(root: string) {
  const result = spawnSync("git", ["--git-dir=.git", "rev-parse", "--verify", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  })
  if (result.status !== 0) return ""
  const head = result.stdout.trim()
  return /^[0-9a-f]{40}$/i.test(head) ? head : ""
}
