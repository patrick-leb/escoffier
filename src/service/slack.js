import { createHash } from "node:crypto"

const matches = (s, re) => typeof s === "string" && re.test(s)
const stamp = s => matches(s, /^[1-9][0-9]{0,15}\.[0-9]{1,6}$/)
const channelId = s => matches(s, /^C[A-Z0-9]{1,63}$/)
const deny = reason => ({action:"deny", reason, receipt:null})
const ask = reason => ({action:"ask", reason, receipt:null})

function allowed(event, policy) {
  return policy?.profile === "work" && policy.enabled === true &&
    matches(policy.team, /^T[A-Z0-9]{1,63}$/) && policy.team === event?.team &&
    Array.isArray(policy.channels) && policy.channels.every(channelId) &&
    new Set(policy.channels).size === policy.channels.length &&
    channelId(event.channel) && policy.channels.includes(event.channel) &&
    event.bot === false && stamp(event.ts) && (event.threadTs === null || stamp(event.threadTs)) &&
    Object.keys(event).length === 5 && ["team","channel","ts","threadTs","bot"].every(k => Object.hasOwn(event,k))
}

async function publicChannel(event, policy, io) {
  const m = await io.metadata(event.team, event.channel)
  return allowed(event, policy) && m?.team === event.team && m.id === event.channel &&
    m.type === "channel" && m.private === false && m.shared === false &&
    Object.keys(m).length === 5
}

function approved(fact, now) {
  return fact?.verified === true && fact.public === true && fact.lowRisk === true &&
    fact.approved === true && Number.isSafeInteger(fact.expires) && Number.isSafeInteger(now) &&
    fact.expires > now && matches(fact.text, /^[^<>&@\p{C}]{1,300}$/u) && fact.text.trim() &&
    !/(?:https?:|\b[a-z0-9-]+\.[a-z]{2,}\b|\b[A-Z][A-Z0-9_]*-\d+\b)/i.test(fact.text)
}

// Host supplies only provider-enforced public-only ports. Metadata checks
// alone cannot close the visibility race between lookup and delivery.
export async function slack(envelope, policy, io) {
  const event = {...envelope}
  if (!allowed(event,policy)) return deny("policy")
  if (io?.publicOnly === false || !["metadata","read","fact","now","post"].every(k => typeof io?.[k] === "function")) {
    return deny("disabled")
  }
  const {team,channel,ts,threadTs} = event
  let stage = "metadata"
  try {
    if (!await publicChannel(event,policy,io)) return deny("channel")
    stage = "read"
    const message = await io.read(team,channel,ts)
    if (!matches(message?.topic, /^[a-z0-9][a-z0-9 _.-]{0,79}$/i)) return ask("topic")
    stage = "fact"
    const fact = await io.fact(message.topic)
    if (!approved(fact,io.now())) return ask("fact")
    stage = "metadata"
    if (!await publicChannel(event,policy,io)) return deny("channel")
    if (!approved(fact,io.now())) return ask("fact")
    stage = "post"
    const receipt = await io.post(team,channel,threadTs ?? ts,`Verified update: ${fact.text}`)
    if (!stamp(receipt?.ts)) return ask("uncertain")
    return {action:"posted",reason:"approved",receipt:{ts:receipt.ts}}
  } catch {
    if (stage === "metadata") return deny("metadata")
    return ask(stage === "post" ? "uncertain" : "unavailable")
  }
}

// Optional host wrapper: reserve must atomically insert once and return
// false even on replay of a successful operation. Never release on timeout.
export async function handleSlack(envelope, policy, io) {
  const event = {...envelope}
  if (!allowed(event,policy) || io?.publicOnly !== true ||
      typeof io.escalate !== "function" || typeof io.reserve !== "function") return deny("disabled")
  const id = createHash("sha256").update(`${event.team}:${event.channel}:${event.ts}`).digest("hex")
  if (await io.reserve(id) !== true) return deny("duplicate")
  const result = await slack(event,policy,io)
  if (result.action === "ask") await io.escalate({id,reason:result.reason})
  return result
}
