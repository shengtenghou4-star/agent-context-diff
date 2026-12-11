import { readFile } from "node:fs/promises"

export const receiptKind = "agent-context-diff-receipt"

export function changesBetween(left, right) {
  const before = new Map(left.files.filter(({ loadedBytes }) => loadedBytes).map((file) => [file.path, file]))
  const after = new Map(right.files.filter(({ loadedBytes }) => loadedBytes).map((file) => [file.path, file]))
  const changes = []
  for (const [path, file] of before) {
    const next = after.get(path)
    if (!next) changes.push({ path, change: "removed" })
    else if (next.fingerprint !== file.fingerprint || next.status !== file.status || next.loadedBytes !== file.loadedBytes) {
      changes.push({ path, change: "changed" })
    }
  }
  for (const path of after.keys()) if (!before.has(path)) changes.push({ path, change: "added" })
  return changes
}

const isByteCount = (value) => Number.isSafeInteger(value) && value >= 0
const isHash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)

async function readReceipt(path) {
  let receipt
  try {
    const bytes = await readFile(path)
    const text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString("utf16le", 2) : bytes.toString("utf8")
    receipt = JSON.parse(text.replace(/^\uFEFF/, ""))
  } catch {
    throw new Error(`Could not read a JSON receipt from ${path}.`)
  }
  if (receipt?.kind !== receiptKind || receipt.version !== 1 ||
    !["codex-clean-start", "codex-current-config"].includes(receipt.preview) ||
    typeof receipt.directory !== "string" || typeof receipt.projectRoot !== "string" ||
    (receipt.revision !== null && (typeof receipt.revision !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(receipt.revision))) ||
    (receipt.budget !== null && !isByteCount(receipt.budget)) ||
    typeof receipt.resolvedConfig !== "boolean" || !isByteCount(receipt.unattributedBytes) ||
    !isHash(receipt.projectFingerprint) || !Array.isArray(receipt.files)) {
    throw new Error(`Unsupported or incomplete receipt at ${path}.`)
  }
  const paths = new Set()
  for (const file of receipt.files) {
    if (typeof file?.path !== "string" || !file.path || paths.has(file.path) ||
      !["full", "partial", "absent"].includes(file.status) ||
      !isByteCount(file.loadedBytes) || !isByteCount(file.fileBytes) ||
      (file.status === "absent" ? file.loadedBytes !== 0 : !file.loadedBytes || !isHash(file.fingerprint))) {
      throw new Error(`Invalid instruction file record in receipt at ${path}.`)
    }
    paths.add(file.path)
  }
  return receipt
}

function checkoutSummary(receipt) {
  const { directory, projectRoot, revision, budget, preview } = receipt
  return { directory, projectRoot, revision, budget, preview }
}

function loadedInfo(file) {
  if (!file?.loadedBytes) return null
  const { status, loadedBytes, fileBytes } = file
  return { status, loadedBytes, fileBytes }
}

export async function compareReceipts(sourcePath, destinationPath) {
  const [source, destination] = await Promise.all([readReceipt(sourcePath), readReceipt(destinationPath)])
  const attributionComplete = [source, destination].every(({ resolvedConfig, unattributedBytes }) =>
    resolvedConfig && unattributedBytes === 0)
  const textChanged = source.projectFingerprint !== destination.projectFingerprint
  const from = new Map(source.files.map((file) => [file.path, file]))
  const to = new Map(destination.files.map((file) => [file.path, file]))
  const changes = changesBetween(source, destination).map(({ path, change }) => ({
    path, change, before: loadedInfo(from.get(path)), after: loadedInfo(to.get(path)),
  }))
  let status = "same"
  if (textChanged || (attributionComplete && changes.length)) status = "different"
  else if (!attributionComplete) status = "inconclusive"
  return {
    version: 1, status, source: checkoutSummary(source), destination: checkoutSummary(destination),
    textChanged, attributionComplete, changes,
  }
}

export function printHandoff(report) {
  for (const [label, checkout] of [["Source", report.source], ["Destination", report.destination]]) {
    const revision = checkout.revision ? `Git ${checkout.revision.slice(0, 12)}` : "no Git revision"
    const profile = checkout.preview === "codex-current-config" ? "current configuration" : "clean Codex home"
    console.log(`${label} ${checkout.directory} · project root ${checkout.projectRoot} · ${revision} · ${profile}`)
  }
  const size = (file) => file ? `${file.loadedBytes}/${file.fileBytes} bytes` : "absent"
  for (const { path, change, before, after } of report.changes) {
    console.log(`  ${{ added: "+", removed: "-", changed: "~" }[change]} ${path} · ${size(before)} → ${size(after)}`)
  }
  if (!report.attributionComplete) console.log("  Some instruction sources could not be verified.")
  console.log({
    same: "Project startup instructions match.",
    different: "Project startup instructions differ.",
    inconclusive: "Instruction source comparison is inconclusive.",
  }[report.status])
}
