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
  const command = executable && args[0] !== "handoff" && !args.includes("--codex") ? [cli, ...args, "--codex", executable] : [cli, ...args]
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [...command, "--json"], { env, timeout: 60_000 }, (error, stdout, stderr) => {
      if (error && error.code !== 2 && !(error.code === 1 && stdout)) return reject(new Error(stderr || error.message))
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

test("a custom root marker and fallback filename resolve to the exact file and line", async (t) => {
  const root = await fixture(t)
  const project = join(root, "project")
  const child = join(project, "api")
  const home = join(root, "codex-home")
  await Promise.all([mkdir(child, { recursive: true }), mkdir(home)])
  await mkdir(join(project, "config"))
  const rule = "Run the parent directory check."
  await Promise.all([
    writeFile(join(project, "config", ".codex-root"), ""),
    writeFile(join(project, "TEAM_GUIDE.md"), "API guide.\n" + rule + "\n\n--- project-doc ---\n\n"),
    writeFile(join(home, "config.toml"),
      'project_root_markers = [".git", "config/.codex-root"]\nproject_doc_fallback_filenames = ["TEAM_GUIDE.md"]\n'),
  ])
  const env = { ...process.env, CODEX_HOME: home }
  const { status, report } = await run(["config-diff", rule, "--from", child], env)
  assert.equal(status, 0)
  assert.equal(report.left.requiredPresent, false)
  assert.equal(report.left.projectRoot, "api")
  assert.equal(report.right.projectRoot, ".")
  assert.equal(report.right.requiredPresent, true)
  assert.equal(report.right.unattributedBytes, 0)
  assert.deepEqual(report.changes, [{ path: "TEAM_GUIDE.md", change: "added" }])
  const explained = await run(["explain", rule, "--from", child, "--current-config"], env)
  assert.deepEqual(explained.report.findings, [{ path: "TEAM_GUIDE.md", line: 2, reason: "visible" }])
})

test("a trusted repository configuration overrides user fallback filenames and budget", async (t) => {
  const root = await fixture(t)
  const project = join(root, "project")
  const child = join(project, "api")
  const projectConfig = join(project, ".codex")
  const home = join(root, "codex-home")
  await Promise.all([mkdir(child, { recursive: true }), mkdir(home)])
  await mkdir(projectConfig)
  execFileSync("git", ["init", "-q"], { cwd: project })
  const rule = "Run the API compatibility test."
  const topRule = "Repository-wide rule.\n"
  await Promise.all([
    writeFile(join(project, "AGENTS.md"), topRule),
    writeFile(join(child, "LOCAL_GUIDE.md"), rule + "\n"),
    writeFile(join(child, "TEAM_GUIDE.md"), "User fallback.\n"),
    writeFile(join(home, "config.toml"),
      'project_doc_fallback_filenames = ["TEAM_GUIDE.md"]\n[projects.' + JSON.stringify(project) + ']\ntrust_level = "trusted"\n'),
    writeFile(join(projectConfig, "config.toml"),
      'project_doc_fallback_filenames = ["LOCAL_GUIDE.md"]\nproject_doc_max_bytes = ' + Buffer.byteLength(topRule) + "\n"),
  ])
  const env = { ...process.env, CODEX_HOME: home }
  const args = ["explain", rule, "--from", child, "--current-config"]
  const exhausted = await run([...args, "--verify-budget"], env)
  assert.equal(exhausted.status, 2)
  assert.deepEqual(exhausted.report.findings, [{ path: "api/LOCAL_GUIDE.md", line: 1, reason: "budget-exhausted" }])
  assert.deepEqual(exhausted.report.budgetCheck, {
    status: "verified", maxBytes: Buffer.byteLength(topRule + rule), path: "api/LOCAL_GUIDE.md",
  })
  const visible = await run([...args, "--max-bytes", "1000"], env)
  assert.equal(visible.status, 0)
  assert.equal(visible.report.findings[0].reason, "visible")
})

test("a fallback blocked by AGENTS.md never receives credit for identical text loaded in a child", async (t) => {
  const root = await fixture(t)
  const project = join(root, "project")
  const child = join(project, "api")
  const home = join(root, "codex-home")
  await Promise.all([mkdir(child, { recursive: true }), mkdir(home)])
  execFileSync("git", ["init", "-q"], { cwd: project })
  const rule = "Run the shared API check.\n"
  await Promise.all([
    writeFile(join(project, "AGENTS.md"), "Root instruction.\n"),
    writeFile(join(project, "TEAM_GUIDE.md"), rule),
    writeFile(join(child, "AGENTS.md"), rule),
    writeFile(join(home, "config.toml"), 'project_doc_fallback_filenames = ["TEAM_GUIDE.md"]\n'),
  ])
  const env = { ...process.env, CODEX_HOME: home }
  const marker = await run(["explain", rule.trim(), "--from", child, "--current-config"], env)
  assert.deepEqual(marker.report.findings, [
    { path: "TEAM_GUIDE.md", line: 1, reason: "overridden", by: "AGENTS.md" },
    { path: "api/AGENTS.md", line: 1, reason: "visible" },
  ])
})

test("audit accounts for UTF-8 truncation, empty overrides, and a shared byte budget", async (t) => {
  const root = await fixture(t)
  const middle = join(root, "packages")
  const child = join(middle, "api")
  const home = join(root, "codex-home")
  await Promise.all([mkdir(child, { recursive: true }), mkdir(home)])
  execFileSync("git", ["init", "-q"], { cwd: root })
  const rule = "执行测试。\n命令 `[api]`"
  const instruction = rule.replaceAll("\n", "\r\n") + "\r\n"
  await Promise.all([
    writeFile(join(root, "AGENTS.md"), instruction),
    writeFile(join(middle, "AGENTS.override.md"), " \n"),
    writeFile(join(middle, "AGENTS.md"), "Superseded package guard.\n"),
    writeFile(join(child, "AGENTS.md"), "API test.\n"),
    writeFile(join(home, "config.toml"), "project_doc_max_bytes = 4\n"),
  ])
  const env = { ...process.env, CODEX_HOME: home }
  const args = ["--from", child, "--current-config"]
  const { status, report } = await run(["audit", ...args], env)
  assert.equal(status, 0)
  assert.equal(report.directory, "packages/api")
  assert.equal(report.budget, 4)
  assert.equal(report.loadedDocumentBytes, 4)
  assert.equal(report.unattributedBytes, 0)
  assert.deepEqual(report.files.map(({ path, status, reason, loadedBytes }) => [path, status, reason, loadedBytes]), [
    ["AGENTS.md", "partial", undefined, 4],
    ["packages/AGENTS.override.md", "absent", "empty", 0],
    ["packages/AGENTS.md", "absent", "shadowed", 0],
    ["packages/api/AGENTS.md", "absent", "budget-exhausted", 0],
  ])
  assert.equal(JSON.stringify(report).includes(rule), false)

  const explained = await run(["explain", rule, ...args, "--verify-budget"], env)
  assert.equal(explained.status, 2)
  assert.deepEqual(explained.report.findings, [{
    path: "AGENTS.md", line: 1, reason: "truncated", loadedBytes: 4, fileBytes: Buffer.byteLength(instruction),
  }])
  assert.deepEqual(explained.report.budgetCheck, {
    status: "verified", maxBytes: Buffer.byteLength(instruction.slice(0, -2)), path: "AGENTS.md",
  })
})

test("audit reports when only whitespace fits and verifies the next file still loads", async (t) => {
  const root = await fixture(t)
  const child = join(root, "api")
  await mkdir(child)
  execFileSync("git", ["init", "-q"], { cwd: root })
  await Promise.all([
    writeFile(join(root, "AGENTS.md"), "\r\n  Run root tests.\n"),
    writeFile(join(child, "AGENTS.md"), "yes\n"),
  ])
  const { status, report } = await run(["audit", "--from", child, "--max-bytes", "4"])
  assert.equal(status, 0)
  assert.equal(report.unattributedBytes, 0)
  assert.equal(report.loadedDocumentBytes, 4)
  assert.equal(report.files[0].reason, "blank-prefix")
  assert.equal(report.files[1].status, "full")
})

test("an explicit untrusted project is distinguished from a byte limit and a cwd decision takes precedence", async (t) => {
  const root = await fixture(t)
  const project = join(root, "project")
  const child = join(project, "api")
  const home = join(root, "codex-home")
  await Promise.all([mkdir(child, { recursive: true }), mkdir(home)])
  execFileSync("git", ["init", "-q"], { cwd: project })
  const rule = "Run the API contract tests."
  const config = join(home, "config.toml")
  const rootSetting = `[projects.${JSON.stringify(project)}]\ntrust_level = "untrusted"\n`
  await Promise.all([
    writeFile(join(project, "AGENTS.md"), rule + "\n"),
    writeFile(config, rootSetting),
  ])
  const env = { ...process.env, CODEX_HOME: home }
  const args = ["--from", child, "--current-config"]

  const omitted = await run(["audit", ...args], env)
  assert.equal(omitted.status, 0)
  assert.deepEqual(omitted.report.trust, { level: "untrusted", key: project, blockedByTrust: true })
  assert.equal(omitted.report.files[0].reason, "untrusted")
  const diagnosis = await run(["explain", rule, "--verify-budget", ...args], env)
  assert.equal(diagnosis.status, 2)
  assert.deepEqual(diagnosis.report.findings, [{
    path: "AGENTS.md", line: 1, reason: "untrusted", by: project,
  }])
  assert.deepEqual(diagnosis.report.budgetCheck, { status: "not-applicable" })

  await writeFile(config, rootSetting + `\n[projects.${JSON.stringify(child)}]\ntrust_level = "trusted"\n`)
  const loaded = await run(["audit", ...args], env)
  assert.deepEqual(loaded.report.trust, { level: "trusted", key: child, blockedByTrust: false })
  assert.equal(loaded.report.files[0].status, "full")
})

test("a check manifest verifies rule scope and reports a regression after a byte cut", async (t) => {
  const root = await fixture(t)
  const project = join(root, "project")
  const child = join(project, "api")
  const ci = join(project, "ci")
  const home = join(root, "codex-home")
  await mkdir(project)
  await Promise.all([mkdir(child), mkdir(ci), mkdir(home)])
  execFileSync("git", ["init", "-q"], { cwd: project })
  const shared = "Run shared tests."
  const service = "Run private API contract checks."
  const topFile = shared + "\r\n"
  const manifest = join(ci, "instruction-checks.json")
  const entry = {
    checks: [
      { from: "..", present: { shared }, absent: { "API scope": service } },
      { from: "../api", present: { "API scope": service } },
      { from: "../api/server.ts", present: { "shared rule from a file path": shared } },
    ],
  }
  await Promise.all([
    writeFile(join(project, "AGENTS.md"), topFile),
    writeFile(join(child, "AGENTS.md"), service + "\n"),
    writeFile(join(child, "server.ts"), ""),
    writeFile(join(home, "AGENTS.md"), service + "\n"),
    writeFile(manifest, "\uFEFF" + JSON.stringify(entry)),
  ])
  const env = { ...process.env, CODEX_HOME: home }
  const args = ["check", manifest, "--current-config"]
  const full = await run(args, env)
  assert.equal(full.status, 0)
  assert.equal(full.report.passed, 4)
  assert.equal(full.report.total, 4)
  assert.equal(full.report.directories, 2)
  assert.equal(JSON.stringify(full.report).includes(service), false)

  const limited = await run([...args, "--max-bytes", String(Buffer.byteLength(topFile))], env)
  assert.equal(limited.status, 2)
  assert.equal(limited.report.passed, 3)
  assert.deepEqual(limited.report.checks.filter(({ passed }) => !passed), [{
    from: "../api", name: "API scope", expected: "present", actual: "absent", passed: false,
  }])
})

test("a failed native check cannot satisfy an absence assertion", async (t) => {
  const root = await fixture(t)
  const manifest = join(root, "instruction-checks.json")
  await writeFile(manifest, JSON.stringify({ checks: [{ absent: { "private scope": "Internal check." } }] }))
  const result = await run(["check", manifest, "--codex", join(root, "missing-codex")])
  assert.equal(result.status, 1)
  assert.equal(result.report.total, 1)
  assert.equal(result.report.passed, 0)
  assert.deepEqual(result.report.checks, [])
  assert.equal(result.report.errors.length, 1)

  await writeFile(manifest, JSON.stringify({ checks: [{ from: ".", present: ["Internal check."] }] }))
  await assert.rejects(run(["check", manifest]), /must give present rules as an object/)
})

test("portable receipts identify changes in the working tree even when the Git revision stays the same", async (t) => {
  const root = await fixture(t)
  const checkout = join(root, "checkout")
  const child = join(checkout, "api")
  await mkdir(child, { recursive: true })
  execFileSync("git", ["init", "-q"], { cwd: checkout })
  const privateLine = "A private instruction."
  const file = join(checkout, "AGENTS.md")
  await writeFile(file, privateLine + "\n")
  execFileSync("git", ["add", "--", "AGENTS.md"], { cwd: checkout })
  execFileSync("git", ["-c", "user.name=Agent Context Diff Test", "-c", "user.email=test@example.invalid",
    "commit", "--no-gpg-sign", "-qm", "Record original instruction"], { cwd: checkout })
  const expectedRevision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" }).trim()
  await writeFile(join(child, "AGENTS.md"), "Run API tests.\n")

  const capture = async (from, name) => {
    const result = await run(["receipt", "--from", from])
    assert.equal(result.status, 0)
    const path = join(root, name)
    await writeFile(path, JSON.stringify(result.report))
    return { path, report: result.report }
  }
  const before = await capture(checkout, "before.json")
  const nested = await capture(child, "nested.json")
  assert.equal(before.report.revision, expectedRevision)
  assert.equal(nested.report.revision, expectedRevision)
  assert.equal(nested.report.directory, "api")
  assert.equal(JSON.stringify(nested.report).includes(privateLine), false)
  assert.equal(JSON.stringify(nested.report).includes(checkout.replaceAll("\\", "\\\\")), false)

  const offline = { ...process.env, PATH: "" }
  const same = await run(["handoff", before.path, before.path], offline)
  assert.equal(same.status, 0)
  assert.equal(same.report.status, "same")

  const moved = await run(["handoff", before.path, nested.path], offline)
  assert.equal(moved.status, 2)
  assert.deepEqual(moved.report.changes.map(({ path, change }) => ({ path, change })), [
    { path: "api/AGENTS.md", change: "added" },
  ])

  await writeFile(file, "B private instruction.\n")
  const edited = await capture(checkout, "edited.json")
  const comparison = await run(["handoff", before.path, edited.path], offline)
  assert.equal(comparison.status, 2)
  assert.equal(comparison.report.source.revision, comparison.report.destination.revision)
  assert.equal(comparison.report.textChanged, true)
  assert.equal(comparison.report.changes[0].path, "AGENTS.md")
  assert.equal(comparison.report.changes[0].change, "changed")
  assert.equal(comparison.report.changes[0].before.loadedBytes, comparison.report.changes[0].after.loadedBytes)
})

test("an incomplete receipt cannot certify a matching instruction chain", async (t) => {
  const root = await fixture(t)
  const { report } = await run(["receipt", "--from", root])
  const complete = join(root, "complete.json")
  const incomplete = join(root, "incomplete.json")
  await Promise.all([
    writeFile(complete, "\uFEFF" + JSON.stringify(report), "utf16le"),
    writeFile(incomplete, JSON.stringify({ ...report, unattributedBytes: 1 })),
  ])
  const result = await run(["handoff", complete, incomplete])
  assert.equal(result.status, 1)
  assert.equal(result.report.status, "inconclusive")
  assert.equal(result.report.attributionComplete, false)

  await writeFile(incomplete, JSON.stringify({ ...report, version: 2 }))
  await assert.rejects(run(["handoff", complete, incomplete]), /Unsupported or incomplete receipt/)
})
