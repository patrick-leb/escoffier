import fs from "node:fs"
import path from "node:path"
import { sha256Hex } from "./constants.js"
import { clampInt, redactString } from "./redact.js"

const DEFAULT_PKG_ROOT = path.resolve(import.meta.dirname, "../..")

// Explicit static allowlist of bundled manual files (no wildcards, no arbitrary reads).
export const DOC_ALLOWLIST = Object.freeze({
  readme: "README.md",
  diagnostics: "docs/diagnostics.md",
  install: "docs/install.md",
  "first-order": "docs/first-order.md",
  offline: "docs/offline.md",
  orchard: "docs/orchard.md",
  flow: "docs/flow.md",
  configuration: "docs/configuration.md",
  tools: "docs/tools.md",
  approvals: "docs/approvals.md",
  providers: "docs/providers.md",
  recipes: "docs/recipes.md",
  safety: "docs/safety.md",
  recovery: "docs/recovery.md",
  rail: "docs/rail.md",
})

const indexCache = new Map()
const metaCache = new Map()

/**
 * Computes the heading anchor identically to test/docs/handbook.test.mjs.
 */
export function headingToAnchor(title) {
  return String(title)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_ -]/gu, "")
    .replaceAll(" ", "-")
}

function isSafeRelativeDocPath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0) return false
  if (relPath.includes("\0") || relPath.includes("\\")) return false
  if (relPath.startsWith("/") || /^[A-Za-z]:/.test(relPath)) return false
  const parts = relPath.split("/")
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..")
}

function readSafeBundledFile(pkgRootReal, relPath) {
  if (!isSafeRelativeDocPath(relPath)) return null
  const candidate = path.resolve(pkgRootReal, relPath)
  if (!candidate.startsWith(pkgRootReal + path.sep)) return null
  let stat
  try {
    stat = fs.lstatSync(candidate)
  } catch {
    return null
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return null
  let realTarget
  try {
    realTarget = fs.realpathSync(candidate)
  } catch {
    return null
  }
  if (!realTarget.startsWith(pkgRootReal + path.sep)) return null
  try {
    return fs.readFileSync(realTarget, "utf8").replaceAll("\r\n", "\n")
  } catch {
    return null
  }
}

function parseMarkdownSections(text, fallbackTitle) {
  const lines = text.split("\n")
  const sections = []
  let inFence = false
  let current = {
    anchor: headingToAnchor(fallbackTitle) || "top",
    heading: fallbackTitle,
    level: 1,
    lines: [],
  }
  let sawHeading = false

  for (const line of lines) {
    if (/^```/.test(line)) {
      inFence = !inFence
      current.lines.push(line)
      continue
    }
    if (!inFence) {
      const m = /^(#{1,6}) +(.+)$/.exec(line)
      if (m) {
        const level = m[1].length
        const heading = m[2].trim()
        const anchor = headingToAnchor(heading)
        if (!sawHeading && current.lines.join("").trim().length === 0) {
          current = { anchor, heading, level, lines: [line] }
        } else {
          sections.push({
            anchor: current.anchor,
            heading: current.heading,
            level: current.level,
            content: current.lines.join("\n").trim(),
          })
          current = { anchor, heading, level, lines: [line] }
        }
        sawHeading = true
        continue
      }
    }
    current.lines.push(line)
  }

  if (sawHeading || current.lines.join("").trim().length > 0) {
    sections.push({
      anchor: current.anchor,
      heading: current.heading,
      level: current.level,
      content: current.lines.join("\n").trim(),
    })
  }

  const docTitle = sections.find((s) => s.level === 1)?.heading ?? fallbackTitle
  return { title: docTitle, sections }
}

/**
 * Reads version metadata from package.json and src/gui/plugin.toml inside pkgRoot.
 */
export function getPackageMeta(pkgRoot = DEFAULT_PKG_ROOT) {
  const key = path.resolve(pkgRoot)
  if (metaCache.has(key)) return metaCache.get(key)

  let rootReal
  try {
    rootReal = fs.realpathSync(key)
  } catch {
    return { name: "opencode-escoffier", version: "0.0.0", guiContract: "unknown" }
  }

  let name = "opencode-escoffier"
  let version = "0.0.0"
  const pkgText = readSafeBundledFile(rootReal, "package.json")
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText)
      if (typeof pkg.name === "string" && pkg.name.trim()) name = pkg.name.trim()
      if (typeof pkg.version === "string" && pkg.version.trim()) version = pkg.version.trim()
    } catch {
      // Keep fallback metadata
    }
  }

  let guiContract = "unknown"
  const tomlText = readSafeBundledFile(rootReal, "src/gui/plugin.toml")
  if (tomlText) {
    const m = /^contract\s*=\s*"([^"]+)"/m.exec(tomlText)
    if (m) guiContract = m[1].trim()
  }

  const meta = Object.freeze({ name, version, guiContract })
  metaCache.set(key, meta)
  return meta
}

/**
 * Loads and caches the version-matched allowlisted bundled docs index.
 */
export function getDocsIndex(pkgRoot = DEFAULT_PKG_ROOT) {
  const key = path.resolve(pkgRoot)
  if (indexCache.has(key)) return indexCache.get(key)

  const meta = getPackageMeta(key)
  let rootReal
  try {
    rootReal = fs.realpathSync(key)
  } catch {
    return {
      version: meta.version,
      docsDigest: sha256Hex("[]"),
      docs: [],
      byId: new Map(),
      missing: Object.keys(DOC_ALLOWLIST),
    }
  }

  const docs = []
  const byId = new Map()
  const missing = []
  for (const [docId, relPath] of Object.entries(DOC_ALLOWLIST)) {
    const text = readSafeBundledFile(rootReal, relPath)
    if (text === null) {
      missing.push(docId)
      continue
    }
    const sha256 = sha256Hex(text)
    const { title, sections } = parseMarkdownSections(text, docId)
    const record = {
      id: docId,
      path: relPath,
      title,
      sha256,
      sections,
      headings: sections.map((s) => ({ anchor: s.anchor, title: s.heading, level: s.level })),
    }
    docs.push(record)
    byId.set(docId, record)
  }

  const digestInput = docs
    .map((d) => ({ id: d.id, sha256: d.sha256 }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const docsDigest = sha256Hex(JSON.stringify(digestInput))

  const built = {
    version: meta.version,
    docsDigest,
    docs,
    byId,
    missing,
  }
  indexCache.set(key, built)
  return built
}

export function clearDocsIndexCache() {
  indexCache.clear()
  metaCache.clear()
}

export function isValidDocId(docId) {
  if (typeof docId !== "string" || docId.length === 0) return false
  if (docId.includes("..") || docId.includes("/") || docId.includes("\\") || docId.includes("\0")) return false
  return Object.hasOwn(DOC_ALLOWLIST, docId)
}

export function hasDocAnchor(docId, anchor, pkgRoot = DEFAULT_PKG_ROOT) {
  if (!isValidDocId(docId)) return false
  const idx = getDocsIndex(pkgRoot)
  const doc = idx.byId.get(docId)
  if (!doc) return false
  if (!anchor) return doc.sections.length > 0
  return doc.sections.some((s) => s.anchor === anchor)
}

export function listDocs(pkgRoot = DEFAULT_PKG_ROOT) {
  const idx = getDocsIndex(pkgRoot)
  return {
    ok: true,
    version: idx.version,
    docsDigest: idx.docsDigest,
    docs: idx.docs.map((d) => ({
      id: d.id,
      title: d.title,
      path: d.path,
      sha256: d.sha256,
      headings: d.headings,
    })),
    ...(idx.missing.length > 0 ? { missing: idx.missing } : {}),
  }
}

function makeSnippet(content, terms, maxLen = 300) {
  const flat = content
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[a-z]*\n?/gi, " "))
    .replace(/\s+/g, " ")
    .trim()
  if (flat.length <= maxLen) return flat
  const lower = flat.toLowerCase()
  let bestPos = -1
  for (const term of terms) {
    const pos = lower.indexOf(term)
    if (pos !== -1 && (bestPos === -1 || pos < bestPos)) {
      bestPos = pos
    }
  }
  if (bestPos === -1) return redactString(flat, { maxLen })
  const start = Math.max(0, bestPos - Math.floor(maxLen / 3))
  const end = Math.min(flat.length, start + maxLen)
  const slice = flat.slice(start, end)
  return `${start > 0 ? "..." : ""}${slice}${end < flat.length ? "..." : ""}`
}

export function searchDocs({ query, docId = null, limit = 10 } = {}, pkgRoot = DEFAULT_PKG_ROOT) {
  const idx = getDocsIndex(pkgRoot)
  if (typeof query !== "string" || query.length > 200 || /[\u0000-\u001F\u007F]/.test(query)) {
    return { ok: false, code: "invalid", reason: "invalid_query", version: idx.version, docsDigest: idx.docsDigest }
  }
  const cleanQuery = query.trim()
  if (!cleanQuery) {
    return { ok: false, code: "invalid", reason: "empty_query", version: idx.version, docsDigest: idx.docsDigest }
  }

  let targets = idx.docs
  if (docId !== null && docId !== undefined) {
    if (!isValidDocId(docId)) {
      return { ok: false, code: "invalid", reason: "unknown_doc_id", version: idx.version, docsDigest: idx.docsDigest }
    }
    const found = idx.byId.get(docId)
    targets = found ? [found] : []
  }

  const terms = [...new Set(cleanQuery.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 12)
  const safeLimit = clampInt(limit, 10, 1, 20)
  const matches = []

  for (const doc of targets) {
    const docTitleLower = doc.title.toLowerCase()
    for (const section of doc.sections) {
      const headingLower = section.heading.toLowerCase()
      const contentLower = section.content.toLowerCase()
      let score = 0
      let matchedAll = true
      for (const term of terms) {
        let termHits = 0
        if (docTitleLower.includes(term)) {
          score += 6
          termHits++
        }
        if (headingLower.includes(term)) {
          score += 10
          termHits++
        }
        const contentPos = contentLower.indexOf(term)
        if (contentPos !== -1) {
          score += 3
          termHits++
        }
        if (termHits === 0) {
          matchedAll = false
        }
      }
      if (score === 0 || (!matchedAll && terms.length > 1)) continue
      matches.push({
        docId: doc.id,
        title: doc.title,
        anchor: section.anchor,
        heading: section.heading,
        score,
        snippet: makeSnippet(section.content, terms, 300),
      })
    }
  }

  matches.sort((a, b) => b.score - a.score || a.docId.localeCompare(b.docId) || a.anchor.localeCompare(b.anchor))
  const truncated = matches.length > safeLimit
  const results = truncated ? matches.slice(0, safeLimit) : matches

  return {
    ok: true,
    version: idx.version,
    docsDigest: idx.docsDigest,
    query: cleanQuery,
    totalMatches: matches.length,
    truncated,
    results,
  }
}

export function getDocSection({ docId, anchor = null, maxChars = 4000 } = {}, pkgRoot = DEFAULT_PKG_ROOT) {
  const idx = getDocsIndex(pkgRoot)
  if (!isValidDocId(docId)) {
    return {
      ok: false,
      code: "invalid",
      reason: "unknown_doc_id",
      version: idx.version,
      docsDigest: idx.docsDigest,
      availableDocs: Object.keys(DOC_ALLOWLIST),
    }
  }
  const doc = idx.byId.get(docId)
  if (!doc) {
    return {
      ok: false,
      code: "missing",
      reason: "doc_not_bundled",
      version: idx.version,
      docsDigest: idx.docsDigest,
      docId,
    }
  }

  const availableAnchors = doc.sections.map((s) => s.anchor)
  const safeMax = clampInt(maxChars, 4000, 200, 8000)

  let rawContent
  let resolvedAnchor
  let resolvedHeading
  if (anchor !== null && anchor !== undefined && anchor !== "") {
    if (typeof anchor !== "string" || anchor.length > 160 || /[\u0000-\u001F\u007F]/.test(anchor)) {
      return {
        ok: false,
        code: "invalid",
        reason: "invalid_anchor",
        version: idx.version,
        docsDigest: idx.docsDigest,
        docId,
        availableAnchors,
      }
    }
    const section = doc.sections.find((s) => s.anchor === anchor)
    if (!section) {
      return {
        ok: false,
        code: "missing",
        reason: "unknown_section_anchor",
        version: idx.version,
        docsDigest: idx.docsDigest,
        docId,
        anchor,
        availableAnchors,
      }
    }
    rawContent = section.content
    resolvedAnchor = section.anchor
    resolvedHeading = section.heading
  } else {
    rawContent = doc.sections.map((s) => s.content).join("\n\n")
    resolvedAnchor = doc.sections[0]?.anchor ?? null
    resolvedHeading = doc.title
  }

  const truncated = rawContent.length > safeMax
  const content = truncated ? rawContent.slice(0, safeMax) + "\n...[truncated]" : rawContent

  return {
    ok: true,
    version: idx.version,
    docsDigest: idx.docsDigest,
    docId: doc.id,
    path: doc.path,
    title: doc.title,
    anchor: resolvedAnchor,
    heading: resolvedHeading,
    content,
    truncated,
    availableAnchors,
  }
}
