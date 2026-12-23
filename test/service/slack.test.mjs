import test from "node:test"
import assert from "node:assert/strict"
import { handleSlack, slack } from "../../src/service/index.js"

const policy = {profile:"work",enabled:true,team:"T1",channels:["C1"]}
const event = {team:"T1",channel:"C1",ts:"100.000001",threadTs:"99.000001",bot:false}
const metadata = {team:"T1",id:"C1",type:"channel",private:false,shared:false}
const fact = {verified:true,public:true,lowRisk:true,approved:true,text:"Release is available.",expires:200}

function fixture() {
  const calls = []
  const keys = new Set()
  const io = {
    publicOnly:true,
    reserve(id) {
      if (keys.has(id)) return false
      keys.add(id)
      return true
    },
    metadata(...args) { calls.push(["meta",...args]); return metadata },
    read(...args) { calls.push(["read",...args]); return {topic:"release"} },
    fact(topic) { calls.push(["fact",topic]); return fact },
    now:() => 100,
    post(...args) { calls.push(["post",...args]); return {ts:"101.000002",raw:"secret"} },
    escalate(payload) { calls.push(["ask",payload]) }
  }
  return {calls,io}
}

test("reject untrusted envelopes and disabled policy before even looking up metadata", async () => {
  const {calls,io} = fixture()
  for (const patch of [{channel:"D1"},{channel:"G1"},{channel:"C2"},{channel:"C"},
    {team:"T2"},{bot:true},{bot:0},{ts:"123"},{threadTs:"https://example.org"},{body:"secret"}]) {
    assert.equal((await slack({...event,...patch},policy,io)).action,"deny")
  }
  for (const patch of [{profile:"home"},{enabled:false},{enabled:1},{channels:["C1","D1"]},{channels:[]}]) {
    assert.equal((await slack(event,{...policy,...patch},io)).action,"deny")
  }
  assert.equal((await handleSlack(event,policy,{...io,publicOnly:false})).action,"deny")
  assert.deepEqual(calls,[])
})

test("DM, MPIM, private, shared, wrong team, changed, stale and unavailable metadata deny content", async () => {
  for (const meta of [null,{},...[
    {type:"im"},{type:"mpim"},{type:"private"},{private:true},{shared:true},{shared:null},
    {team:"T2"},{id:"C2"},{stale:true}].map(p => ({...metadata,...p}))]) {
    const {io,calls} = fixture()
    io.metadata = () => meta
    assert.equal((await slack(event,policy,io)).action,"deny")
    assert.deepEqual(calls,[])
  }
  const {io,calls} = fixture()
  io.metadata = () => { throw new Error("secret") }
  assert.deepEqual(await slack(event,policy,io),{action:"deny",reason:"metadata",receipt:null})
  assert.deepEqual(calls,[])
})

test("revoke on second lookup or expire during lookup: no post", async () => {
  for (const changed of [{private:true},{type:"im"},{shared:true},{}]) {
    const {io,calls} = fixture()
    let lookups = 0
    io.metadata = () => ++lookups === 1 ? metadata : {...metadata,...changed}
    io.now = () => lookups === 2 ? 200 : 100
    const result = await slack(event,policy,io)
    assert.equal(lookups,2)
    assert.equal(result.action,changed.private || changed.type || changed.shared ? "deny" : "ask")
    assert.deepEqual(calls.map(c => c[0]),["read","fact"])
  }
})

test("uncertain or disallowed facts go only to Head with opaque ID and fixed reason", async () => {
  for (const patch of [{approved:false},{public:false},{verified:false},{lowRisk:1},{expires:100},
    {text:"@here"},{text:"PLAT-42"},{text:"https://example.org"},{text:"x".repeat(301)}]) {
    const {io,calls} = fixture()
    io.fact = () => ({...fact,...patch})
    assert.deepEqual(await handleSlack(event,policy,io),{action:"ask",reason:"fact",receipt:null})
    assert.deepEqual(calls.map(c => c[0]),["meta","read","ask"])
    const {id} = calls.at(-1)[1]
    assert.match(id,/^[0-9a-f]{64}$/)
    assert.deepEqual(calls.at(-1)[1],{id,reason:"fact"})
  }
})

test("one fresh public bot reply in original thread even when replay changes threadTs", async () => {
  for (const threadTs of [event.threadTs,null]) {
    const {io,calls} = fixture()
    const [first,replay] = await Promise.all([
      handleSlack({...event,threadTs},policy,io),handleSlack({...event,threadTs:"98.1"},policy,io)
    ])
    assert.deepEqual(first,{action:"posted",reason:"approved",receipt:{ts:"101.000002"}})
    assert.equal(replay.action,"deny")
    assert.deepEqual(calls,[
      ["meta","T1","C1"],["read","T1","C1",event.ts],["fact","release"],["meta","T1","C1"],
      ["post","T1","C1",threadTs ?? event.ts,`Verified update: ${fact.text}`]
    ])
  }
})

test("ambiguous post is never retried; escalation cannot leak the failure", async () => {
  const {io,calls} = fixture()
  let attempts = 0
  io.post = () => { attempts++; throw new Error("secret") }
  assert.equal((await handleSlack(event,policy,io)).reason,"uncertain")
  assert.equal((await handleSlack(event,policy,io)).reason,"duplicate")
  assert.equal(attempts,1)
  assert.doesNotMatch(JSON.stringify(calls),/secret/)
})
