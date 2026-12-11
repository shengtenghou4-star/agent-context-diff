import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url))

async function run(args) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [cli, ...args, "--json"], { timeout: 60_000 }, (error, stdout, stderr) => {
      if (error && error.code !== 2) return reject(new Error(stderr || error.message))
      try {
        resolve({ status: error?.code ?? 0, report: JSON.parse(stdout) })
      } catch (parseError) {
        reject(parseError)
      }
    })
  })
}

test("native startup comparison finds nested overrides and required text cut by a byte limit", async (t) => {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(join(temp, "context-diff-native-"))
  assert.equal(dirname(root), temp)
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  execFileSync("git", ["init", "-q"], { cwd: root })
  const child = join(root, "packages", "api")
  await mkdir(child, { recursive: true })
  await writeFile(join(root, "AGENTS.md"), "Use shared checks.\r\n")
  await writeFile(join(child, "AGENTS.md"), "Run the superseded test.\n")
  await writeFile(join(child, "AGENTS.override.md"), "Use API instructions.\nRun the API smoke test.\n")
  const file = join(child, "handler.ts")
  await writeFile(file, "")

  const required = ["--require", "Run the API smoke test."]
  const full = await run([root, file, ...required])
  assert.equal(full.status, 0)
  assert.equal(full.report.left.requiredPresent, false)
  assert.equal(full.report.right.requiredPresent, true)
  assert.deepEqual(full.report.changes, [{ path: "packages/api/AGENTS.override.md", change: "added" }])
  assert.equal(full.report.right.unattributedBytes, 0)
  assert.equal(full.report.right.files.find(({ path }) => path === "packages/api/AGENTS.md").status, "absent")

  const limited = await run([root, file, ...required, "--max-bytes", "35"])
  assert.equal(limited.status, 2)
  assert.equal(limited.report.right.requiredPresent, false)
  assert.equal(limited.report.right.files.find(({ path }) => path.endsWith("AGENTS.override.md")).status, "partial")

  const explanation = await run(["explain", required[1], "--from", root])
  assert.equal(explanation.status, 2)
  assert.deepEqual(explanation.report.findings, [{
    path: "packages/api/AGENTS.override.md", line: 2, reason: "other-directory", directory: "packages/api",
  }])

  const visible = await run(["explain", required[1], "--from", child])
  assert.equal(visible.status, 0)
  assert.equal(visible.report.findings[0].reason, "visible")

  const shadowed = await run(["explain", "Run the superseded test.", "--from", child])
  assert.equal(shadowed.status, 2)
  assert.deepEqual(shadowed.report.findings, [{
    path: "packages/api/AGENTS.md", line: 1, reason: "overridden", by: "packages/api/AGENTS.override.md",
  }])

  const truncated = await run(["explain", required[1], "--from", child, "--max-bytes", "35"])
  assert.equal(truncated.status, 2)
  assert.equal(truncated.report.findings[0].reason, "truncated")

  const exhausted = await run(["explain", required[1], "--from", child, "--max-bytes", "20"])
  assert.equal(exhausted.status, 2)
  assert.equal(exhausted.report.findings[0].reason, "budget-exhausted")
})
