import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  ADMIN_SOURCE_RE,
  BUILD_SOURCE_RE,
  DIRECT_SOURCE_RE,
  GITHUB_SOURCE_RE,
  JIRA_KEY_RE,
  JIRA_SOURCE_RE,
  WORKTREE_SPACE,
  buildTicket,
  isAdminSource,
  isDirectSource,
  isPlainObject,
  isValidSource,
  sanitizeSlug,
  sha256Hex,
} from "./constants.js"
import { createWorktreeInspector, evaluateCleanup } from "../product/index.js"
import { matchPaths } from "../product/validation.js"
import { isPathInside, safeRealpath } from "./policy.js"

export const worktreeKey = (stationId, source) => `${stationId}:${source}`

const SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..+)?|.*\.pem|.*\.key|id_rsa.*|credentials\.json|secrets?\..*)$/i
const DISPOSABLE_IGNORED_PREFIXES = ["node_modules", ".next", "dist", "coverage"]

export function isDisallowedSensitivePath(filePath, sensitivePaths = []) {
  const norm = String(filePath ?? "").replace(/\\/g, "/").replace(/^\.\//, "")
  if (!norm) return false
  const base = path.posix.basename(norm)
  if (SENSITIVE_BASENAME_RE.test(base)) return true
  if (/(?:^|\/)\.env(?:\.[^/]+)?$/i.test(norm)) return true
  for (const pattern of Array.isArray(sensitivePaths) ? sensitivePaths : []) {
    if (typeof pattern !== "string" || !pattern.trim()) continue
    const clean = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/?\*\*$/, "").replace(/\/$/, "")
    if (!clean) continue
    if (norm === clean || norm.startsWith(`${clean}/`)) return true
  }
  return false
}

export function isSafeDisposableIgnored(filePath, sensitivePaths = []) {
  const norm = String(filePath ?? "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "")
  if (!norm || norm.includes("..") || path.posix.isAbsolute(norm)) return false
  if (isDisallowedSensitivePath(norm, sensitivePaths)) return false
  return DISPOSABLE_IGNORED_PREFIXES.some((prefix) => norm === prefix || norm.startsWith(`${prefix}/`))
}

function defaultRunGit(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

function defaultRemoveDir(dirPath) {
  fs.rmSync(dirPath, { recursive: true, force: false })
}

export async function prepareHostWorktree({
  pass,
  stationReg,
  orderId,
  nodeId,
  source,
  ticket = null,
  baseBranch = "main",
  kitchenHome,
  now = () => Date.now(),
  runGit = defaultRunGit,
}) {
  if (!pass || !stationReg?.id || !stationReg?.root || !source || !kitchenHome) {
    return { ok: false, reason: "invalid_worktree_args" }
  }
  const stationSlug = sanitizeSlug(stationReg.id)
  const slug = sanitizeSlug(ticket ?? `${orderId ?? "ord"}-${nodeId ?? "n1"}`)
  if (!stationSlug || !slug) return { ok: false, reason: "invalid_worktree_slug" }

  const worktreesParent = path.join(kitchenHome, "worktrees", stationSlug)
  fs.mkdirSync(worktreesParent, { recursive: true, mode: 0o700 })
  const realParent = safeRealpath(worktreesParent) ?? worktreesParent
  const worktreePath = path.join(realParent, slug)
  const branch = `chef/${stationSlug}/${slug}`

  if (!isPathInside(realParent, worktreePath)) {
    return { ok: false, reason: "unsafe_worktree_path", worktreePath }
  }
  try {
    await runGit(["-C", stationReg.root, "worktree", "add", "-b", branch, worktreePath, baseBranch])
  } catch (err) {
    return { ok: false, reason: "git_worktree_add_failed", detail: String(err?.message ?? err).slice(0, 200) }
  }

  let head = null
  try {
    head = String(await runGit(["-C", worktreePath, "rev-parse", "HEAD"])).trim() || null
  } catch {
    head = null
  }
  const ts = now()
  const key = worktreeKey(stationReg.id, source)
  const snap = await pass.read()
  const existing = snap.records.find((r) => r.space === WORKTREE_SPACE && r.key === key)
  const putRes = await pass.apply({
    type: "put",
    id: `worktree:prepare:${key}:${ts}`,
    now: ts,
    space: WORKTREE_SPACE,
    key,
    version: existing?.version ?? 0,
    data: {
      stationId: stationReg.id,
      orderId: orderId ?? null,
      nodeId: nodeId ?? null,
      source,
      ticket: slug,
      worktreePath,
      branch,
      head,
      headSha: null,
      pr: null,
      internalReviewVerdict: null,
      sharedAudited: false,
      humanApproved: false,
      state: "active",
      holdReason: null,
      updatedAt: ts,
    },
  })
  if (!putRes.ok) return { ok: false, reason: "worktree_record_store_failed", code: putRes.code }
  return { ok: true, worktreePath, branch, head, record: putRes.value }
}

async function updateWorktreeRecord(pass, record, patch, now, tag) {
  const prev = record.data ?? {}
  const next = { ...prev, ...patch }
  // Skip no-op writes so repeated refused cleanups never trigger Pass onWrite hot loops.
  if (
    prev.state === next.state &&
    (prev.holdReason ?? null) === (next.holdReason ?? null) &&
    (prev.savedBranch ?? null) === (next.savedBranch ?? null)
  ) {
    return record
  }
  const ts = now()
  const res = await pass.apply({
    type: "put",
    id: `worktree:${tag}:${record.key}:v${record.version}:${ts}`,
    now: ts,
    space: WORKTREE_SPACE,
    key: record.key,
    version: record.version,
    data: { ...next, updatedAt: ts },
  })
  return res.ok ? res.value : null
}

/**
 * Host-owned non-forcing worktree cleanup backed by `evaluateCleanup`.
 * Permits deleting only pure disposable ignored dirs (e.g. `node_modules`) AFTER
 * `evaluateCleanup` approves cleanup, holds on `.env*` / sensitive paths / dirty files,
 * and NEVER invokes `git worktree remove --force`.
 */
export async function cleanupHostWorktree({
  pass,
  stationReg,
  worktreeRecord,
  manifest = null,
  kitchenHome,
  now = () => Date.now(),
  delivered = true,
  activeCooks = 0,
  inspectWorktree = null,
  runGit = defaultRunGit,
  removeIgnoredDir = defaultRemoveDir,
}) {
  if (!pass || !stationReg?.id || !worktreeRecord?.data || !kitchenHome) {
    return { ok: false, reason: "invalid_cleanup_args" }
  }
  const data = worktreeRecord.data
  const worktreePath = data.worktreePath
  const expectedParent = safeRealpath(path.join(kitchenHome, "worktrees")) ?? path.join(kitchenHome, "worktrees")
  const sensitivePaths = manifest?.sensitivePaths ?? []

  const inspector = typeof inspectWorktree === "function"
    ? inspectWorktree
    : createWorktreeInspector({
        run: async (_cmd, args) => String(await runGit(args)),
        exists: (p) => fs.existsSync(p),
        realpath: (p) => fs.realpathSync(p),
        countActiveCooks: () => activeCooks,
      })

  const rawObserved = await inspector(worktreePath)
  let observedForDecision = rawObserved
  let disposableTopDirs = []

  if (
    rawObserved?.verified &&
    rawObserved.exists === true &&
    Array.isArray(rawObserved.ignoredFiles) &&
    rawObserved.ignoredFiles.length > 0
  ) {
    const blocked = rawObserved.ignoredFiles.filter((f) => !isSafeDisposableIgnored(f, sensitivePaths))
    if (blocked.length > 0) {
      const holdReason = isDisallowedSensitivePath(blocked[0], sensitivePaths)
        ? "sensitive_ignored_file"
        : "dirty_ignored_file"
      await updateWorktreeRecord(pass, worktreeRecord, { state: "held", holdReason }, now, "hold")
      return { ok: false, action: "refuse", holdReason, blocked }
    }
    disposableTopDirs = [...new Set(
      rawObserved.ignoredFiles
        .map((f) => String(f).replace(/^\.\//, "").split("/")[0])
        .filter((name) => DISPOSABLE_IGNORED_PREFIXES.includes(name)),
    )]
    observedForDecision = { ...rawObserved, ignoredFiles: [] }
  }

  const decision = evaluateCleanup({
    station: manifest ?? stationReg,
    expected: {
      delivered,
      worktreePath,
      registeredRoot: expectedParent,
      branch: data.branch,
      head: data.head,
    },
    observed: observedForDecision,
    capabilities: { nonForcingCleanupSupported: true },
  })

  if (decision.action === "release") {
    const updated = await updateWorktreeRecord(pass, worktreeRecord, { state: "cleaned", holdReason: null }, now, "clean")
    return { ok: true, action: "release", alreadyAbsent: true, record: updated }
  }
  if (decision.action !== "cleanup") {
    const holdReason = decision.reasons?.[0] ?? "cleanup_refused"
    await updateWorktreeRecord(pass, worktreeRecord, { state: "held", holdReason }, now, "hold")
    return { ok: false, action: decision.action, holdReason, reasons: decision.reasons ?? [] }
  }

  // Only remove disposable ignored dirs AFTER evaluateCleanup approved cleanup.
  if (disposableTopDirs.length > 0) {
    const realTree = safeRealpath(worktreePath)
    if (!realTree || !isPathInside(expectedParent, realTree)) {
      await updateWorktreeRecord(pass, worktreeRecord, { state: "held", holdReason: "outside_registered_root" }, now, "hold")
      return { ok: false, action: "refuse", holdReason: "outside_registered_root" }
    }
    for (const dirName of disposableTopDirs) {
      const target = path.join(realTree, dirName)
      if (!isPathInside(realTree, target)) continue
      const st = lstatSafe(target)
      if (st.exists && !st.stat.isSymbolicLink()) {
        await removeIgnoredDir(target)
      }
    }
  }

  try {
    // NEVER pass --force!
    await runGit(["-C", stationReg.root, "worktree", "remove", worktreePath])
  } catch (err) {
    const holdReason = "git_worktree_remove_failed"
    await updateWorktreeRecord(pass, worktreeRecord, { state: "held", holdReason }, now, "hold")
    return { ok: false, action: "refuse", holdReason, detail: String(err?.message ?? err).slice(0, 200) }
  }

  const updated = await updateWorktreeRecord(pass, worktreeRecord, { state: "cleaned", holdReason: null }, now, "clean")
  return { ok: true, action: "cleanup", record: updated }
}

/**
 * Saves dirty work from a failed run onto the worktree's isolated feature branch
 * and pushes it so work is preserved before holding. Refuses protected branches,
 * mismatched HEAD branches, and sensitive paths.
 */
export async function saveDirtyWorktreeBranch({
  pass,
  stationReg,
  worktreeRecord,
  baseBranch = "main",
  sensitivePaths = [],
  now = () => Date.now(),
  runGit = defaultRunGit,
}) {
  const data = worktreeRecord?.data
  if (!pass || !stationReg?.id || !data?.worktreePath || !data?.branch) {
    return { ok: false, reason: "invalid_save_args" }
  }
  if (["main", "master", baseBranch].includes(data.branch)) {
    return { ok: false, reason: "protected_branch_refused" }
  }
  try {
    const currentBranch = String(await runGit(["-C", data.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"])).trim()
    if (currentBranch && currentBranch !== "HEAD" && currentBranch !== data.branch) {
      await updateWorktreeRecord(pass, worktreeRecord, { state: "held", holdReason: "branch_mismatch" }, now, "save-fail")
      return { ok: false, pushed: false, reason: "branch_mismatch", expectedBranch: data.branch, currentBranch }
    }
    const statusRaw = String(await runGit(["-C", data.worktreePath, "status", "--porcelain=v1", "-uall"]))
    const dirtyLines = statusRaw.split("\n").filter((l) => l.trim().length > 0)
    for (const line of dirtyLines) {
      const filePart = line.slice(3).trim()
      const candidates = filePart.includes(" -> ") ? filePart.split(" -> ") : [filePart]
      if (candidates.some((p) => isDisallowedSensitivePath(p, sensitivePaths))) {
        await updateWorktreeRecord(pass, worktreeRecord, { state: "held", holdReason: "dirty_sensitive_file" }, now, "save-fail")
        return { ok: false, pushed: false, reason: "dirty_sensitive_file", branch: data.branch }
      }
    }
    await runGit(["-C", data.worktreePath, "add", "-A"])
    if (dirtyLines.length > 0) {
      await runGit(["-C", data.worktreePath, "commit", "-m", `chore(wip): save failed worktree ${data.ticket ?? data.branch}`])
    }
    await runGit(["-C", data.worktreePath, "push", "-u", "origin", data.branch])
  } catch (err) {
    await updateWorktreeRecord(pass, worktreeRecord, { state: "held", holdReason: "dirty_save_failed" }, now, "save-fail")
    return { ok: false, pushed: false, branch: data.branch, detail: String(err?.message ?? err).slice(0, 200) }
  }
  const updated = await updateWorktreeRecord(
    pass,
    worktreeRecord,
    { state: "held", savedBranch: data.branch, holdReason: "failed_dirty_work_saved" },
    now,
    "saved",
  )
  return { ok: true, pushed: true, branch: data.branch, record: updated }
}

export function getStationBoardPath(stationId, kitchenHome) {
  return path.join(kitchenHome, "state", sanitizeSlug(stationId), "board.json")
}

const lockOwner = token => `escoffier-${token}-${sha256Hex(os.hostname())}-`
const lockPrefix = token => `.board-${lockOwner(token)}`
const validToken = token => typeof token === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(token)

// Only a matching durable intent on this host can identify a dead writer.
// Never use lock age. The PID-specific directory also fences competing reapers:
// only the winner of its rmdir can remove the outer manager lock.
export function recoverRetirementLock(stationId, kitchenHome, token) {
  if (!validToken(token)) return false
  const lock = `${getStationBoardPath(stationId, kitchenHome)}.lock`
  const probe = lstatSafe(lock)
  if (!probe.exists) return !probe.error
  const privateDir = dir => {
    const stat = fs.lstatSync(dir)
    return stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077)
  }
  try {
    const parent = path.dirname(lock)
    if (fs.realpathSync(parent) !== path.dirname(getStationBoardPath(stationId, fs.realpathSync(kitchenHome)))) return
    // Accept only our exact relative link to a private sibling, or the previous
    // directory-only format. Never traverse a foreign link when reclaiming.
    const target = probe.stat.isSymbolicLink() ? fs.readlinkSync(lock) : null
    if (target !== null && (probe.stat.uid !== process.getuid() || !target.startsWith(lockPrefix(token)) ||
        !/^[A-Za-z0-9]{6}$/.test(target.slice(lockPrefix(token).length)))) return
    const root = target ? path.join(parent, target) : lock
    if (!privateDir(root)) return
    const names = fs.readdirSync(root)
    const prefix = lockOwner(token)
    if (names.length !== 1 || !names[0].startsWith(prefix)) return
    const pid = names[0].slice(prefix.length)
    if (!/^[1-9]\d{0,9}$/.test(pid)) return
    try { process.kill(Number(pid), 0); return } catch (err) { if (err.code !== "ESRCH") return }
    const marker = path.join(root, names[0])
    if (!privateDir(marker)) return
    const files = fs.readdirSync(marker)
    if (files.length) {
      if (files.length !== 1 || !/^archive-[a-f0-9]{64}$/.test(files[0])) return
      const staged = path.join(marker, files[0])
      const stat = fs.lstatSync(staged)
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
          files[0] !== `archive-${sha256Hex(fs.readFileSync(staged, "utf8"))}`) return
      fs.unlinkSync(staged)
    }
    fs.rmdirSync(marker)
    if (target) {
      if (fs.readlinkSync(lock) !== target) return
      fs.unlinkSync(lock)
    }
    fs.rmdirSync(root)
    return true
  } catch {
    // Missing, inaccessible or concurrently reclaimed: normal lock acquisition decides.
  }
}

// The manager uses mkdir(lock). Publish a fully marked private directory with
// symlink's atomic create-if-absent semantics: both contenders see EEXIST, and
// unlike rename this cannot replace an empty manager lock.
export async function retireFailedBoard({ stationId, kitchenHome, board, ticket, commit, now, token }) {
  const file = getStationBoardPath(stationId, kitchenHome)
  const lock = `${file}.lock`
  let root
  let marker
  const ownsLock = () => {
    try { return fs.readlinkSync(lock) === path.basename(root) } catch { return false }
  }
  let staged
  const blocked = reason => ({ ok: false, code: "blocked", reason })
  let locked = false
  let marked = false
  let prepared = false
  try {
    if (!validToken(token)) return blocked("invalid_retirement_token")
    const home = fs.realpathSync(kitchenHome)
    if (fs.realpathSync(file) !== getStationBoardPath(stationId, home)) return blocked("unsafe_board_file")
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1) return blocked("unsafe_board_file")
    root = fs.mkdtempSync(path.join(path.dirname(file), lockPrefix(token)))
    marker = path.join(root, `${lockOwner(token)}${process.pid}`)
    fs.mkdirSync(marker, { mode: 0o700 })
    marked = true
    const next = structuredClone(board)
    const entry = next.active[ticket]
    if (!entry || (next.stationId && next.stationId !== stationId)) return blocked("unverified_worktree_owner")
    next.updatedAt = new Date(now()).toISOString()
    next.history ??= []
    next.history.unshift({ ...entry, ticket, state: "FAILED", closedAt: next.updatedAt, retirementId: token })
    delete next.active[ticket]
    const archive = JSON.stringify(next, null, 2) + "\n"
    staged = path.join(marker, `archive-${sha256Hex(archive)}`)
    fs.writeFileSync(staged, archive, { flag: "wx", mode: 0o600 })
    prepared = true
    fs.symlinkSync(path.basename(root), lock, "dir")
    locked = true
    const fresh = readBoardReadOnly(stationId, kitchenHome)
    if (!fresh.ok || fresh.missing || JSON.stringify(fresh.board) !== JSON.stringify(board)) return blocked("board_changed")
    // Keep manager capacity occupied until the revision-guarded Pass write succeeds.
    const result = await commit()
    if (result.ok) {
      const current = readBoardReadOnly(stationId, kitchenHome)
      if (!ownsLock() || !current.ok || JSON.stringify(current.board) !== JSON.stringify(board)) return blocked("board_changed")
      fs.renameSync(staged, file)
      prepared = false
    }
    return result
  } catch (err) {
    return blocked(!locked && err.code === "EEXIST" ? "board_locked" : "board_retirement_failed")
  } finally {
    if (locked && ownsLock()) fs.unlinkSync(lock)
    if (prepared) fs.unlinkSync(staged)
    if (marked) fs.rmdirSync(marker)
    if (root) fs.rmdirSync(root)
  }
}

export function checkRetainedCheckout(stationReg, record) {
  const { worktreePath, branch } = record
  const probe = lstatSafe(worktreePath)
  if (probe.error || probe.exists) return { ok: false, reason: "retained_worktree", worktreePath }
  try {
    const ref = defaultRunGit(["-C", stationReg.root, "for-each-ref", "--format=%(refname)", `refs/heads/${branch}`])
    if (ref.trim()) return { ok: false, reason: "retained_branch", worktreePath, branch }
    return { ok: true }
  } catch {
    return { ok: false, reason: "unverifiable_worktree_git", worktreePath }
  }
}

function lstatSafe(targetPath) {
  try {
    return { exists: true, stat: fs.lstatSync(targetPath) }
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { exists: false, stat: null }
    }
    return { exists: false, error: true, code: err?.code ?? "EIO" }
  }
}

export function readBoardReadOnly(stationId, kitchenHome) {
  const boardPath = getStationBoardPath(stationId, kitchenHome)
  const probe = lstatSafe(boardPath)
  if (probe.error) {
    return { ok: false, reason: "unreadable_board_json", stationId }
  }
  if (!probe.exists) {
    return { ok: true, missing: true, board: { stationId, active: {}, history: [] }, boardPath }
  }
  if (probe.stat.isSymbolicLink() || !probe.stat.isFile()) {
    return { ok: false, reason: "unsafe_board_file", stationId }
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(boardPath, "utf8"))
    if (!isPlainObject(parsed) || !isPlainObject(parsed.active)) {
      return { ok: false, reason: "malformed_board_json", stationId }
    }
    if (parsed.history !== undefined && !Array.isArray(parsed.history)) {
      return { ok: false, reason: "malformed_board_history", stationId }
    }
    return { ok: true, missing: false, board: parsed, boardPath }
  } catch {
    return { ok: false, reason: "unreadable_board_json", stationId }
  }
}

export function resolveBoardTicketSource(ticket, stationReg, persistedTicketRecords, profile) {
  const recordKey = `${stationReg.id}:${ticket}`
  const persisted = persistedTicketRecords.get(recordKey)
  const legacySource = stationReg.legacy?.[ticket] ?? null

  if (persisted) {
    if (legacySource && legacySource !== persisted) {
      return { ok: false, reason: "conflicting_ticket_mapping", ticket }
    }
    return { ok: true, source: persisted }
  }

  if (legacySource) {
    return { ok: true, source: legacySource }
  }

  // Unambiguous Work Jira key + registered jiraSite
  if (profile === "work" && stationReg.jiraSite && JIRA_KEY_RE.test(ticket)) {
    return { ok: true, source: `jira:${stationReg.jiraSite.toLowerCase()}:${ticket.toUpperCase()}` }
  }

  // Unambiguous Home numeric GitHub issue + registered forgeRepo
  if (profile === "home" && stationReg.forgeRepo) {
    const numMatch = /^(?:gh-)?([1-9][0-9]*)$/i.exec(ticket)
    if (numMatch) {
      return { ok: true, source: `github:${stationReg.forgeRepo.toLowerCase()}#${numMatch[1]}` }
    }
  }

  // Direct sources or anything else require persisted or explicit legacy mapping; fail closed!
  return { ok: false, reason: "unknown_board_ticket_mapping", ticket, stationId: stationReg.id }
}

export function collectStationOccupancy({
  stationReg,
  profile,
  kitchenHome,
  records,
  readBoard = readBoardReadOnly,
}) {
  const occupied = []
  const seenSources = new Set()
  const entriesBySource = new Map()
  const passManagedSources = new Set()
  const passWorktreeRecords = new Map()
  const legacyBySource = new Map()

  for (const rec of records || []) {
    if (rec?.space !== WORKTREE_SPACE || rec?.data?.stationId !== stationReg.id) continue
    const source = rec.data.source
    if (typeof source !== "string" || !isValidSource(source)) continue
    if (rec.data.state !== "released") passManagedSources.add(source)
    passWorktreeRecords.set(source, rec)
    if (rec.data.state === "active" || rec.data.state === "held") {
      if (seenSources.has(source)) {
        return { ok: false, reason: "duplicate_board_source_collision", source, stationId: stationReg.id }
      }
      seenSources.add(source)
      occupied.push(source)
      entriesBySource.set(source, {
        ticket: rec.data.ticket ?? rec.data.orderId ?? source,
        entry: rec.data,
        fromPass: true,
        record: rec,
      })
    }
  }

  const loaded = readBoard(stationReg.id, kitchenHome)
  if (!loaded.ok) return loaded

  const persistedTicketRecords = ticketSources(records)

  for (const [ticket, entry] of Object.entries(loaded.board.active)) {
    const resolved = resolveBoardTicketSource(ticket, stationReg, persistedTicketRecords, profile)
    if (!resolved.ok) return resolved
    if (legacyBySource.has(resolved.source)) return { ok: false, reason: "duplicate_board_source_collision" }
    legacyBySource.set(resolved.source, { ticket, entry })
    // Authoritative Pass worktree record exists for this source: ignore legacy board.json entry.
    if (passManagedSources.has(resolved.source)) continue
    if (!isValidSource(resolved.source)) {
      return { ok: false, reason: "invalid_resolved_board_source", ticket, source: resolved.source }
    }
    if (seenSources.has(resolved.source)) {
      return { ok: false, reason: "duplicate_board_source_collision", source: resolved.source, stationId: stationReg.id }
    }
    seenSources.add(resolved.source)
    occupied.push(resolved.source)
    entriesBySource.set(resolved.source, { ticket, entry })
  }

  return {
    ok: true,
    missing: Boolean(loaded.missing),
    occupied,
    entriesBySource,
    passWorktreeRecords,
    legacyBySource,
    board: loaded.board,
  }
}

export function ticketSources(records) {
  const tickets = new Map()
  for (const rec of records ?? []) {
    if (rec.space === "ticket" && typeof rec.key === "string" && typeof rec.data?.source === "string") tickets.set(rec.key, rec.data.source)
  }
  return tickets
}

export function collectProfileOccupancy({
  stationsById,
  profile,
  kitchenHome,
  records,
  readBoard = readBoardReadOnly,
}) {
  const byStation = new Map()
  const sourceOwners = new Map()

  for (const [stationId, stationReg] of stationsById.entries()) {
    const res = collectStationOccupancy({
      stationReg,
      profile,
      kitchenHome,
      records,
      readBoard,
    })
    if (!res.ok) return res
    byStation.set(stationId, res)
    for (const source of res.occupied) {
      if (sourceOwners.has(source)) {
        return {
          ok: false,
          reason: "cross_station_board_collision",
          source,
          stations: [sourceOwners.get(source), stationId],
        }
      }
      sourceOwners.set(source, stationId)
    }
  }

  return { ok: true, byStation, sourceOwners }
}

function defaultInspectWorktreeGit(worktreePath) {
  const branch = execFileSync("git", ["-C", worktreePath, "rev-parse", "--abbrev-ref", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
  const head = execFileSync("git", ["-C", worktreePath, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
  const status = execFileSync(
    "git",
    ["-C", worktreePath, "status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
  return { branch, head, dirtyLines: status.split("\n").filter((l) => l.length > 0) }
}

function parseGitWorktreePorcelain(stdout) {
  const entries = []
  let current = null
  for (const line of String(stdout).split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current)
      current = { path: line.slice("worktree ".length).trim(), branch: null }
    } else if (line.startsWith("branch ") && current) {
      current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "")
    }
  }
  if (current) entries.push(current)
  return entries
}

function defaultListGitWorktrees(repoRoot) {
  if (!repoRoot) return { ok: true, entries: [] }
  const dotGit = lstatSafe(path.join(repoRoot, ".git"))
  if (dotGit.error) return { ok: false, reason: "unverifiable_git_worktree_list" }
  if (!dotGit.exists) return { ok: true, entries: [] }
  try {
    const out = execFileSync("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
    return { ok: true, entries: parseGitWorktreePorcelain(out) }
  } catch {
    return { ok: false, reason: "unverifiable_git_worktree_list" }
  }
}

function inspectExistingTreePath({
  worktreePath,
  stationReg,
  expectedBranch,
  expectedHead,
  kitchenHome,
  inspectGit,
  orphanMode = false,
}) {
  const probe = lstatSafe(worktreePath)
  if (probe.error) {
    return { ok: false, reason: "unverifiable_worktree_filesystem", worktreePath }
  }
  if (!probe.exists) {
    return { ok: true, absent: true }
  }
  if (probe.stat.isSymbolicLink()) {
    return { ok: false, reason: "symlink_worktree_path", worktreePath }
  }

  const realTree = safeRealpath(worktreePath)
  const expectedParent = safeRealpath(path.join(kitchenHome, "worktrees"))
  if (!realTree) {
    return { ok: false, reason: "unverifiable_worktree_path", worktreePath }
  }
  if (stationReg?.root && realTree === stationReg.root) {
    return { ok: false, reason: "primary_checkout_forbidden", worktreePath }
  }
  if (!expectedParent || !isPathInside(expectedParent, realTree)) {
    return { ok: false, reason: "unregistered_worktree_path", worktreePath }
  }

  let gitInfo
  try {
    gitInfo = inspectGit(realTree)
  } catch {
    return {
      ok: false,
      reason: orphanMode ? "orphan_worktree_exists" : "unverifiable_worktree_git",
      worktreePath,
    }
  }

  if (expectedBranch && gitInfo.branch !== expectedBranch) {
    return { ok: false, reason: "mismatched_worktree_branch", expectedBranch, observedBranch: gitInfo.branch }
  }
  if (expectedHead && gitInfo.head !== expectedHead) {
    return { ok: false, reason: "mismatched_worktree_head", expectedHead, observedHead: gitInfo.head }
  }
  if (!Array.isArray(gitInfo.dirtyLines) || gitInfo.dirtyLines.length > 0) {
    return { ok: false, reason: "dirty_or_ignored_worktree", count: gitInfo.dirtyLines?.length ?? -1, worktreePath }
  }

  return {
    ok: false,
    reason: orphanMode ? "orphan_worktree_exists" : "supervised_cleanup_required",
    worktreePath,
    clean: true,
  }
}

function branchSafety(git, head, failed) {
  const containing = ref => git("--no-replace-objects", "for-each-ref", `--contains=${head}`, "--format=%(refname)", ref)
  if (!containing("refs/remotes/origin/")) return "unpushed_commits"
  const base = `refs/remotes/origin/${failed.baseBranch}`
  if (failed.work === "none" && containing(base) !== base) return "declare_unmerged_work_preserved"
  return null
}

function onlyDisposableIgnored(tree, lines, sensitivePaths) {
  if (!lines.every(line => DISPOSABLE_IGNORED_PREFIXES.some(dir => line === `!! ${dir}/`))) return false
  // Porcelain collapses ignored directories. Check their contents too; a
  // large dependency install can exceed execFileSync's default 1 MiB.
  try {
    const paths = execFileSync("git", ["-C", tree, "ls-files", "--others", "--ignored", "--exclude-standard", "-z"],
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] })
    const files = paths.split("\0").filter(Boolean)
    // A nested repository can still be collapsed to "dist/sub/" here.
    return files.length > 0 && !matchPaths(files, sensitivePaths).length &&
      files.every(file => !file.endsWith("/") && isSafeDisposableIgnored(file, sensitivePaths))
  } catch {
    return false
  }
}

// Retire the slot, not the files or branch. Even a writer racing the final
// inspection cannot lose work. Only the owning repo's linked checkout qualifies.
function verifyFailedTree({ stationReg, boardEntry: entry, failed, stationWorktreesDir, expectedBranch, expectedHead, kitchenHome }) {
  const { worktreePath, branch } = entry
  const slug = sanitizeSlug(failed.ticket)
  const refuse = reason => ({ ok: false, reason, worktreePath })
  if (!slug || slug === "." || slug === ".." || !path.isAbsolute(worktreePath) ||
      path.basename(worktreePath) !== slug || branch !== `chef/${sanitizeSlug(stationReg.id)}/${slug}` ||
      (entry.ticket && entry.ticket !== failed.ticket) || (expectedBranch && branch !== expectedBranch) ||
      (entry.orderId && entry.orderId !== failed.orderId) || (entry.nodeId && entry.nodeId !== failed.nodeId) ||
      (entry.source && entry.source !== failed.source) || (entry.stationId && entry.stationId !== stationReg.id) ||
      !(failed.fromPass ? ["active", "held"] : ["ESCALATED", "FAILED"]).includes(entry.state)) {
    return refuse("unverified_worktree_owner")
  }
  const hasPr = entry.pr || entry.prUrl || failed.hasPr
  if (hasPr && failed.work) return refuse("pr_present")
  if ((entry.activeCooks ?? 0) !== 0) return refuse("active_cooks")
  const parent = safeRealpath(stationWorktreesDir) ?? stationWorktreesDir
  if (![stationWorktreesDir, parent].includes(path.dirname(worktreePath))) return refuse("unregistered_worktree_path")
  let inspected
  const check = inspectExistingTreePath({
    worktreePath, stationReg, expectedBranch: branch, expectedHead, kitchenHome,
    inspectGit: tree => (inspected = defaultInspectWorktreeGit(tree)),
  })
  const dirty = check.reason === "dirty_or_ignored_worktree"
  if (!check.absent && !check.clean && !dirty) return check
  try {
    const git = (...args) => defaultRunGit(["-C", stationReg.root, ...args]).trim()
    const ref = `refs/heads/${branch}`
    const head = git("for-each-ref", "--format=%(objectname)", ref)
    if (!head && check.absent) return hasPr ? { ...check, unsaved: "pr_present" } : check
    if (!/^[0-9a-f]{40,64}$/.test(head) || (expectedHead && head !== expectedHead)) return refuse("unverified_branch_head")
    if (!check.absent) {
      const treeGit = (...args) => defaultRunGit(["-C", worktreePath, ...args]).trim()
      if (!fs.lstatSync(path.join(worktreePath, ".git")).isFile() ||
          treeGit("rev-parse", "--path-format=absolute", "--git-common-dir") !== git("rev-parse", "--path-format=absolute", "--git-common-dir") ||
          treeGit("rev-parse", "HEAD") !== head || /^[a-zS] /m.test(treeGit("ls-files", "-v"))) return refuse("unverified_worktree_git")
    }
    const unsafeFiles = dirty && (failed.work || !onlyDisposableIgnored(worktreePath, inspected.dirtyLines, failed.sensitivePaths))
    const unsaved = hasPr ? "pr_present" : unsafeFiles ? check.reason : branchSafety(git, head, failed)
    if (unsaved === "declare_unmerged_work_preserved") return refuse(unsaved)
    return { ok: true, absent: check.absent, unsaved, saved: !unsaved }
  } catch {
    return refuse("unverifiable_worktree_git")
  }
}

function collectSourceEvidence({ source, stationReg, profile, records, board }) {
  const persistedTicketRecords = new Map()
  const mappedTickets = new Set()
  const prefix = `${stationReg.id}:`

  for (const rec of records || []) {
    if (rec?.space === "ticket" && typeof rec.key === "string" && typeof rec.data?.source === "string") {
      persistedTicketRecords.set(rec.key, rec.data.source)
      if (rec.key.startsWith(prefix) && rec.data.source === source) {
        mappedTickets.add(rec.key.slice(prefix.length))
      }
    }
  }

  for (const [ticket, mappedSource] of Object.entries(stationReg.legacy || {})) {
    if (mappedSource === source) {
      mappedTickets.add(ticket)
    }
  }

  const archivedWorktreePaths = new Set()
  if (board && board.history !== undefined) {
    if (!Array.isArray(board.history)) {
      return { ok: false, reason: "malformed_board_history" }
    }
    for (const entry of board.history) {
      if (!isPlainObject(entry)) continue
      let matches = entry.source === source
      if (!matches && typeof entry.ticket === "string" && entry.ticket.length > 0) {
        const res = resolveBoardTicketSource(entry.ticket, stationReg, persistedTicketRecords, profile)
        if (res.ok && res.source === source) {
          matches = true
        }
      }
      if (matches) {
        if (typeof entry.ticket === "string" && entry.ticket.length > 0) {
          mappedTickets.add(entry.ticket)
        }
        if (typeof entry.worktreePath === "string" && entry.worktreePath.length > 0) {
          archivedWorktreePaths.add(entry.worktreePath)
        }
      }
    }
  }

  const candidateSlugs = new Set()
  for (const t of mappedTickets) {
    const slug = sanitizeSlug(t)
    if (slug) candidateSlugs.add(slug)
  }

  const ghMatch = GITHUB_SOURCE_RE.exec(source)
  if (ghMatch) {
    const num = ghMatch[2]
    candidateSlugs.add(num)
    candidateSlugs.add(`gh-${num}`)
  }

  const jiraMatch = JIRA_SOURCE_RE.exec(source)
  if (jiraMatch) {
    const slug = sanitizeSlug(jiraMatch[2])
    if (slug) candidateSlugs.add(slug)
  }

  const directMatch = DIRECT_SOURCE_RE.exec(source) ?? ADMIN_SOURCE_RE.exec(source)
  const buildMatch = BUILD_SOURCE_RE.exec(source)
  if (buildMatch) candidateSlugs.add(buildTicket(buildMatch[1], buildMatch[2]))
  if (directMatch) {
    const [, orderId, nodeId] = directMatch
    for (const raw of [`${orderId}-${nodeId}`, orderId, source]) {
      const slug = sanitizeSlug(raw)
      if (slug) candidateSlugs.add(slug)
    }
  }

  return {
    ok: true,
    persistedTicketRecords,
    mappedTickets,
    archivedWorktreePaths,
    candidateSlugs,
  }
}

/**
 * Verifies whether a terminal node can safely release its Pass slot.
 * NEVER invokes forced worktree cleanup (`cleanupWorktree` / `git branch -D` / `rm -rf`).
 * Requires positive absence verification except for an owned, saved failed checkout:
 * checks active board entries, archived board history, ticket/legacy mappings, worktree
 * directories, symlinks (including dangling symlinks), orphan dirty worktrees, and git worktree list.
 */
export function verifySafeForRelease({
  source,
  stationReg,
  profile = null,
  boardEntry = null,
  board = null,
  boardMissing = false,
  records = [],
  deliveryRecord = null,
  expectedBranch,
  expectedHead,
  kitchenHome,
  inspectGit = defaultInspectWorktreeGit,
  listGitWorktrees = defaultListGitWorktrees,
  failed = null,
}) {
  if (!stationReg?.id || !kitchenHome) {
    return { ok: false, reason: "unverifiable_release_context" }
  }
  // A missing board cannot erase a PR checkpoint or identify a checkout.
  if (failed?.hasPr && !boardEntry) {
    return { ok: false, reason: "pr_present", needsReconciliation: true, worktreePath: null }
  }

  // 1. Only a verified failed attempt can retire an active entry.
  if (boardEntry && !failed) {
    const worktreePath = boardEntry.worktreePath
    if (!worktreePath || typeof worktreePath !== "string") {
      return { ok: false, reason: "unverifiable_board_entry" }
    }
    const probe = lstatSafe(worktreePath)
    if (probe.error) {
      return { ok: false, reason: "unverifiable_worktree_filesystem", worktreePath }
    }
    if (!probe.exists) {
      // Worktree is absent on disk; still require board entry to be finalized (moved out of active)
      return { ok: false, reason: "board_entry_still_active", worktreePath }
    }
    return inspectExistingTreePath({
      worktreePath,
      stationReg,
      expectedBranch,
      expectedHead,
      kitchenHome,
      inspectGit,
      orphanMode: false,
    })
  }

  // 2. Collect all associated mappings, archived history paths, and candidate slugs
  const ev = collectSourceEvidence({ source, stationReg, profile, records, board })
  if (!ev.ok) return ev

  const stationSlug = sanitizeSlug(stationReg.id)
  const worktreesRoot = path.join(kitchenHome, "worktrees")
  const stationWorktreesDir = path.join(worktreesRoot, stationSlug)

  // 3. Validate worktrees root & station worktrees directory are never symlinks or non-directories
  const rootProbe = lstatSafe(worktreesRoot)
  if (rootProbe.error) {
    return { ok: false, reason: "unverifiable_worktree_filesystem", path: worktreesRoot }
  }
  if (rootProbe.exists) {
    if (rootProbe.stat.isSymbolicLink() || !rootProbe.stat.isDirectory()) {
      return { ok: false, reason: "unsafe_worktrees_root", path: worktreesRoot }
    }
  }

  const stationDirProbe = lstatSafe(stationWorktreesDir)
  if (stationDirProbe.error) {
    return { ok: false, reason: "unverifiable_worktree_filesystem", path: stationWorktreesDir }
  }
  if (stationDirProbe.exists) {
    if (stationDirProbe.stat.isSymbolicLink() || !stationDirProbe.stat.isDirectory()) {
      return { ok: false, reason: "unsafe_station_worktrees_dir", path: stationWorktreesDir }
    }
  }

  let retainedPath = null
  let unsaved = null
  let savedBranch = false
  if (failed && boardEntry) {
    if (typeof boardEntry.worktreePath !== "string") return { ok: false, reason: "unverifiable_board_entry" }
    const result = verifyFailedTree({ stationReg, boardEntry, failed, stationWorktreesDir, expectedBranch, expectedHead, kitchenHome })
    if (!result.ok) return result
    unsaved = result.unsaved
    savedBranch = result.saved
    if (!result.absent) {
      retainedPath = safeRealpath(boardEntry.worktreePath)
      if (!retainedPath) return { ok: false, reason: "worktree_changed" }
    }
  }

  // 4. Positive absence check on EVERY archived board.history worktreePath for this source
  for (const archivedPath of ev.archivedWorktreePaths) {
    const check = inspectExistingTreePath({
      worktreePath: archivedPath,
      stationReg,
      expectedBranch,
      expectedHead,
      kitchenHome,
      inspectGit,
      orphanMode: true,
    })
    if (!check.ok) return check
  }

  // 5. Positive absence check on EVERY candidate path under <kitchenHome>/worktrees/<stationSlug>/
  const hasMappedEvidence =
    ev.mappedTickets.size > 0 ||
    ev.archivedWorktreePaths.size > 0 ||
    deliveryRecord?.data?.ref != null ||
    ["claimed", "worktree-ready", "pr-open"].includes(deliveryRecord?.data?.outcome)
  const isPureDirectReportOnly = (isDirectSource(source) || isAdminSource(source)) && !hasMappedEvidence

  if (stationDirProbe.exists) {
    for (const slug of ev.candidateSlugs) {
      const candidatePath = path.join(stationWorktreesDir, slug)
      if (retainedPath && safeRealpath(candidatePath) === retainedPath) continue
      const check = inspectExistingTreePath({
        worktreePath: candidatePath,
        stationReg,
        expectedBranch,
        expectedHead,
        kitchenHome,
        inspectGit,
        orphanMode: true,
      })
      if (!check.ok) return check
    }

    // Scan the station worktrees directory for symlinks, case-insensitive matches, or unknown orphans
    let dirEntries
    try {
      dirEntries = fs.readdirSync(stationWorktreesDir)
    } catch {
      return { ok: false, reason: "unverifiable_worktree_filesystem", path: stationWorktreesDir }
    }

    const activeTicketSlugs = new Set(
      Object.keys(board?.active || {}).map((t) => sanitizeSlug(t)).filter(Boolean),
    )

    for (const name of dirEntries) {
      const entryPath = path.join(stationWorktreesDir, name)
      const entryProbe = lstatSafe(entryPath)
      if (entryProbe.error) {
        return { ok: false, reason: "unverifiable_worktree_filesystem", path: entryPath }
      }
      if (entryProbe.exists && entryProbe.stat.isSymbolicLink()) {
        return { ok: false, reason: "symlink_in_station_worktrees", path: entryPath }
      }

      const lower = name.toLowerCase()
      if (retainedPath && safeRealpath(entryPath) === retainedPath) continue
      if (ev.candidateSlugs.has(lower)) {
        const check = inspectExistingTreePath({
          worktreePath: entryPath,
          stationReg,
          expectedBranch,
          expectedHead,
          kitchenHome,
          inspectGit,
          orphanMode: true,
        })
        if (!check.ok) return check
      }

      // Check if directory entry name resolves to this source via ticket/legacy/tracker rules
      const resolved = resolveBoardTicketSource(name, stationReg, ev.persistedTicketRecords, profile)
      if (resolved.ok && resolved.source === source) {
        const check = inspectExistingTreePath({
          worktreePath: entryPath,
          stationReg,
          expectedBranch,
          expectedHead,
          kitchenHome,
          inspectGit,
          orphanMode: true,
        })
        if (!check.ok) return check
      }

      // If board.json is missing/deleted and non-pure-direct work sees any unmapped/unknown
      // directory under the station's worktrees dir, preserve the hold rather than guessing!
      if (!isPureDirectReportOnly && (boardMissing || !activeTicketSlugs.has(lower))) {
        if (!resolved.ok) {
          return { ok: false, reason: "unknown_orphan_worktrees_present", path: entryPath }
        }
      }
    }
  }

  // 6. Check git worktree list when repo is a git repo (catches out-of-band orphan worktrees)
  const gitList = listGitWorktrees(stationReg.root)
  if (!gitList?.ok) {
    return { ok: false, reason: gitList?.reason ?? "unverifiable_git_worktree_list" }
  }
  const realRepoRoot = safeRealpath(stationReg.root) ?? stationReg.root
  let registered = false
  for (const wt of gitList.entries || []) {
    if (!wt?.path) continue
    const realWt = safeRealpath(wt.path) ?? wt.path
    if (realWt === realRepoRoot) continue
    if (retainedPath && realWt === retainedPath && wt.branch === boardEntry.branch) {
      registered = true
      continue
    }
    const wtBase = path.basename(wt.path).toLowerCase()
    const branchPrefix = `chef/${stationSlug}/`
    const branchTicket =
      typeof wt.branch === "string" && wt.branch.startsWith(branchPrefix)
        ? wt.branch.slice(branchPrefix.length).toLowerCase()
        : null
    if (
      ev.archivedWorktreePaths.has(wt.path) ||
      ev.candidateSlugs.has(wtBase) ||
      (branchTicket && ev.candidateSlugs.has(branchTicket))
    ) {
      return { ok: false, reason: "orphan_git_worktree_exists", worktreePath: wt.path, branch: wt.branch }
    }
  }

  if (retainedPath && !registered) return { ok: false, reason: "unregistered_worktree_path", worktreePath: retainedPath }
  // Removing a checkout does not remove its branch. Check every failed
  // attempt, even without a ticket disposition or active board entry.
  if (failed && lstatSafe(path.join(stationReg.root, ".git")).exists) {
    const git = (...args) => defaultRunGit(["-C", stationReg.root, ...args]).trim()
    try {
      for (const slug of ev.candidateSlugs) {
        const branch = `chef/${stationSlug}/${slug}`
        if (branch === boardEntry?.branch) continue
        const head = git("for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`)
        if (!head) continue
        if (!/^[0-9a-f]{40,64}$/.test(head)) return { ok: false, reason: "unverified_branch_head" }
        const reason = branchSafety(git, head, failed)
        if (reason) return { ok: false, reason, branch, worktreePath: null, needsReconciliation: true }
        savedBranch = true
      }
    } catch {
      return { ok: false, reason: "unverifiable_worktree_git" }
    }
  }
  if (unsaved && !retainedPath) {
    return { ok: false, reason: unsaved, branch: boardEntry.branch, worktreePath: null, needsReconciliation: true }
  }
  if (unsaved) return { ok: false, reason: unsaved, worktreePath: boardEntry.worktreePath, needsSave: true }
  if (failed?.work === "preserved" && !savedBranch) return { ok: false, reason: "preserved_branch_not_verified" }
  if (retainedPath) return { ok: true, mode: "verified_saved" }
  return { ok: true, mode: isPureDirectReportOnly ? "direct_no_tree" : "verified_absent" }
}
