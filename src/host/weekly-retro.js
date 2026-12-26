import { collectScorecard } from "../telemetry/scorecard.js"

const repos = ["patrick-leb/kitchen", "patrick-leb/escoffier"]
const findings = new Map([
  ["missing-regression-test", "Add a regression test that fails before the fix."],
  ["unchecked-permissions", "Test denied permissions before accepting a privileged path."],
  ["private-log-output", "Redact private provider errors before logging or persisting them."],
])
const gaps = new Map([
  ["silentFailures", "Investigate unreported tool or child failures"],
  ["reviewChurn", "Investigate repeated review or retry cycles"],
  ["efficiencyOutliers", "Investigate unusually costly orders"],
])

function check(ok) {
  if (!ok) throw new Error("Unavailable retro evidence")
}

// Only closed vocabulary, numbers and opaque references cross into the task result.
function recommendations(evidence, flags) {
  const { items, knowledge } = evidence
  const duplicates = new Map()
  const reviews = new Map()
  const proposals = new Map()
  for (const { repo, number, kind, state, matches, cookReviewer } of items) {
    check(repos.includes(repo) && Number.isSafeInteger(number) && number > 0 &&
      ["issue", "pr"].includes(kind) && ["open", "closed"].includes(state))
    const link = `https://github.com/${repo}/${kind === "pr" ? "pull" : "issues"}/${number}`
    check(Array.isArray(matches) && matches.length <= 10)
    for (const key of matches) {
      check(gaps.has(key) || findings.has(key) || (typeof key === "string" && /^[a-f0-9]{16}$/.test(key)))
      if (!duplicates.has(key)) duplicates.set(key, new Set())
      duplicates.get(key).add(link)
    }
    if (kind !== "pr") continue
    check(Array.isArray(cookReviewer) && cookReviewer.length <= 10)
    for (const code of cookReviewer) {
      check(findings.has(code))
      const key = `${repo}:${code}`
      if (!reviews.has(key)) reviews.set(key, { code, repo, links: new Set() })
      reviews.get(key).links.add(link)
    }
  }
  for (const { code, repo, links } of reviews.values()) {
    if (links.size >= 3) proposals.set(code,
      `Propose one line in the ${repo} cook prompt: “${findings.get(code)}” Approve human review? ` +
      [...links].slice(0, 3).join(" "))
  }
  for (const { source, fingerprint, reason } of knowledge) {
    check(["kitchen-memory", "pass_knowledge"].includes(source) &&
      typeof fingerprint === "string" && /^[a-f0-9]{16}$/.test(fingerprint) &&
      ["stale", "contradicted"].includes(reason))
    proposals.set(fingerprint, `Review pruning ${source} ${fingerprint} (${reason})?`)
  }
  for (const [key, title] of gaps) {
    const count = flags[key].length
    if (count) proposals.set(key, `Issue draft: ${title} (${count} flagged orders). Select for separate consented admin filing?`)
  }
  const result = []
  const cited = new Set()
  for (const [key, proposal] of proposals) {
    const links = duplicates.get(key)
    if (links && [...links].some(link => cited.has(link))) continue
    for (const link of links ?? []) cited.add(link)
    result.push(links
      ? `Already tracked (${key}); review existing work instead? ${[...links].slice(0, 3).join(" ")}`
      : proposal)
    if (result.length === 3) break
  }
  return result
}

export async function runWeeklyRetro({ policy, stations, job, now }, readEvidence) {
  try {
    check(policy.profile === "home" && job.id === "weekly-retro" && job.kind === "deterministic" &&
      stations.length === 1 && stations[0].reg.id === "kitchen" &&
      stations[0].reg.forgeRepo === repos[0] && stations[0].manifest.forge.type === "github")
    const at = now()
    const evidence = await readEvidence({ repos: [...repos], since: at - 35 * 86400000, until: at })
    if (evidence?.authorized !== true) throw Object.assign(new Error(), { authFailure: true })
    check(evidence.complete === true && ["openIssues", "recentIssuesIncludingClosed", "openPRs",
      "recentPRsIncludingClosed", "cookReviewer", "kitchenMemory", "passKnowledge"]
      .every(key => evidence.coverage?.[key] === true))
    check(Array.isArray(evidence.items) && evidence.items.length <= 500 &&
      Array.isArray(evidence.knowledge) && evidence.knowledge.length <= 50)
    // Never run ambient gh against repositories discovered in historical task data.
    const card = collectScorecard({ profile: "home", now: at, windowDays: 7, baselineDays: 28, noGh: true })
    const { recentCount, baselineCount } = card.window
    const summary = ["totalTokens", "durationMs", "reviewRounds"].map(key => {
      const metric = card.metrics[key]
      return `${key} ${metric.recentMedian ?? "n/a"} vs ${metric.baselineMedian ?? "n/a"}`
    })
    const warnings = card.warnings.map(({ source, code }) =>
      `${source}: ${code}; comparison incomplete, recommendations withheld.`)
    if (!recentCount || !baselineCount) warnings.push("Empty window; no reliable trend.")
    return {
      briefing: `Head Chef · 7d vs preceding 28d medians (${recentCount} vs ${baselineCount} orders): ${summary.join("; ")}`,
      warnings,
      recommendations: card.warnings.length ? [] : recommendations(evidence, card.flags),
    }
  } catch (error) {
    // Neither provider errors nor their arbitrary properties belong in Pass.
    const safe = new Error("Weekly retro unavailable")
    safe.authFailure = error?.authFailure === true || [401, 403].includes(error?.status ?? error?.code)
    throw safe
  }
}
