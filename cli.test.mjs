import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url))

async function run(args, env = process.env) {
  const executable = process.env.AGENT_CONTEXT_DIFF_TEST_CODEX
  const command = executable ? [cli, ...args, "--codex", executable] : [cli, ...args]
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [...command, "--json"], { env, timeout: 60_000 }, (error, stdout, stderr) => {
      if (error && error.code !== 2) return reject(new Error(stderr || error.message))
      try {
        resolve({ status: error?.code ?? 0, report: JSON.parse(stdout) })
      } catch (parseError) {
        reject(parseError)
      }
    })
  })
}

async function fixture(t) {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(join(temp, "context-diff-native-"))
  assert.equal(dirname(root), temp)
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return root
}

test("native startup comparison finds nested overrides and required text cut by a byte limit", async (t) => {
  const root = await fixture(t)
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

test("explains an empty project override and verifies the same rule loads with it removed", async (t) => {
  const root = await fixture(t)
  execFileSync("git", ["init", "-q"], { cwd: root })
  const rule = "Run the workspace smoke test."
  const override = join(root, "AGENTS.override.md")
  await writeFile(join(root, "AGENTS.md"), rule + "\n")
  const args = ["explain", rule, "--from", root]

  for (const content of ["", " \r\n\t"]) {
    await writeFile(override, content)
    const blocked = await run(args)
    assert.equal(blocked.status, 2)
    assert.deepEqual(blocked.report.findings, [{
      path: "AGENTS.md", line: 1, reason: "empty-override", by: "AGENTS.override.md",
    }])
  }

  const zero = await run([...args, "--max-bytes", "0"])
  assert.equal(zero.report.findings[0].reason, "zero-budget")
  await unlink(override)
  const visible = await run(args)
  assert.equal(visible.status, 0)
  assert.equal(visible.report.findings[0].reason, "visible")
})

test("compares the actual configuration without counting or printing global instructions", async (t) => {
  const root = await fixture(t)
  const project = join(root, "project")
  const home = join(root, "codex-home")
  await Promise.all([mkdir(project), mkdir(home)])
  execFileSync("git", ["init", "-q"], { cwd: project })
  const rule = "Run the API smoke test."
  const globalMarker = "PRIVATE_GLOBAL_INSTRUCTION"
  await Promise.all([
    writeFile(join(project, "AGENTS.md"), "Use API instructions.\n" + rule + "\n"),
    writeFile(join(home, "config.toml"), "project_doc_max_bytes = 28\n"),
    writeFile(join(home, "AGENTS.md"), globalMarker + "\n\n--- project-doc ---\n\n" + rule + "\r\n"),
  ])
  const env = { ...process.env, CODEX_HOME: home }

  const { status, report } = await run(["config-diff", rule, "--from", project], env)
  assert.equal(status, 2)
  assert.equal(report.preview, "codex-config-diff")
  assert.equal(report.left.requiredPresent, true)
  assert.equal(report.right.requiredPresent, false)
  assert.equal(report.right.files[0].status, "partial")
  assert.equal(report.right.files[0].loadedBytes, 28)
  assert.equal(report.right.unattributedBytes, 0)
  assert.equal(JSON.stringify(report).includes(globalMarker), false)
  assert.deepEqual(report.changes, [{ path: "AGENTS.md", change: "changed" }])

  const explanation = await run(["explain", rule, "--from", project, "--current-config"], env)
  assert.equal(explanation.status, 2)
  assert.equal(explanation.report.preview, "codex-current-config")
  assert.equal(explanation.report.findings[0].reason, "truncated")

  const zero = await run(["config-diff", rule, "--from", project, "--max-bytes", "0"], env)
  assert.equal(zero.status, 2)
  assert.equal(zero.report.right.projectBytes, 0)
  assert.equal(zero.report.right.requiredPresent, false)
})

test("the current preview reports text loaded via a custom project root marker", async (t) => {
  const root = await fixture(t)
  const project = join(root, "project")
  const child = join(project, "api")
  const home = join(root, "codex-home")
  await Promise.all([mkdir(child, { recursive: true }), mkdir(home)])
  const rule = "Run the parent directory check."
  await Promise.all([
    writeFile(join(project, ".codex-root"), ""),
    writeFile(join(project, "AGENTS.md"), rule + "\n\n--- project-doc ---\n\n"),
    writeFile(join(home, "config.toml"), 'project_root_markers = [".git", ".codex-root"]\n'),
  ])
  const { status, report } = await run(["config-diff", rule, "--from", child], { ...process.env, CODEX_HOME: home })
  assert.equal(status, 0)
  assert.equal(report.left.requiredPresent, false)
  assert.equal(report.right.requiredPresent, true)
  assert.ok(report.right.unattributedBytes > 0)
})
