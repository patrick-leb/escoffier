import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { promisify } from "node:util"
import { FORGE_REPO_RE, hasOnlyAllowedKeys, isAdminSource, isPlainObject, serverWide, sha256Hex } from "./constants.js"
import { verifyStationCaller } from "./sessions.js"
import { scrubSecrets } from "./knowledge.js"

export const ADMIN_GRANTS = Object.freeze(["update", "close"])
const MAX_OPERATIONS = 20
const MAX_ITEMS = 200
const MAX_LISTED = 1000
const CLOCK_SKEW_MS = 60_000
const PATHS = { issue: "issues", milestone: "milestones" }
const FIELDS = {
  issue: ["title", "body", "state", "stateReason", "milestone", "labels", "assignees", "blockedBy"],
  milestone: ["title", "body", "state", "dueOn"],
}

/** The only GitHub writer. Endpoints and methods are built in this file; bodies go through stdin. */
export async function runAdminForge(args, input) {
  const running = promisify(execFile)("gh", args, { timeout: 30_000, maxBuffer: 32 * 1024 * 1024 })
  running.child.stdin.on("error", () => {}) // a missing or crashed gh already rejects `running`
  running.child.stdin.end(input)
  return (await running).stdout
}

const text = (value) => value.replace(/\r\n/g, "\n").trim()
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase()
const includesAll = (list, wanted) => wanted.every((w) => list.some((v) => same(v, w)))
const isList = (value, max, test) => Array.isArray(value) && value.length <= max && value.every(test)
const isNumber = (value) => Number.isSafeInteger(value) && value > 0
const isShortText = (max) => (value) => typeof value === "string" && value.trim().length > 0 && value.length <= max
const marker = (id) => `\n\n<!-- pass-admin:${id} -->`
const MAX_COMMENT = 65_536 - marker("0".repeat(36)).length

function parseBlockerRef(value) {
  if (isNumber(value)) return { repo: null, number: value }
  if (typeof value !== "string") return null
  const match = /^(.+)#([1-9]\d*)$/.exec(value)
  if (!match || !FORGE_REPO_RE.test(match[1])) return null
  const number = Number(match[2])
  return isNumber(number) ? { repo: match[1].toLowerCase(), number } : null
}

function normalizeBlocker(value, ownRepo) {
  const ref = parseBlockerRef(value)
  if (!ref) return null
  return !ref.repo || same(ref.repo, ownRepo) ? ref.number : `${ref.repo}#${ref.number}`
}

function blockerReposFor(policy, stationReg) {
  const repos = new Set()
  if (typeof stationReg?.forgeRepo === "string") repos.add(stationReg.forgeRepo.toLowerCase())
  if (policy?.stationsById) {
    for (const [id, reg] of policy.stationsById) {
      const manifest = policy.manifestsById?.get(id)
      if (policy.manifestsById && manifest?.forge?.type !== "github") continue
      if (typeof reg?.forgeRepo === "string" && FORGE_REPO_RE.test(reg.forgeRepo)) {
        repos.add(reg.forgeRepo.toLowerCase())
      }
    }
  }
  return [...repos]
}

const CHECKS = {
  title: isShortText(256),
  body: (v) => typeof v === "string" && v.length <= 65_536,
  state: (v) => v === "open" || v === "closed",
  stateReason: (v) => v === "completed" || v === "not_planned",
  milestone: (v) => v === null || isShortText(256)(v),
  labels: (v) => isList(v, 100, isShortText(50)),
  assignees: (v) => isList(v, 10, (a) => typeof a === "string" && /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(a)),
  blockedBy: (v) => isList(v, 50, (item) => parseBlockerRef(item) !== null),
  dueOn: (v) => v === null || (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v))),
}

function invalidOperation(op) {
  if (!isPlainObject(op) || !Object.hasOwn(FIELDS, op.type)) return "invalid_type"
  if (!hasOnlyAllowedKeys(op, new Set(["type", "number", "withdraw", "comment", ...FIELDS[op.type]]))) return "unknown_field"
  if (op.number !== undefined && !isNumber(op.number)) return "invalid_number"
  if (op.number === undefined && op.title === undefined) return "number_or_title_required"
  if (op.state !== undefined && op.number === undefined) return "state_needs_number"
  if (op.stateReason !== undefined && op.state !== "closed") return "stateReason_needs_closed"
  if (op.comment !== undefined && (op.type !== "issue" || !op.number || op.withdraw || !isShortText(MAX_COMMENT)(op.comment))) return "invalid_comment"
  const wanted = FIELDS[op.type].filter((field) => op[field] !== undefined)
  if (op.withdraw !== undefined) {
    const alone = op.withdraw === true && wanted.length === (op.number === undefined ? 1 : 0)
    return alone && (op.title === undefined || CHECKS.title(op.title)) ? null : "withdraw_takes_only_a_number_or_title"
  }
  if (wanted.length === 0 && !op.comment) return "nothing_to_change"
  const wrong = wanted.find((field) => !CHECKS[field](op[field]))
  return wrong ? `invalid_${wrong}` : null
}

const keyOf = ({ type, number, title }) => (number ? `${type}#${number}` : `${type}:${title}`)
const wantedOf = (op) => Object.fromEntries(FIELDS[op.type].filter((f) => op[f] !== undefined).map((f) => [f, op[f]]))

function observe(type, raw) {
  const shared = { title: raw.title, body: text(raw.body ?? raw.description ?? ""), state: raw.state }
  return type === "milestone"
    ? { ...shared, dueOn: raw.due_on?.slice(0, 10) ?? null }
    : {
        ...shared,
        stateReason: raw.state_reason,
        milestone: raw.milestone?.title ?? null,
        labels: (raw.labels ?? []).map((l) => l.name ?? l),
        assignees: (raw.assignees ?? []).map((a) => a.login),
      }
}

/** Fields that differ. A bot or a person may add labels, so extra list entries count only when `exact`. */
function differences(wanted, actual, exact = false) {
  return Object.keys(wanted).filter((field) => {
    if (!Array.isArray(wanted[field])) return wanted[field] !== actual[field]
    return !includesAll(actual[field], wanted[field]) || (exact && !includesAll(wanted[field], actual[field]))
  })
}

// Provider text never leaves here: only the status and GitHub's own field and error codes.
function failure(error) {
  if (error?.adminReason) return { reason: error.adminReason, stop: false }
  const status = /\(HTTP (\d{3})\)/.exec(String(error?.stderr ?? error?.message ?? ""))?.[1]
  if (!status) return { reason: "github_unreachable", stop: true }
  let details = []
  try {
    details = JSON.parse(error.stdout).errors.map((e) => [e.field, e.code].filter((v) => /^\w{1,40}$/.test(v)).join("_"))
  } catch {
    // Most errors carry no field list.
  }
  return { reason: [`github_${status}`, ...details.filter(Boolean).slice(0, 3)].join(":"), stop: !["404", "410", "422"].includes(status) }
}

function refuse(reason) {
  return Object.assign(new Error(reason), { adminReason: reason })
}

function createRepository({ repo, allowedBlockerRepos, run, pause }) {
  const site = `https://github.com/${repo}/`
  const ownRepo = repo.toLowerCase()
  const allowedRepos = new Set([ownRepo, ...(allowedBlockerRepos ?? []).map((r) => String(r).toLowerCase())])
  const lists = new Map()

  async function call(method, endpoint, body) {
    if (method !== "GET") await pause()
    const args = ["api", endpoint, "-X", method, ...(body ? ["--input", "-"] : [])]
    const out = await run(args, body ? JSON.stringify(body) : undefined)
    return out.trim() ? JSON.parse(out) : null
  }
  const api = (method, path, body) => call(method, `repos/${repo}/${path}`, body)
  const isHere = (raw) => typeof raw?.html_url === "string" && raw.html_url.toLowerCase().startsWith(site.toLowerCase())
  const repoOfUrl = (url) => {
    if (typeof url !== "string") return null
    const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\//i.exec(url)
    return match ? match[1].toLowerCase() : null
  }
  const blockerKeyOf = (raw) => {
    const blockerRepo = repoOfUrl(raw?.html_url)
    if (!blockerRepo || !allowedRepos.has(blockerRepo) || !isNumber(raw?.number)) return null
    return blockerRepo === ownRepo ? raw.number : `${blockerRepo}#${raw.number}`
  }

  const repository = {
    url: (type, number) => `${site}${type === "issue" ? "issues" : "milestone"}/${number}`,
    api,
    async read(type, number) {
      const raw = await api("GET", `${PATHS[type]}/${number}`)
      // GitHub redirects a transferred issue to its new repository, and lists pull requests as issues.
      if (!isHere(raw) || raw.number !== number) throw refuse("outside_station_repository")
      if (raw.pull_request) throw refuse("is_a_pull_request")
      return raw
    },
    async readExternalIssue(targetRepo, number) {
      const normalized = String(targetRepo).toLowerCase()
      if (!allowedRepos.has(normalized)) throw refuse("unregistered_blocker_repo")
      const raw = await call("GET", `repos/${normalized}/issues/${number}`)
      const targetSite = `https://github.com/${normalized}/`
      if (typeof raw?.html_url !== "string" || !raw.html_url.toLowerCase().startsWith(targetSite) || raw.number !== number) {
        throw refuse("outside_station_repository")
      }
      if (raw.pull_request) throw refuse("is_a_pull_request")
      return raw
    },
    // shortcut: a same-title issue older than the newest 1,000 issues and pull requests is not seen, use GitHub search if a backlog gets that big.
    async list(type) {
      if (!lists.has(type)) {
        const all = []
        const order = type === "issue" ? "&sort=created&direction=desc" : ""
        for (let page = 1; all.length < MAX_LISTED; page++) {
          const found = await api("GET", `${PATHS[type]}?state=all${order}&per_page=100&page=${page}`)
          all.push(...found)
          if (found.length < 100) break
        }
        lists.set(type, all.filter((raw) => !raw.pull_request))
      }
      return lists.get(type)
    },
    async me() {
      return (repository.login ??= (await call("GET", "user")).login)
    },
    async blockers(number) {
      const raw = await api("GET", `issues/${number}/dependencies/blocked_by?per_page=100`)
      return raw.flatMap((entry) => {
        const blockerKey = blockerKeyOf(entry)
        return blockerKey === null ? [] : [{ ...entry, blockerKey }]
      })
    },
    async setBlockers(number, wanted) {
      const current = await repository.blockers(number)
      for (const blocker of wanted.filter((w) => !current.some((c) => c.blockerKey === w))) {
        const ref = parseBlockerRef(blocker)
        const { id } = ref?.repo && ref.repo !== ownRepo
          ? await repository.readExternalIssue(ref.repo, ref.number)
          : await repository.read("issue", ref?.number ?? blocker)
        await api("POST", `issues/${number}/dependencies/blocked_by`, { issue_id: id })
      }
      for (const { id } of current.filter((c) => !wanted.includes(c.blockerKey))) {
        await api("DELETE", `issues/${number}/dependencies/blocked_by/${id}`)
      }
    },
    async observe(type, number, wanted) {
      const actual = observe(type, await repository.read(type, number))
      if (wanted.blockedBy) actual.blockedBy = (await repository.blockers(number)).map((b) => b.blockerKey)
      return actual
    },
  }
  return repository
}

async function requestBody(repository, wanted, type) {
  const { body, state, stateReason, milestone, dueOn, blockedBy, ...rest } = wanted
  const request = { ...rest }
  if (body !== undefined) request[type === "issue" ? "body" : "description"] = body
  if (state !== undefined) request.state = state
  if (stateReason) {
    request.state = "closed"
    request.state_reason = stateReason
  }
  // Noon keeps the day the same in GitHub's own time zone.
  if (dueOn !== undefined) request.due_on = dueOn && `${dueOn}T12:00:00Z`
  if (milestone !== undefined) {
    const found = milestone && (await repository.list("milestone")).find((m) => m.title === milestone)
    if (milestone && !found) throw refuse("milestone_not_found")
    request.milestone = found ? found.number : null
  }
  return request
}

/** What `done` must still find on GitHub. The body is kept as a digest, so receipts stay small. */
const expectedOf = (op) => ({ ...wantedOf(op), ...(op.body === undefined ? {} : { body: sha256Hex(op.body) }) })

/** A create whose answer was lost: it must match what this order sent, or it is somebody else's item. */
async function findLost(repository, { type, title, written }) {
  if (!written) return undefined
  const recent = (await repository.list(type)).filter((raw) =>
    raw.title === title &&
    sha256Hex(observe(type, raw).body) === written.body &&
    Date.parse(raw.created_at) >= written.at - CLOCK_SKEW_MS)
  if (recent.length === 0) return undefined
  const me = await repository.me()
  return recent.find((raw) => same((raw.user ?? raw.creator)?.login, me))
}

function matchesComment(repository, number, receipt, raw) {
  if (!isNumber(raw?.id) || !receipt.author || !same(raw.user?.login, receipt.author)) return false
  const body = text(raw.body ?? "")
  const suffix = marker(receipt.token)
  return same(raw.html_url, `${repository.url("issue", number)}#issuecomment-${raw.id}`) &&
    body.endsWith(suffix) && sha256Hex(body.slice(0, -suffix.length)) === receipt.digest
}

async function verifyComment(repository, number, receipt) {
  if (!receipt.id) throw refuse("comment_unconfirmed")
  const raw = await repository.api("GET", `issues/comments/${receipt.id}`)
  if (raw?.id !== receipt.id || !matchesComment(repository, number, receipt, raw)) throw refuse("changed_since:comment")
}

// Persist a unique marker and login before POST. An ambiguous attempt is read-only forever,
// even if GitHub hasn't listed it yet or somebody edited/deleted the comment.
async function ensureComment(repository, number, receipt, comment, beforeWrite) {
  const path = `issues/${number}/comments`
  if (!receipt.author) {
    const author = await repository.me()
    if (!author) throw refuse("missing_github_login")
    await beforeWrite(() => { receipt.author = author })
    const raw = await repository.api("POST", path, { body: comment + marker(receipt.token) }).catch((error) => {
      if (/^github_4(01|03|04|10|22|29)\b/.test(failure(error).reason)) delete receipt.author
      throw error
    })
    if (!isNumber(raw?.id)) throw refuse("comment_unconfirmed")
    receipt.id = raw.id
  } else if (!receipt.id) {
    if (!same(await repository.me(), receipt.author)) throw refuse("github_login_changed")
    for (let page = 1; page <= MAX_LISTED / 100; page++) {
      const list = await repository.api("GET", `${path}?per_page=100&page=${page}`)
      receipt.id = list.find((raw) => matchesComment(repository, number, receipt, raw))?.id ?? null
      if (receipt.id || list.length < 100) break
    }
  }
  await verifyComment(repository, number, receipt)
  receipt.url = `${repository.url("issue", number)}#issuecomment-${receipt.id}`
}

/** Applies one operation and reads the result back. A title this order already created is updated, never created twice. */
async function perform({ repository, op, items, item, beforeWrite }) {
  const { type } = op
  const wanted = wantedOf(op)
  const { blockedBy } = wanted
  const expected = expectedOf(op)
  const mine = items.filter((i) => i.type === type && i.created && i.status !== "withdrawn")
  let number = op.number ?? (mine.find((i) => i.title === op.title) ?? mine.find((i) => i.titles.includes(op.title)))?.number
  let created = mine.some((i) => i.number === number)

  if (!number) {
    const lost = await findLost(repository, item)
    if (lost) {
      number = lost.number
      created = true
    } else {
      const existing = (await repository.list(type)).find((raw) => raw.title === op.title && (type === "milestone" || raw.state === "open"))
      if (existing) return { number: existing.number, title: existing.title, created: false, status: "skipped", reason: "already_exists", expected: {} }
    }
  }

  let changed = false
  try {
    if (number) {
      const actual = await repository.observe(type, number, wanted)
      const digest = op.comment && sha256Hex(op.comment)
      for (const receipt of item.comments ?? []) {
        if (receipt.digest === digest) continue
        if (!receipt.url) throw refuse("comment_unconfirmed")
        if (op.state === "closed") await verifyComment(repository, number, receipt)
      }
      if (op.comment) {
        const receipt = item.comments.find((c) => c.digest === digest)
        changed = !receipt.url
        await ensureComment(repository, number, receipt, op.comment, beforeWrite)
      }
      const stale = differences(wanted, actual, true)
      if (stale.includes("state") && wanted.stateReason && !stale.includes("stateReason")) stale.push("stateReason")
      const fields = stale.filter((field) => field !== "blockedBy")
      changed ||= stale.length > 0
      if (fields.length > 0) {
        const request = await requestBody(repository, Object.fromEntries(fields.map((field) => [field, wanted[field]])), type)
        await beforeWrite()
        await repository.api("PATCH", `${PATHS[type]}/${number}`, request)
      }
    } else {
      // GitHub refuses an empty due date on a new milestone. A new item has nothing to clear.
      const filled = Object.fromEntries(Object.entries(wanted).filter(([, value]) => value !== null))
      const request = await requestBody(repository, filled, type)
      await beforeWrite()
      const raw = await repository.api("POST", PATHS[type], request)
      number = raw.number
      created = true
      ;(await repository.list(type)).push(raw)
    }
    if (blockedBy) {
      await beforeWrite()
      await repository.setBlockers(number, blockedBy)
    }
    const actual = await repository.observe(type, number, wanted)
    const wrong = differences(wanted, actual)
    const status = wrong.length > 0 ? "failed" : created ? "created" : changed ? "updated" : "skipped"
    const reason = wrong.length > 0 ? `not_applied:${wrong.join(",")}` : status === "skipped" ? "already_as_requested" : null
    return { number, created, title: actual.title, status, reason, expected }
  } catch (error) {
    // The item may exist by now, so a retry must find it by its number.
    throw Object.assign(error, { partial: { number, created } })
  }
}

/** A receipt may be withdrawn when this order wrote nothing for it, or GitHub shows that nothing is there. */
async function isGone(repository, item) {
  if (!item.written) return true
  if (!item.number) return !(await findLost(repository, item))
  try {
    await repository.read(item.type, item.number)
    return false
  } catch (error) {
    const { reason } = failure(error)
    if (/^github_4(04|10)\b/.test(reason) || error.adminReason) return true
    throw error
  }
}

const recordOf = (snap, orderId, nodeId) => snap.records.find((r) => r.space === "admin" && r.key === `${orderId}:${nodeId}`)
function publicItem({ type, number, title, url, status, reason, expected, comments }) {
  const item = { type, number, title, url, status, reason }
  if (expected?.stateReason) item.stateReason = expected.stateReason
  const links = comments?.map((c) => c.url).filter(Boolean)
  if (links?.length) item.commentUrl = links.at(-1)
  if (links?.length > 1) item.commentUrls = links
  return item
}

export function countItems(items) {
  const count = (status) => items.filter((i) => i.status === status).length
  return { created: count("created"), updated: count("updated"), skipped: count("skipped"), failed: count("failed"), pending: count("pending"), withdrawn: count("withdrawn") }
}

/** The receipts so far, for an order that has not reported. */
export function adminReceipts(snap, orderId, nodeId) {
  const data = recordOf(snap, orderId, nodeId)?.data
  if (!data) return null
  const items = Object.values(data.items)
  return { repo: data.repo, counts: countItems(items), checkedAt: null, items: items.map(publicItem) }
}

/** One writer per repository on this server: parallel calls would each find a title missing and create it twice. */
async function exclusive(repo, work) {
  const queues = serverWide("adminQueues", () => new Map())
  const run = (queues.get(repo) ?? Promise.resolve()).then(work)
  queues.set(repo, run.catch(() => {}))
  return run
}

/** The structured delivery evidence for an admin order. With `verify`, every item is read again from GitHub. */
export async function collectAdminEvidence({ snap, order, node, stationReg, policy, run, now, verify }) {
  const record = recordOf(snap, order.id, node.id)
  const items = Object.values(record?.data.items ?? {})
  const evidence = adminReceipts(snap, order.id, node.id) ?? { repo: stationReg.forgeRepo, counts: countItems([]), checkedAt: null, items: [] }
  if (!verify) return { ok: true, evidence }
  if (record && record.data.repo !== stationReg.forgeRepo) return { ok: false, reason: "station_repository_changed", evidence }
  if (items.every((i) => i.status === "withdrawn")) return { ok: false, reason: "nothing_changed", evidence }
  if (evidence.counts.failed + evidence.counts.pending > 0) return { ok: false, reason: "unfinished_items", evidence }
  const allowedBlockerRepos = blockerReposFor(policy, stationReg)
  const repository = createRepository({ repo: stationReg.forgeRepo, allowedBlockerRepos, run })
  const check = async ({ type, number, expected, status, comments }, i) => {
    if (status === "withdrawn") return
    let problem = null
    try {
      const actual = await repository.observe(type, number, expected)
      for (const receipt of comments ?? []) await verifyComment(repository, number, receipt)
      const wrong = differences(expected, { ...actual, body: sha256Hex(actual.body) })
      if (wrong.length > 0) problem = `changed_since:${wrong.join(",")}`
    } catch (error) {
      problem = failure(error).reason
    }
    evidence.items[i] = { ...evidence.items[i], verified: !problem, ...(problem ? { reason: problem } : {}) }
  }
  for (let i = 0; i < items.length; i += 10) await Promise.all(items.slice(i, i + 10).map((item, j) => check(item, i + j)))
  evidence.checkedAt = now()
  return evidence.items.every((i) => i.verified || i.status === "withdrawn") ? { ok: true, evidence } : { ok: false, reason: "items_not_verified", evidence }
}

export function createAdminTool({ ctx, pass, state, now, deps }) {
  const reply = (payload) => ({ content: JSON.stringify(payload) })
  const run = deps.adminForge
  // GitHub asks for at least a second between writes.
  const pause = () => new Promise((resolve) => setTimeout(resolve, deps.adminPauseMs ?? 1000))

  async function apply({ operations, taskId, context, caller }) {
    const { order, node, stationReg } = caller
    const key = `${order.id}:${node.id}`
    const grants = new Set(node.allow ?? [])
    let record = recordOf(await pass.read(), order.id, node.id)
    // Its numbers belong to the old repository.
    if (record && record.data.repo !== stationReg.forgeRepo) throw refuse("station_repository_changed")
    const items = { ...record?.data.items }

    async function save() {
      const version = record?.version ?? 0
      const saved = await pass.apply({
        type: "put", id: `admin:${key}:${version}`, now: now(), space: "admin", key, version,
        data: { repo: stationReg.forgeRepo, items },
      })
      if (!saved.ok) throw refuse("admin_record_conflict")
      record = saved.value
    }
    const result = (extra) => {
      const all = Object.values(items)
      const counts = countItems(all)
      return { ok: counts.failed + counts.pending === 0, repo: stationReg.forgeRepo, counts, items: all.map(publicItem), ...extra }
    }
    const denied = (reason, index, nextAction) => ({ ok: false, code: "denied", reason, operation: index, nextAction })

    const allowedBlockerRepos = blockerReposFor(state.policy, stationReg)
    const allowedBlockerSet = new Set(allowedBlockerRepos)
    const seen = new Set()
    for (const [index, op] of operations.entries()) {
      const invalid = invalidOperation(op)
      if (!invalid) {
        for (const field of ["title", "milestone"]) if (op[field]) op[field] = op[field].trim()
        if (op.body !== undefined) op.body = text(op.body)
        if (op.blockedBy !== undefined) {
          op.blockedBy = [...new Set(op.blockedBy.map((item) => normalizeBlocker(item, stationReg.forgeRepo)))]
        }
        if (op.type === "issue" && op.state === "closed") op.stateReason ??= "completed"
        if (op.comment) {
          op.comment = scrubSecrets(text(op.comment))
          if (op.comment.length > MAX_COMMENT) return { ok: false, code: "invalid", reason: "invalid_comment", operation: index }
        }
      }
      if (invalid || seen.has(keyOf(op))) {
        return { ok: false, code: "invalid", reason: invalid ?? "duplicate_operation", operation: index, nextAction: "Nothing was changed. Correct this operation and send the list again." }
      }
      if (op.blockedBy?.some((item) => typeof item === "string" && !allowedBlockerSet.has(parseBlockerRef(item).repo))) {
        return { ok: false, code: "invalid", reason: "unregistered_blocker_repo", operation: index, nextAction: "Nothing was changed. Correct this operation and send the list again." }
      }
      seen.add(keyOf(op))
      if (op.withdraw) {
        if (!items[keyOf(op)]) return denied("no_receipt", index, "Nothing was changed. Send an empty list to see the receipts. Use the number when the receipt has one.")
        continue
      }
      const own = op.number === undefined || items[keyOf(op)]?.created === true
      const ask = "Nothing was changed. This order does not allow it. Report failed and say which permission is missing."
      if (op.state !== undefined && !grants.has("close")) return denied("close_not_allowed", index, ask)
      const update = (op.comment && op.state !== "closed") || Object.keys(wantedOf(op)).some((f) => f !== "state" && f !== "stateReason")
      if (!own && update && !grants.has("update")) return denied("update_not_allowed", index, ask)
      if (op.comment && items[keyOf(op)]?.comments?.some((c) => !c.url && c.digest !== sha256Hex(op.comment))) {
        return denied("comment_unconfirmed", index, "Retry the unfinished comment with its original text first.")
      }
    }
    if (operations.length === 0) return result()
    if (new Set([...Object.keys(items), ...seen]).size > MAX_ITEMS) return { ok: false, code: "invalid", reason: "too_many_items", limit: MAX_ITEMS }

    // Written down first, so work cut short by a crash still shows as unfinished.
    for (const op of operations.filter((o) => !o.withdraw)) {
      const old = items[keyOf(op)]?.status === "withdrawn" ? undefined : items[keyOf(op)]
      // What an existing item still owes is added to, so a later call cannot make an unfinished change look done.
      const expected = { ...(op.number && old?.expected), ...expectedOf(op) }
      if (op.state === "open") delete expected.stateReason
      items[keyOf(op)] = { type: op.type, number: op.number ?? null, title: op.title ?? "", titles: [], url: null, created: false, written: null, ...old, expected, status: "pending", reason: null }
      if (op.comment) {
        const digest = sha256Hex(op.comment)
        const comments = items[keyOf(op)].comments ??= []
        if (!comments.some((c) => c.digest === digest)) comments.push({ digest, token: randomUUID() })
      }
    }
    await save()

    const repository = createRepository({ repo: stationReg.forgeRepo, allowedBlockerRepos, run, pause })
    for (const op of operations) {
      // The order may have been cancelled while the last operation ran.
      if (context.signal?.aborted || !(await verifyStationCaller({ ctx, pass, state, taskId, context })).ok) return result({ ok: false, reason: "order_stopped" })
      const key = keyOf(op)
      const old = items[key]
      if (op.withdraw) {
        const gone = await isGone(repository, old)
        if (!gone) {
          return result({ ok: false, reason: "still_on_github", item: publicItem(old), nextAction: "This item exists and this order changed it. Correct it with another operation on its number instead." })
        }
        items[key] = { ...old, status: "withdrawn" }
        await save()
        continue
      }
      // Saved before the write, so a lost answer can be told apart from somebody else's item.
      const beforeWrite = async (recordIntent) => {
        if (op.comment && (context.signal?.aborted || !(await verifyStationCaller({ ctx, pass, state, taskId, context })).ok)) throw refuse("order_stopped")
        recordIntent?.()
        old.written = { at: now(), body: sha256Hex(op.body ?? "") }
        await save()
      }
      let next
      let stop = false
      try {
        next = await perform({ repository, op, items: Object.values(items), item: old, beforeWrite })
      } catch (error) {
        const failed = failure(error)
        next = { ...error.partial, status: "failed", reason: failed.reason }
        stop = failed.stop
      }
      const number = next.number ?? old.number
      const known = items[`${op.type}#${number}`]
      const item = { ...old, ...known, ...next, number, url: number && repository.url(op.type, number) }
      item.expected = number ? { ...known?.expected, ...(next.expected ?? expectedOf(op)) } : old.expected
      item.written = old.written ?? known?.written ?? null
      if (!op.number) item.titles = [...new Set([...item.titles, op.title])]
      delete items[key]
      items[keyOf({ ...op, number, title: op.title })] = item
      await save()
      if (stop) break
    }
    const done = result()
    return done.ok ? done : { ...done, nextAction: "Fix the reason and send only the unfinished operations again, with the same title or number. Nothing is created twice. Withdraw a receipt that was a mistake." }
  }

  return {
    name: "pass_admin",
    description:
      `Create or change GitHub issues and milestones in this station's repository, for an admin order only. Give a title to create, a number to change. Close an issue with state: "closed", optional stateReason (completed by default or not_planned) and optional comment posted first. A standalone comment on an existing issue needs update; closing with a comment only needs close. The host makes each change, reads it back and keeps the receipt that pass_report checks. Send up to ${MAX_OPERATIONS} operations at a time, milestones before the issues that use them. The same title or comment is never created twice, so it is safe to send again after a failure. To drop a receipt that was a mistake and changed nothing, send its type, its number (or title when it has none) and withdraw: true. An empty list shows the receipts so far.`,
    input: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        operations: {
          type: "array",
          maxItems: MAX_OPERATIONS,
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: Object.keys(PATHS) },
              number: { type: "integer", minimum: 1, description: "Change this existing issue or milestone. Leave out to create one." },
              withdraw: { type: "boolean", description: "Drop this receipt. Only when nothing exists on GitHub for it, or this order wrote nothing to it." },
              title: { type: "string", maxLength: 256 },
              body: { type: "string", description: "Issue text, or the milestone's description." },
              state: { type: "string", enum: ["open", "closed"], description: "Close or reopen. Only when the order allows close." },
              stateReason: { type: "string", enum: ["completed", "not_planned"], description: "Closing an issue only. Defaults to completed." },
              comment: { type: "string", maxLength: MAX_COMMENT, description: "Numbered issues only. Retry with the same text to reuse the verified comment." },
              milestone: { type: ["string", "null"], description: "Issues only: the exact title of the milestone. null removes it." },
              labels: { type: "array", items: { type: "string" }, description: "Issues only: the whole list. Priorities are labels. GitHub creates a label it does not know." },
              assignees: { type: "array", items: { type: "string" }, description: "Issues only: the whole list of logins." },
              blockedBy: {
                type: "array",
                items: { anyOf: [{ type: "integer", minimum: 1 }, { type: "string" }] },
                description: "Issues only: the whole list of issue numbers (in this repository) or canonical \"owner/repo#N\" references (in registered sibling repositories) that block this one.",
              },
              dueOn: { type: ["string", "null"], description: "Milestones only: YYYY-MM-DD." },
            },
            required: ["type"],
            additionalProperties: false,
          },
        },
      },
      required: ["taskId", "operations"],
      additionalProperties: false,
    },
    options: { permission: "pass_admin", codemode: false },
    execute: async (input, context) => {
      const { taskId, operations } = input ?? {}
      if (!Array.isArray(operations) || operations.length > MAX_OPERATIONS) {
        return reply({ ok: false, code: "invalid", reason: "invalid_operations", limit: MAX_OPERATIONS })
      }
      const caller = await verifyStationCaller({ ctx, pass, state, taskId, context })
      if (!caller.ok) return reply(caller)
      if (!isAdminSource(caller.node.source)) return reply({ ok: false, code: "denied", reason: "not_an_admin_order" })
      const blocked = adminUnavailable(state.policy, caller.stationReg.id) ?? (typeof run === "function" ? null : "admin_forge_unavailable")
      if (blocked) return reply({ ok: false, code: "blocked", reason: blocked })
      try {
        return reply(await exclusive(caller.stationReg.forgeRepo, () => apply({ operations: structuredClone(operations), taskId, context, caller })))
      } catch (error) {
        return reply({ ok: false, code: "blocked", reason: failure(error).reason, nextAction: "Send an empty list to see what was done, then continue." })
      }
    },
  }
}

/** Why this station cannot take admin orders, or null. */
export function adminUnavailable(policy, stationId) {
  if (policy.profile !== "home") return "admin_orders_home_only"
  const forgeRepo = policy.stationsById.get(stationId)?.forgeRepo
  const github = policy.manifestsById?.get(stationId)?.forge?.type === "github"
  return github && /^[\w.-]+\/[\w.-]+$/.test(forgeRepo ?? "") ? null : "admin_needs_github_station"
}

/** The extra permissions of an admin order, or a reason to refuse them. */
export function invalidGrants(allow) {
  if (!Array.isArray(allow) || new Set(allow).size !== allow.length) return "invalid_allow"
  return allow.every((grant) => ADMIN_GRANTS.includes(grant)) ? null : "invalid_allow"
}
