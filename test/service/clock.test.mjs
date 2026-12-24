import test from "node:test"
import assert from "node:assert/strict"
import { briefing, due, retryDue, runJob, tick, validateJob } from "../../src/service/index.js"

const job = {id:"clock", cron:"*/5 * * * *", zone:"America/Toronto", paused:false,
  kind:"deterministic", catchupMs:3600000}
const m = 60000
const at = Date.parse

test("Toronto gap skips 02:30; fold never replays 01:30 even after restart", () => {
  const spring = due({...job,cron:"30 2 * * *"},at("2026-03-08T06:00Z"),at("2026-03-08T08:00Z"))
  assert.equal(spring.run,null)
  assert.equal(spring.skipped,0)
  assert.equal(spring.nextDue,at("2026-03-09T06:30Z"))
  const fall = {...job,cron:"30 1 * * *"}
  const first = at("2026-11-01T05:30Z")
  const second = first+60*m
  assert.deepEqual(due(fall,first-m,second),{run:{id:`clock:${first}`,at:first},
    nextCursor:second,skipped:0,nextDue:at("2026-11-02T06:30Z")})
  assert.equal(due(fall,second-m,second).run,null)
  assert.equal(due({...job,cron:"* * * * *"},first,second).skipped,28)
})

test("sleep coalesces ten periods; floor, rollback, pause, missed window and exact minute", () => {
  const now = 52*m
  assert.deepEqual(due(job,123,now+2000),{run:{id:`clock:${50*m}`,at:50*m},
    nextCursor:now,nextDue:55*m,skipped:9})
  assert.deepEqual(due(job,now+50,0),{run:null,nextCursor:now,nextDue:55*m,skipped:0})
  assert.deepEqual(due({...job,paused:true},0,now),{run:null,nextCursor:now,nextDue:null,skipped:10})
  assert.equal(due({...job,catchupMs:0},0,now).skipped,10)
  assert.equal(due({...job,catchupMs:0},0,50*m+59999).run.at,50*m)
})

test("reject pre-epoch cursors and clock readings", () => {
  assert.throws(() => due(job,-1,0),RangeError)
  assert.throws(() => due(job,0,-1),RangeError)
  assert.equal(retryDue({attempt:1,now:-1,paused:false,reason:"transient-read"}),null)
})

test("numeric lists, ranges, leap day, explicit zone and schedule bounds", () => {
  const leap = {...job,cron:"0,30 8-12/2 29 2 *",zone:"UTC"}
  assert.equal(due(leap,at("2096-02-29T12:30Z"),at("2096-02-29T12:30Z")).nextDue,at("2104-02-29T08:00Z"))
  for (const bad of [{catchupMs:-1},{catchupMs:86400001},{zone:"Local/Unknown"},
    {zone:"+04:00"},{paused:1},{kind:"script"},{id:"a:b"},{command:"sh"},
    ...["60 * * * *","* * * *","*/0 * * * *","* 20-1 * * *","0 0 31 2 *","* * * * 8"].map(cron => ({cron}))]) {
    assert.equal(validateJob({...job,...bad}),false)
    assert.throws(() => due({...job,...bad},0,1))
  }
})

test("concurrent ticks converge on one task before CAS; no-run ticks still advance", async () => {
  let version = 0
  const tasks = new Map()
  const io = {
    enqueue(task) { tasks.set(task.taskId,task); return true },
    advance(id,v,plan) {
      if (plan.run) assert.ok(tasks.has(plan.run.id))
      if (v !== version) return false
      version++
      return true
    }
  }
  const invoke = () => tick(job,{cursor:0,version:0},50*m,io)
  assert.deepEqual(await Promise.all([invoke(),invoke()]),[true,false])
  assert.deepEqual([...tasks.values()],[{taskId:`clock:${50*m}`,target:"clock",kind:"job",payload:{at:50*m},due:50*m}])
  assert.equal(await tick(job,{cursor:50*m,version},51*m,io),true)
  assert.equal(version,2)
  assert.equal(await tick(job,{cursor:51*m,version},55*m,{enqueue:() => false}),false)
})

test("manual request uses separate lock identity, never shifts cadence or overlaps an active run", async () => {
  const next = due(job,0,0).nextDue
  const context = {job,runId:"manual:1",handler:"forge"}
  const locks = new Map()
  let reads = 0
  const io = {
    begin(id,run) {
      if (locks.has(id)) return false
      locks.set(id,run)
      return true
    },
    reconcile() { reads++; return true }
  }
  const [,overlap] = await Promise.all([runJob(context,io),runJob({...context,runId:`clock:${next}`},io)])
  assert.equal(overlap.action,"skip")
  assert.equal(locks.get(job.id),"manual:1")
  assert.equal(reads,1)
  assert.equal(due(job,0,0).nextDue,next)
  assert.equal((await runJob({...context,job:{...job,paused:true}},{})).action,"skip")
})

test("only confirmed transient reads retry, respecting pauses, backoff and budget", () => {
  const retry = {reason:"transient-read",now:1,paused:false,attempt:1}
  assert.deepEqual([1,2,3,4].map(attempt => retryDue({...retry,attempt})),[30001,120001,480001,null])
  assert.equal(retryDue({...retry,retryAfterMs:70000}),70001)
  for (const p of [{paused:true},{reason:"auth"},{reason:"ambiguous-write"},{retryAfterMs:-1}]) {
    assert.equal(retryDue({...retry,...p}),null)
  }
})

test("briefing reaches Head only, groups stations, filters deliveries, redacts failed reads", async () => {
  const snapshot = {
    lastBriefing:5,stations:[{id:"web",product:"Demo",free:1}],
    tasks:[{target:"web",state:"uncertain",result:"SECRET"}],
    orders:[{id:"o1",nodes:["done","done","reserved","waiting"].map((state,i) =>
      ({station:"web",id:`n${i}`,state,brief:"SECRET"}))}],
    records:[
      {space:"delivery",key:"dispatch:o1:n0",data:{outcome:"done",reportedAt:0}},
      {space:"delivery",key:"dispatch:o1:n1",data:{outcome:"done",reportedAt:10}},
      {space:"decision",key:"pending",data:{owner:"Chef",status:"pending"}},
      {space:"decision",key:"live",data:{status:"pending",proposal:{expiresAt:26}}},
      {space:"decision",key:"lapsed",data:{status:"pending",proposal:{expiresAt:25}}},
      {space:"decision",key:"settled",data:{status:"consumed"}},
      {space:"schedule",key:"jira",data:{lastAttempt:20,lastSuccess:10,error:"SECRET",nextDue:50000,skipped:3}}
    ]
  }
  const text = await runJob({job,runId:"clock:0",handler:"briefing"},
    {begin:() => true,head:t => t,snapshot:() => snapshot,now:() => 25})
  assert.equal(text,briefing(snapshot,25))
  for (const phrase of ["Demo / web","free slots: 1","o1:n1","In flight: o1:n2","o1:n3",
    "reconcile before retry","Chef: review proposal","Decision live","jira: stale","Next run: 1970","skipped: 3"]) assert.ok(text.includes(phrase))
  assert.doesNotMatch(text,/SECRET|nothing pending|o1:n0|time unknown|lapsed|settled/i)
  assert.match(briefing({},25),/unavailable/)
})
