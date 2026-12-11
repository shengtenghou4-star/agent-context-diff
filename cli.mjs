#!/usr/bin/env node
import { isUtf8 } from "node:buffer"
import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { lstat, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { createInterface } from "node:readline"
import { parseArgs, promisify } from "node:util"
import { changesBetween, compareReceipts, printHandoff, receiptKind } from "./receipts.mjs"

const usage = `Compare project instructions in two native Codex startup previews.
Usage: agent-context-diff <left> <right> [--require <text>] [--current-config]
       agent-context-diff explain <text> [--from <path>] [--current-config] [--verify-budget]
       agent-context-diff config-diff <text> [--from <path>]
       agent-context-diff audit [--from <path>] [--current-config]
       agent-context-diff check <manifest.json> [--current-config]
       agent-context-diff receipt [--from <path>] [--current-config]
       agent-context-diff handoff <source.json> <destination.json> [--json]
Each position can be a directory or the path to an existing file.
--require reports whether literal text reaches each preview and exits 2 if missing on the right.
explain locates literal text in project instruction files and exits 2 if missing from the starting preview.
config-diff compares a clean Codex home with your current home and exits 2 if the rule is missing with your configuration.
audit lists the instruction files in one startup, including empty, shadowed, and truncated files.
check evaluates a manifest of rules that should be present or absent and exits 2 on a mismatch.
receipt writes the Git revision and startup instruction sources as portable JSON.
handoff compares two saved receipts offline and exits 2 if startup instructions differ.
--current-config uses your current Codex home for both preview and source diagnostics.
--max-bytes passes a project instruction budget to both probes, including zero.
--verify-budget reruns the starting preview with a budget calculated for the missing rule.
--json prints a machine-readable report.
--codex selects a different native Codex executable.
Probes default to a temporary, empty Codex home. No model request is submitted.`

const execFileAsync = promisify(execFile)
const documentNames = ["AGENTS.override.md", "AGENTS.md"]
const documentSeparator = "\n\n"
const instructionHeader = /^# AGENTS\.md instructions( for [^\r\n]+)?\r?\n\r?\n<INSTRUCTIONS>\r?\n/
const closeInstructions = /\r?\n<\/INSTRUCTIONS>$/
const projectSeparator = "\n\n--- project-doc ---\n\n"
const normalizedLines = (text) => text.replaceAll("\r\n", "\n")
const relativePath = (root, path) => relative(root, path).split(sep).join("/") || "."
const isBlank = (text) => !/[^\p{White_Space}]/u.test(text)
const fingerprintOf = (text) => createHash("sha256").update(text).digest("hex")

async function fileInfo(path) {
  try {
    return await stat(path)
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null
    throw error
  }
}

async function codexLauncher(override) {
  if (override) return [resolve(override)]
  if (process.platform !== "win32") return ["codex"]
  for (const path of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const directory = path.replace(/^"|"$/g, "")
    const exe = join(directory, "codex.exe")
    if ((await fileInfo(exe))?.isFile()) return [exe]
    if (!(await fileInfo(join(directory, "codex.cmd")))?.isFile()) continue
    const modules = basename(directory).toLowerCase() === ".bin" ? dirname(directory) : join(directory, "node_modules")
    const entry = join(modules, "@openai", "codex", "bin", "codex.js")
    if ((await fileInfo(entry))?.isFile()) return [process.execPath, entry]
  }
  throw new Error("Could not find Codex. Install its CLI or pass --codex <path-to-codex.exe>.")
}

async function directoryOf(input) {
  const path = await realpath(input)
  const info = await stat(path)
  if (info.isDirectory()) return path
  if (info.isFile()) return dirname(path)
  throw new Error("Expected a directory or an existing file as a starting path.")
}

async function gitRoot(cwd, fallback = cwd) {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd, windowsHide: true, timeout: 5_000 })
    return await realpath(stdout.trim())
  } catch (error) {
    if (typeof error.stderr === "string" && /not a git repository/i.test(error.stderr)) return fallback
    throw new Error("Unable to find the Git project root. Check that Git is installed and can access the starting directory.")
  }
}

async function readConfig(launcher, cwd, codexHome) {
  const child = spawn(launcher[0], [...launcher.slice(1), "app-server", "--listen", "stdio://"], {
    cwd, env: codexHome ? { ...process.env, CODEX_HOME: codexHome } : process.env,
    stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const timer = setTimeout(() => {
    child.stdin.destroy()
    child.kill()
    lines.close()
  }, 7_000)
  child.on("error", () => lines.close())
  child.stdin.on("error", () => lines.close())

  const send = (message) => child.stdin.write(JSON.stringify(message) + "\n")
  send({ id: 1, method: "initialize", params: { clientInfo: { name: "agent-context-diff", version: "0.8.0" } } })
  try {
    for await (const line of lines) {
      const message = JSON.parse(line)
      if (message.id === 1 && message.result) {
        send({ method: "initialized" })
        send({ id: 2, method: "config/read", params: { cwd, includeLayers: true } })
      } else if (message.id === 2) {
        return message.result?.config ? message.result : null
      } else if (message.id === 1) {
        break
      }
    }
  } catch {
    return null
  } finally {
    lines.close()
    child.stdin.end()
    clearTimeout(timer)
    child.unref()
    child.stdout.unref?.()
  }
  return null
}

function localName(value) {
  return typeof value === "string" && value !== "" && value !== "." && value !== ".." && !/[\/\0]/.test(value) &&
    (process.platform !== "win32" || !/[\\:]/.test(value))
}

async function markerRoot(cwd, markers) {
  if (markers.length) {
    for (let directory = cwd; ; directory = dirname(directory)) {
      const stats = await Promise.all(markers.map((marker) => fileInfo(resolve(directory, marker)).catch(() => null)))
      if (stats.some(Boolean)) return directory
      if (directory === dirname(directory)) break
    }
  }
  return cwd
}

async function trustRepositoryRoot(cwd) {
  try {
    const checkout = await gitRoot(cwd)
    const dotGit = join(checkout, ".git")
    const marker = await fileInfo(dotGit)
    if (marker?.isDirectory()) return checkout
    if (!marker?.isFile() || (await lstat(dotGit)).isSymbolicLink()) return null

    // A linked worktree inherits the main checkout's decision.
    const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain", "-z"], {
      cwd, windowsHide: true, timeout: 5_000,
    })
    const worktrees = stdout.split("\0").filter((field) => field.startsWith("worktree ")).map((field) => field.slice(9))
    if (worktrees.length < 2) return null
    const containsCheckout = await Promise.all(worktrees.slice(1).map((path) => realpath(path).catch(() => null)))
    if (!containsCheckout.includes(checkout)) return null
    const main = await realpath(worktrees[0])
    return (await fileInfo(join(main, ".git"))) ? main : null
  } catch {
    return null
  }
}

async function projectTrust(cwd, projects) {
  if (!projects || !Object.keys(projects).length) return null
  const lookup = (path) => {
    if (Object.hasOwn(projects, path)) return path
    if (process.platform !== "win32") return undefined
    const fold = (value) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
    return Object.keys(projects).sort().find((key) => fold(key) === fold(path))
  }
  let key = lookup(cwd)
  if (!key) {
    const repo = await trustRepositoryRoot(cwd)
    if (repo) key = lookup(repo)
  }
  const level = key && projects[key]?.trust_level
  return level === "trusted" || level === "untrusted" ? { level, key } : null
}

async function projectContext(launcher, input, codexHome, maxBytes) {
  const cwd = await directoryOf(input)
  const result = await readConfig(launcher, cwd, codexHome)
  if (!result) return { cwd, root: await gitRoot(cwd), names: documentNames, budget: maxBytes, resolvedConfig: false }
  // Codex resolves root markers before applying the project-scoped layers.
  const configuredMarkers = result.layers?.find((layer) => layer.name?.type !== "project" &&
    !layer.disabledReason && Object.hasOwn(layer.config ?? {}, "project_root_markers"))?.config.project_root_markers
  const markers = Array.isArray(configuredMarkers) ? configuredMarkers : [".git"]
  const localMarkers = markers.filter((marker) => typeof marker === "string" && !marker.includes("\0") &&
    (process.platform !== "win32" || (!/^[\\/]{2}/.test(marker) && (!/^[a-z]:/i.test(marker) || isAbsolute(marker)))))
  const root = await markerRoot(cwd, localMarkers)
  const fallbacks = result.config.project_doc_fallback_filenames
  const names = [...new Set([...documentNames, ...(Array.isArray(fallbacks) ? fallbacks.filter(localName) : [])])]
  const trust = await projectTrust(cwd, result.config.projects)
  return { cwd, root, names, budget: maxBytes ?? result.config.project_doc_max_bytes ?? 32 * 1024, resolvedConfig: true, trust }
}

function extractInstructions(stdout) {
  let messages
  try {
    messages = JSON.parse(stdout)
  } catch {
    throw new Error("Codex did not return a JSON startup preview.")
  }
  if (!Array.isArray(messages)) throw new Error("This Codex startup preview format is unsupported.")
  const project = []
  const global = []
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue
    for (const part of message.content) {
      if (part?.type !== "input_text" || typeof part.text !== "string" || !part.text.startsWith("# AGENTS.md instructions")) continue
      const open = instructionHeader.exec(part.text)
      const close = closeInstructions.exec(part.text)
      if (!open || !close) throw new Error("This Codex instruction format is unsupported.")
      const blocks = open[1] ? project : global
      blocks.push(part.text.slice(open[0].length, close.index))
    }
  }
  return { project: project.join(documentSeparator), global: global.join(documentSeparator) }
}

async function readDocuments({ root, cwd, names }, base) {
  const folders = [root]
  const child = relative(root, cwd)
  if (child) {
    for (const segment of child.split(sep)) folders.push(join(folders.at(-1), segment))
  }
  const documents = []
  for (const directory of folders) {
    let selectedPath
    for (const name of names) {
      const file = join(directory, name)
      const info = await fileInfo(file)
      if (!info?.isFile()) continue
      const path = relativePath(base, file)
      const source = selectedPath ? null : await readFile(file)
      documents.push({ path, source, fileBytes: source?.length ?? info.size, blockedBy: selectedPath })
      selectedPath ??= path
    }
  }
  return documents
}

function attribute(projectText, documents, required, budget, blockedByTrust) {
  let pending = projectText
  let loadedDocumentBytes = 0
  const files = []
  for (const { path, source, fileBytes, blockedBy } of documents) {
    const remaining = budget === null ? null : Math.max(0, budget - loadedDocumentBytes)
    const bytes = source?.subarray(0, remaining ?? fileBytes)
    // Codex truncates the byte buffer before decoding UTF-8.
    const candidate = bytes?.toString("utf8") ?? ""
    const blank = isBlank(candidate)
    let loaded = ""
    let loadedBytes = 0
    let status = "absent"
    if (!blank && (pending === candidate || pending.startsWith(candidate + documentSeparator))) {
      loaded = candidate
      loadedBytes = bytes.length
      status = loadedBytes === fileBytes ? "full" : "partial"
      pending = pending.slice(candidate.length + documentSeparator.length)
    } else if (!blank && remaining === null && pending && candidate.startsWith(pending)) {
      loaded = pending
      loadedBytes = Buffer.byteLength(pending)
      status = "partial"
      pending = ""
    }
    loadedDocumentBytes += loadedBytes
    const empty = source && blank && (bytes.length === fileBytes || isBlank(source.toString("utf8")))
    let reason
    if (status === "absent") {
      if (blockedByTrust) reason = "untrusted"
      else if (blockedBy) reason = "shadowed"
      else if (empty) reason = "empty"
      else if (budget === 0) reason = "zero-budget"
      else if (remaining === 0) reason = "budget-exhausted"
      else if (bytes.length < fileBytes && blank) reason = "blank-prefix"
      else reason = "not-loaded"
    }
    files.push({ path, status, loadedBytes, fileBytes,
      ...(reason && { reason }),
      ...(blockedBy && { blockedBy }),
      ...(empty && { empty: true }),
      ...(loaded && { fingerprint: fingerprintOf(loaded) }),
      ...(required !== undefined && { requiredPresent: normalizedLines(loaded).includes(required) }) })
  }
  return { files, loadedDocumentBytes, unattributedBytes: Buffer.byteLength(pending) }
}

async function previewInstructions(launcher, cwd, codexHome, maxBytes) {
  const args = [...launcher.slice(1), "debug", "prompt-input"]
  if (maxBytes !== null) args.push("-c", `project_doc_max_bytes=${maxBytes}`)
  let stdout
  try {
    ({ stdout } = await execFileAsync(launcher[0], args, {
      cwd, env: codexHome ? { ...process.env, CODEX_HOME: codexHome } : process.env,
      encoding: "utf8", timeout: 25_000,
      maxBuffer: 12 * 1024 * 1024, windowsHide: true,
    }))
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("Codex was not found. Install its CLI or use --codex.")
    throw new Error("The Codex preview failed. Check that your Codex CLI supports `debug prompt-input` and can open the starting directory.")
  }
  return extractInstructions(stdout)
}

async function previewProjectText(launcher, cwd, codexHome, maxBytes) {
  let { project: projectText } = await previewInstructions(launcher, cwd, codexHome, maxBytes)
  if (!codexHome && projectText) {
    const baseline = await previewInstructions(launcher, cwd, codexHome, 0)
    const prefix = baseline.global + projectSeparator
    if (baseline.project || (baseline.global && !projectText.startsWith(prefix))) {
      throw new Error("This Codex preview could not distinguish global and project instructions.")
    }
    if (baseline.global) projectText = projectText.slice(prefix.length)
  }
  return projectText
}

async function inspect(launcher, context, codexHome, maxBytes, required, base = context.root) {
  const { cwd, root, budget, resolvedConfig, trust } = context
  const projectText = await previewProjectText(launcher, cwd, codexHome, maxBytes)
  const blockedByTrust = trust?.level === "untrusted" && projectText === ""
  const matched = attribute(projectText, await readDocuments(context, base), required, budget, blockedByTrust)
  return {
    directory: relativePath(base, cwd), projectRoot: relativePath(base, root), budget, resolvedConfig,
    projectBytes: Buffer.byteLength(projectText), projectFingerprint: fingerprintOf(projectText), ...matched,
    ...(trust && { trust: { ...trust, blockedByTrust } }),
    ...(required !== undefined && { requiredPresent: normalizedLines(projectText).includes(required) }),
  }
}

async function gitRevision(cwd) {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--verify", "HEAD"], { cwd, windowsHide: true, timeout: 5_000 })
    return stdout.trim()
  } catch {
    return null
  }
}

async function captureReceipt(launcher, input, codexHome, maxBytes) {
  const context = await projectContext(launcher, input, codexHome, maxBytes)
  const checkout = await gitRoot(context.cwd, null).catch(() => null)
  const revision = checkout ? await gitRevision(context.cwd) : null
  const snapshot = await inspect(launcher, context, codexHome, maxBytes, undefined, checkout ?? context.root)
  if (checkout && revision !== await gitRevision(context.cwd)) {
    throw new Error("The Git revision changed during capture. Run receipt again.")
  }
  const { directory, projectRoot, budget, resolvedConfig, projectFingerprint, unattributedBytes, files } = snapshot
  return {
    kind: receiptKind, version: 1, preview: codexHome ? "codex-clean-start" : "codex-current-config",
    revision, directory, projectRoot, budget, resolvedConfig, projectFingerprint, unattributedBytes, files,
  }
}

function jsonObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

async function readChecks(input) {
  const manifestPath = await realpath(input)
  const file = await readFile(manifestPath, "utf8")
  let manifest
  try {
    manifest = JSON.parse(file.replace(/^\uFEFF/, ""))
  } catch {
    throw new Error("The check manifest must contain valid JSON.")
  }
  if (!jsonObject(manifest) || Object.keys(manifest).length !== 1 ||
    !Array.isArray(manifest.checks) || !manifest.checks.length) {
    throw new Error("The check manifest must contain a nonempty checks array.")
  }

  const checks = []
  for (const [index, entry] of manifest.checks.entries()) {
    const label = `Check ${index + 1}`
    if (!jsonObject(entry) || Object.keys(entry).some((key) => !["from", "present", "absent"].includes(key))) {
      throw new Error(`${label} must use the from, present, and absent fields.`)
    }
    const from = entry.from === undefined ? "." : entry.from
    if (typeof from !== "string" || !from.trim()) throw new Error(`${label} must specify a valid from path.`)

    const rules = []
    for (const expected of ["present", "absent"]) {
      const assertions = entry[expected]
      if (assertions === undefined) continue
      if (!jsonObject(assertions)) throw new Error(`${label} must give ${expected} rules as an object of names and literal text.`)
      for (const [name, text] of Object.entries(assertions)) {
        if (!name.trim() || typeof text !== "string" || !text.trim()) {
          throw new Error(`${label} must give each ${expected} rule a nonempty name and literal text.`)
        }
        rules.push({ name, expected, text: normalizedLines(text) })
      }
    }
    if (!rules.length) throw new Error(`${label} must define at least one present or absent rule.`)
    const cwd = await directoryOf(resolve(dirname(manifestPath), from)).catch(() => {
      throw new Error(`${label} could not open the starting path ${JSON.stringify(from)}.`)
    })
    checks.push({ from, cwd, rules })
  }
  return checks
}

async function checkManifest(launcher, input, codexHome, maxBytes) {
  const manifest = await readChecks(input)
  const previews = new Map()
  const checks = []
  const errors = []

  for (const { from, cwd, rules } of manifest) {
    if (!previews.has(cwd)) {
      try {
        const text = await previewProjectText(launcher, cwd, codexHome, maxBytes)
        previews.set(cwd, normalizedLines(text))
      } catch (error) {
        previews.set(cwd, null)
        errors.push({ from, message: error.message })
      }
    }
    const preview = previews.get(cwd)
    if (preview === null) continue
    for (const { name, expected, text } of rules) {
      const actual = preview.includes(text) ? "present" : "absent"
      checks.push({ from, name, expected, actual, passed: actual === expected })
    }
  }
  return {
    version: 1, preview: codexHome ? "codex-clean-start" : "codex-current-config",
    directories: previews.size, total: manifest.reduce((sum, { rules }) => sum + rules.length, 0),
    passed: checks.filter(({ passed }) => passed).length, checks, errors,
  }
}

function printChecks(report) {
  for (const { from, name, expected, actual, passed } of report.checks) {
    const outcome = passed ? actual : `expected ${expected}, observed ${actual}`
    console.log(`${passed ? "PASS" : "FAIL"} ${from} · ${name} · ${outcome}`)
  }
  for (const { from, message } of report.errors) console.log(`ERROR ${from} · ${message}`)
  console.log(`${report.passed}/${report.total} checks passed across ${report.directories} startup paths`)
}

async function findRule({ root, names }, required, startFiles) {
  let paths
  try {
    const patterns = names.map((name) => `:(glob)**/${name.replace(/[\\*?[\]]/g, "\\$&")}`)
    const { stdout } = await execFileAsync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...patterns], {
      cwd: root, windowsHide: true, timeout: 5_000,
    })
    paths = stdout.split("\0").filter(Boolean)
  } catch (error) {
    if (typeof error.stderr !== "string" || !/not a git repository/i.test(error.stderr)) {
      throw new Error("Unable to list the project's instruction files.")
    }
    paths = names
  }
  const matches = []
  for (const path of [...new Set([...paths, ...startFiles.map(({ path }) => path)])].sort()) {
    const file = join(root, path)
    if (!(await fileInfo(file))?.isFile()) continue
    const source = normalizedLines(await readFile(file, "utf8"))
    const offset = source.indexOf(required)
    if (offset >= 0) matches.push({ path, line: source.slice(0, offset).split("\n").length })
  }
  return matches
}

async function verifyBudget(launcher, context, codexHome, start, required) {
  if (start.requiredPresent || start.budget === null || start.trust?.blockedByTrust) return { status: "not-applicable" }
  const literal = new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("\n", "\\r?\\n"))
  let precedingBytes = 0
  for (const file of start.files) {
    if (file.blockedBy || file.empty) continue
    const budgetRelated = file.status === "partial" || ["zero-budget", "budget-exhausted", "blank-prefix"].includes(file.reason)
    if (budgetRelated) {
      const source = await readFile(join(context.root, file.path)).catch(() => null)
      const text = source && isUtf8(source) ? source.toString("utf8") : ""
      const match = literal.exec(text)
      if (match) {
        const maxBytes = precedingBytes + Buffer.byteLength(text.slice(0, match.index + match[0].length))
        if (maxBytes > start.budget) {
          const checked = await inspect(launcher, { ...context, budget: maxBytes }, codexHome, maxBytes, required).catch(() => null)
          const inFile = checked?.files.some(({ path, requiredPresent }) => path === file.path && requiredPresent)
          return { status: inFile && checked.requiredPresent ? "verified" : "unverified", maxBytes, path: file.path }
        }
      }
    }
    precedingBytes += file.fileBytes
  }
  return { status: "not-applicable" }
}

async function explain(launcher, input, codexHome, maxBytes, required, checkingBudget) {
  const context = await projectContext(launcher, input, codexHome, maxBytes)
  const { root } = context
  const start = await inspect(launcher, context, codexHome, maxBytes, required)
  const matches = await findRule(context, required, start.files)
  const previews = new Map([[start.directory, start]])
  const findings = []

  for (const match of matches) {
    if (start.files.some((file) => file.path === match.path && file.requiredPresent)) {
      findings.push({ ...match, reason: "visible" })
      continue
    }
    const directory = dirname(match.path).split(sep).join("/")
    let preview = previews.get(directory)
    if (!preview) {
      const alternative = await projectContext(launcher, join(root, directory), codexHome, maxBytes)
      preview = await inspect(launcher, alternative, codexHome, maxBytes, required, root)
      previews.set(directory, preview)
    }
    const fileIndex = preview.files.findIndex(({ path }) => path === match.path)
    const file = preview.files[fileIndex]
    const override = file?.blockedBy && preview.files.find(({ path }) => path === file.blockedBy)
    if (file?.requiredPresent) findings.push({ ...match, reason: "other-directory", directory })
    else if (file?.reason === "untrusted") findings.push({ ...match, reason: "untrusted", by: preview.trust.key })
    else if (override?.loadedBytes) findings.push({ ...match, reason: "overridden", by: override.path })
    else if (file?.status === "partial") findings.push({ ...match, reason: "truncated", loadedBytes: file.loadedBytes, fileBytes: file.fileBytes })
    else if (preview.budget === 0) findings.push({ ...match, reason: "zero-budget" })
    else if (file?.reason === "blank-prefix") findings.push({ ...match, reason: "blank-prefix" })
    else {
      const earlier = fileIndex > 0 ? preview.files.slice(0, fileIndex) : []
      const exhausted = earlier.some(({ status }) => status === "partial") ||
        (preview.budget !== null && earlier.reduce((sum, { loadedBytes }) => sum + loadedBytes, 0) >= preview.budget)
      if (exhausted) findings.push({ ...match, reason: "budget-exhausted" })
      else if (override?.empty) findings.push({ ...match, reason: "empty-override", by: override.path })
      else findings.push({ ...match, reason: "not-loaded" })
    }
  }
  return { version: 1, preview: codexHome ? "codex-clean-start" : "codex-current-config",
    start: start.directory, present: start.requiredPresent, resolvedConfig: start.resolvedConfig, findings,
    ...(start.trust && { trust: start.trust }),
    ...(checkingBudget && { budgetCheck: await verifyBudget(launcher, context, codexHome, start, required) }),
  }
}

function printExplanation(report) {
  if (report.preview === "codex-current-config") console.log("Using current Codex configuration")
  console.log(`Start ${report.start} · rule ${report.present ? "present" : "missing"}`)
  if (report.trust?.blockedByTrust) console.log(`  Project marked untrusted in Codex settings · ${report.trust.key}`)
  if (!report.resolvedConfig) console.log("  Effective Codex configuration unavailable · source scan uses standard filenames")
  for (const { path, line, reason, directory, by, loadedBytes, fileBytes } of report.findings) {
    const detail = {
      visible: "loaded from this start",
      "other-directory": `verified when starting in ${directory}`,
      overridden: `shadowed by ${by}`,
      "empty-override": `empty ${by?.endsWith("AGENTS.override.md") ? "override" : "instruction file"} ${by} can block this rule · move it aside and rerun to check`,
      truncated: `outside the loaded ${loadedBytes}/${fileBytes} bytes`,
      "zero-budget": "project instruction budget is zero",
      "budget-exhausted": "earlier instruction files used the available byte budget",
      "blank-prefix": "the byte budget reaches only whitespace in this file",
      untrusted: "project instructions omitted by the untrusted setting",
      "not-loaded": "missing even when starting in the rule's directory",
    }[reason]
    console.log(`  ${path}:${line} · ${detail}`)
  }
  if (!report.findings.length) console.log("  No matching source found among the scanned instruction files.")
  const check = report.budgetCheck
  if (check?.status === "verified") console.log(`  Verified with --max-bytes ${check.maxBytes} · loaded from ${check.path}`)
  else if (check?.status === "unverified") console.log(`  A preview with --max-bytes ${check.maxBytes} could not verify the rule`)
  else if (check) console.log("  No byte-budget fix found for this start.")
}

function printFiles(snapshot) {
  if (snapshot.trust?.blockedByTrust) console.log(`  Project marked untrusted in Codex settings · ${snapshot.trust.key}`)
  for (const file of snapshot.files) {
    const detail = {
      shadowed: `shadowed by ${file.blockedBy}`,
      empty: "empty file",
      "zero-budget": "project instruction budget is zero",
      "budget-exhausted": "earlier files used the byte budget",
      "blank-prefix": "only whitespace fits in the remaining budget",
      untrusted: "project instructions omitted by the untrusted setting",
      "not-loaded": "missing from the startup preview",
    }[file.reason] ?? `${file.loadedBytes}/${file.fileBytes} bytes`
    console.log(`  ${file.status.padEnd(7)} ${file.path} · ${detail}`)
  }
  if (!snapshot.resolvedConfig) console.log("  Effective Codex configuration unavailable · source scan uses standard filenames")
  if (snapshot.unattributedBytes) console.log(`  ${snapshot.unattributedBytes} preview bytes could not be matched to an on-disk file`)
  if (snapshot.requiredPresent !== undefined) console.log(`  Required text ${snapshot.requiredPresent ? "present" : "missing"}`)
}

function printAudit(report) {
  const label = report.preview === "codex-current-config" ? "Current Codex configuration" : "Clean Codex home"
  const { directory, projectRoot, loadedDocumentBytes, budget, files } = report
  console.log(`${label} · start ${directory} · project root ${projectRoot}`)
  console.log(`${loadedDocumentBytes}${budget === null ? "" : `/${budget}`} instruction file bytes loaded`)
  if (!files.length) console.log("  No instruction files found along the startup directory chain.")
  printFiles(report)
}

function print(report) {
  const labels = report.preview === "codex-config-diff" ? ["Clean Codex home", "Current Codex home"] : ["Left", "Right"]
  if (report.preview === "codex-current-config") console.log("Using current Codex configuration")
  for (const [label, snapshot] of [[labels[0], report.left], [labels[1], report.right]]) {
    console.log(`${label} ${snapshot.directory} · project root ${snapshot.projectRoot} · ${snapshot.projectBytes} bytes of project instructions`)
    printFiles(snapshot)
  }
  console.log("\nProject instruction changes")
  for (const { path, change } of report.changes) console.log(`  ${{ added: "+", removed: "-", changed: "~" }[change]} ${path}`)
  if (!report.changes.length && (report.left.unattributedBytes || report.right.unattributedBytes)) {
    console.log("  No changes among the matched files")
  } else if (!report.changes.length) console.log("  No changes")
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    help: { type: "boolean", short: "h" }, codex: { type: "string" }, json: { type: "boolean" },
    require: { type: "string" }, "max-bytes": { type: "string" }, from: { type: "string" },
    "current-config": { type: "boolean" }, "verify-budget": { type: "boolean" },
  } })
  if (values.help) {
    console.log(usage)
    return 0
  }
  if (positionals[0] === "handoff") {
    if (positionals.length !== 3 || Object.keys(values).some((name) => name !== "json")) throw new Error(usage)
    const report = await compareReceipts(positionals[1], positionals[2])
    if (values.json) console.log(JSON.stringify(report, null, 2))
    else printHandoff(report)
    return { same: 0, different: 2, inconclusive: 1 }[report.status]
  }
  const explaining = positionals[0] === "explain"
  const auditing = positionals[0] === "audit"
  const capturing = positionals[0] === "receipt"
  const checking = positionals[0] === "check"
  const comparingConfig = positionals[0] === "config-diff"
  if (values["verify-budget"] && !explaining) throw new Error("--verify-budget is available with explain.")
  const singleStart = auditing || capturing
  if (positionals.length !== (singleStart ? 1 : 2)) throw new Error(usage)
  if (explaining || comparingConfig || singleStart || checking) {
    if (values.require !== undefined || (!singleStart && !positionals[1].trim()) ||
      (comparingConfig && values["current-config"]) || (checking && values.from !== undefined)) throw new Error(usage)
  } else if (values.require === "" || values.from !== undefined) {
    throw new Error(usage)
  }
  const budget = values["max-bytes"]
  const maxBytes = budget === undefined ? null : Number(budget)
  if (maxBytes !== null && (!/^\d+$/.test(budget) || !Number.isSafeInteger(maxBytes))) {
    throw new Error("--max-bytes must be a nonnegative integer.")
  }
  const launcher = await codexLauncher(values.codex)
  let codexHome
  if (!values["current-config"]) {
    const tempRoot = await realpath(tmpdir())
    codexHome = await mkdtemp(join(tempRoot, "agent-context-diff-"))
    if (dirname(codexHome) !== tempRoot) throw new Error("Unable to create an isolated Codex home in the temporary folder.")
  }
  try {
    const start = values.from ?? "."
    if (capturing) {
      const receipt = await captureReceipt(launcher, start, codexHome, maxBytes)
      console.log(JSON.stringify(receipt, null, 2))
      return 0
    }
    if (checking) {
      const report = await checkManifest(launcher, positionals[1], codexHome, maxBytes)
      if (values.json) console.log(JSON.stringify(report, null, 2))
      else printChecks(report)
      if (report.errors.length) return 1
      return report.passed === report.total ? 0 : 2
    }
    if (auditing) {
      const context = await projectContext(launcher, start, codexHome, maxBytes)
      const snapshot = await inspect(launcher, context, codexHome, maxBytes)
      const report = { version: 1, preview: codexHome ? "codex-clean-start" : "codex-current-config", ...snapshot }
      if (values.json) console.log(JSON.stringify(report, null, 2))
      else printAudit(report)
      return 0
    }
    if (explaining) {
      const report = await explain(launcher, start, codexHome, maxBytes, normalizedLines(positionals[1]), values["verify-budget"])
      if (values.json) console.log(JSON.stringify(report, null, 2))
      else printExplanation(report)
      return report.present ? 0 : 2
    }
    const requirement = comparingConfig ? positionals[1] : values.require
    const required = requirement === undefined ? undefined : normalizedLines(requirement)
    const rightHome = comparingConfig ? undefined : codexHome
    const leftContext = await projectContext(launcher, comparingConfig ? start : positionals[0], codexHome, maxBytes)
    const rightContext = await projectContext(launcher, comparingConfig ? start : positionals[1], rightHome, maxBytes)
    // Both roots contain the same start, so the shorter root is their common ancestor.
    const base = comparingConfig ? [leftContext.root, rightContext.root].sort((a, b) => a.length - b.length)[0] : undefined
    const left = await inspect(launcher, leftContext, codexHome, maxBytes, required, base)
    const right = await inspect(launcher, rightContext, rightHome, maxBytes, required, base)
    const preview = comparingConfig ? "codex-config-diff" : codexHome ? "codex-clean-start" : "codex-current-config"
    const report = { version: 1, preview, left, right, changes: changesBetween(left, right) }
    if (values.json) console.log(JSON.stringify(report, null, 2))
    else print(report)
    return right.requiredPresent === false ? 2 : 0
  } finally {
    if (codexHome) await rm(codexHome, { recursive: true, force: true, maxRetries: 3 })
  }
}

try {
  process.exitCode = await main()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
