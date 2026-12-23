const minute = 60_000
const day = 1440 * minute
const floor = ms => Math.floor(ms / minute) * minute
const fail = () => { throw new RangeError("Invalid schedule") }

function field(text, min, max) {
  const values = new Set()
  for (const part of text.split(",")) {
    const match = /^(\*|[0-9]+)(?:-([0-9]+))?(?:\/([0-9]+))?$/.exec(part)
    if (!match) fail()
    const [, start, end, step = "1"] = match
    const from = start === "*" ? min : Number(start)
    const to = end ? Number(end) : start === "*" ? max : from
    if (start === "*" && end || from < min || to > max || to < from ||
        +step < 1 || +step > max - min + 1 || match[3] && !end && start !== "*") fail()
    for (let i = from; i <= to; i += +step) values.add(i)
  }
  return values
}

function compile(job) {
  if (!job || Object.keys(job).some(k => !["id","kind","cron","zone","paused","catchupMs"].includes(k)) ||
      typeof job.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(job.id) ||
      !["agent","deterministic"].includes(job.kind) || typeof job.paused !== "boolean" ||
      typeof job.cron !== "string" || job.cron.length > 256 ||
      typeof job.zone !== "string" || !/^[A-Za-z][A-Za-z0-9_+/-]{0,99}$/.test(job.zone) ||
      job.catchupMs !== undefined && (!Number.isInteger(job.catchupMs) || job.catchupMs < 0 || job.catchupMs > day)) fail()
  const parts = job.cron.trim().split(/\s+/)
  if (parts.length !== 5) fail()
  const [minutes, hours, dates, months, weekdays] = [[0,59],[0,23],[1,31],[1,12],[0,7]]
    .map(([min,max], i) => field(parts[i], min, max))
  if (weekdays.has(7)) weekdays.add(0)
  const times = [...hours].flatMap(h => [...minutes].map(m => (60 * h + m) * minute)).sort((a,b) => a-b)
  function matches(date) {
    const dom = dates.has(date.getUTCDate())
    const dow = weekdays.has(date.getUTCDay())
    return months.has(date.getUTCMonth()+1) &&
      (parts[2].startsWith("*") || parts[4].startsWith("*") ? dom && dow : dom || dow)
  }
  if (![...months].some(m => [...dates].some(d => new Date(Date.UTC(2000,m-1,d)).getUTCMonth() === m-1)) &&
      parts[4].startsWith("*")) fail()
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: job.zone, year:"numeric", month:"numeric", day:"numeric", hour:"numeric", minute:"numeric", hourCycle:"h23"
  })
  function offset(ms) {
    const p = Object.fromEntries(format.formatToParts(ms).map(({type,value}) => [type, Number(value)]))
    return Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute) - ms
  }
  return { matches, times, offset }
}

export function validateJob(job) {
  try { compile(job); return true } catch { return false }
}

// Split absolute time at zone transitions. A high-water mark in local time
// drops the second copy of a fold even if the cursor is inside that fold.
function* spans(start, end, offset) {
  let wall = -Infinity
  let left = start - 2*day
  let shift = offset(left)
  while (left < end) {
    let right = Math.min(left+day, end)
    const next = offset(right)
    if (next !== shift) {
      let lo = left
      while (right-lo > minute) {
        const mid = floor((lo+right)/2)
        if (offset(mid) === shift) lo = mid
        else right = mid
      }
    }
    const from = Math.max(start+shift, wall, left+shift)
    wall = Math.max(wall, right+shift)
    if (from < wall) yield {from, to:wall, shift}
    left = right
    shift = next
  }
}

function lowerBound(times, value) {
  let lo = 0, hi = times.length
  while (lo < hi) {
    const mid = (lo+hi) >> 1
    if (times[mid] < value) lo = mid+1
    else hi = mid
  }
  return lo
}

export function due(job, cursor, now) {
  const { matches, times, offset } = compile(job)
  if (![now,cursor].every(ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 253402300799999)) fail()
  const nextCursor = Math.max(floor(cursor), floor(now))
  const result = {run:null, nextCursor, skipped:0, nextDue:null}
  // Eight years covers leap day across a non-leap century.
  const end = nextCursor + (job.paused ? minute : 8*366*day)
  for (const {from,to,shift} of spans(floor(cursor)+minute, end, offset)) {
    for (let base = Math.floor(from/day)*day; base < to; base += day) {
      if (!matches(new Date(base))) continue
      const first = lowerBound(times, from-base)
      const last = lowerBound(times, to-base)
      const split = lowerBound(times, nextCursor+minute+shift-base)
      const count = Math.min(last,split)-first
      if (count > 0) {
        result.skipped += count
        const at = base + times[first+count-1] - shift
        if (!job.paused && floor(now)-at <= (job.catchupMs ?? 0)) {
          if (!result.run) result.skipped--
          result.run = {id:`${job.id}:${at}`,at}
        }
      }
      if (Math.max(first,split) < last) {
        result.nextDue = base + times[Math.max(first,split)] - shift
        return result
      }
    }
  }
  if (!job.paused) fail()
  return result
}

export function retryDue({attempt, now, paused, reason, retryAfterMs = 0}) {
  if (paused !== false || reason !== "transient-read" || !Number.isInteger(attempt) ||
      attempt < 1 || attempt > 3 || !Number.isSafeInteger(now) || now < 0 ||
      !Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0) return null
  const at = now + Math.max(retryAfterMs, [30000,120000,480000][attempt-1])
  return Number.isSafeInteger(at) ? at : null
}
