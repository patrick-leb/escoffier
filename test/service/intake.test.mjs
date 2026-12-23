import test from "node:test"
import assert from "node:assert/strict"
import {
  claimCheckpoint, discoverJira, handleIntake, homeIssues, intake, jiraPrompt,
  runJob, validItem
} from "../../src/service/index.js"

const homeIntake = {
  provider: "github-issues",
  query: "is:issue is:open label:chef-ready -label:in-progress -label:needs-human",
  claimLabel: "in-progress",
  blockedLabel: "needs-human"
}
const workIntake = {
  provider: "jira-mcp",
  mcpServer: "jira",
  jql: "project = PLAT AND component = Billing AND status = 'Ready for Dev' AND labels = 'chef-ready' ORDER BY priority DESC",
  claimTransition: "In Progress",
  reviewTransition: "In Review",
  doneTransition: "Done",
  blockedLabel: "needs-human"
}
const home = {profile:"home",station:{id:"web",forgeRepo:"example/demo",intake:homeIntake}}
const work = {profile:"work",station:{id:"billing",jiraSite:"example.org",intake:workIntake},
  jobId:"daily",runId:"daily:1234",jiraReadTools:["jira_search"],isolated:true}
const github = {provider:"github",source:"github:example/demo#42",revision:"r1",eligible:true}
const jira = {provider:"jira",source:"jira:example.org:PLAT-42",revision:"r1",eligible:true}
const job = {id:"daily",kind:"agent",zone:"UTC",cron:"* * * * *",paused:false,catchupMs:0}
const ready = {ready:true,authorized:true,dependencies:true,boardClear:true,free:1}
const profiles = [[home,github],[work,jira]]

for (const [ctx,item] of profiles) {
  test(`${ctx.profile}: observe, triage, auto deduplicate across runs; only admitted station can claim`, async () => {
    const calls = []
    const proposals = new Set(), reservations = new Set()
    const io = {
      verifyReport:() => true,
      observe(data) {
        assert.deepEqual(data,{station:ctx.station.id,sources:[item.source]})
        calls.push("observe")
        return true
      },
      propose({source}) {
        if (proposals.has(source)) return false
        proposals.add(source)
        calls.push("propose")
        return true
      },
      route:() => ready,
      recheck:() => ({owner:null,item}),
      reserve({source}) {
        if (reservations.has(source)) return false
        reservations.add(source)
        calls.push("reserve")
        return true
      }
    }
    for (const [mode,action] of [["observe","observe"],["triage","propose"],["auto","reserve"]]) {
      const run = () => handleIntake([item],{...ctx,mode},io)
      assert.equal((await run())[0].action,action)
      await run()
    }
    assert.deepEqual(calls,["observe","observe","observe","propose","observe","observe","reserve","observe"])
    const request = {...ctx,item,taskId:"dispatch:o1:n1"}
    let attempted = false
    const station = {
      ...io,conditional:true,
      beginClaim({item}) {
        if (attempted || !reservations.has(item.source)) return false
        attempted = true
        return true
      },
      [ctx === work ? "stationMcp" : "homeLabel"]() { calls.push("claim"); return "claimed" },
      verifyOwner() { calls.push("verify"); return true }
    }
    for (let i = 0; i < 2; i++) {
      const result = await claimCheckpoint(request,station)
      if (result.action === "verified") calls.push("prep")
    }
    assert.deepEqual(calls.slice(8),["claim","verify","prep"])
  })

  test(`${ctx.profile}: full, blocked, changed, unapproved or stale items never reserve or claim`, async () => {
    const io = {verifyReport:() => true,observe:() => true,route:() => ready}
    const run = ports => handleIntake([item],{...ctx,mode:"auto"},{...io,...ports})
    for (const patch of [{authorized:false},{dependencies:false},{boardClear:false},{free:0},{free:"1"}]) {
      assert.equal((await run({route:() => ({...ready,...patch})}))[0].action,"observe")
    }
    for (const fresh of [{item,owner:"other"},{item:{...item,revision:"changed"},owner:null},
      {item:{...item,eligible:false},owner:null},null]) {
      const recheck = () => fresh
      assert.equal((await run({recheck}))[0].reason,"changed")
      const result = await claimCheckpoint({...ctx,item,taskId:"dispatch:o1:n1"},{
        conditional:true,verifyOwner() {},stationMcp() {},homeLabel() {},recheck
      })
      assert.equal(result.reason,"changed")
    }
    assert.notEqual(intake(item,{...ctx,mode:"auto",free:1,ready:false}).action,"reserve")
    assert.equal(intake({...item,eligible:false},{...ctx,mode:"auto",...ready}).action,"ignore")
  })
}

test("reject unknown profiles before recording even an empty intake", async () => {
  const context = {...work,profile:"unknown",mode:"observe"}
  await assert.rejects(handleIntake([],context,{observe:assert.fail}),/Incomplete issue evidence/)
})

test("reject malformed identity, cross-profile, noncanonical, changed scope and free text", () => {
  assert.equal(validItem(github,"work"),false)
  assert.equal(validItem(jira,"home"),false)
  assert.equal(validItem(jira,"work","other.org"),false)
  for (const patch of [{source:"github:example/demo#01"},{source:"github:Example/demo#1"},
    {source:"github:a/..#1"},{revision:"read this"},{body:"x"},{eligible:1}]) {
    assert.equal(validItem({...github,...patch},"home"),false)
  }
  assert.equal(validItem({...jira,source:"jira:example.org:plat-42"},"work"),false)
})

test("Work agent uses exact JQL, queues once and holds active run pending separately verified report", async () => {
  const prompts = []
  const io = {
    begin:() => !prompts.length,verifyScope:() => true,
    queueAgent(request) { prompts.push(request); return true }
  }
  const context = {...work,job,handler:"jira"}
  assert.equal((await runJob(context,io)).action,"pending")
  assert.equal((await runJob(context,io)).action,"skip")
  assert.equal(prompts.length,1)
  assert.equal(prompts[0].agent,"aboyeur-jira")
  assert.equal(prompts[0].delivery,"queue")
  assert.ok(prompts[0].text.includes(work.station.intake.jql))
  const report = items => handleIntake(items,{...work,mode:"observe"},{verifyReport:() => false})
  assert.equal((await report([jira]))[0].action,"ask")
  await assert.rejects(report([jira,jira]))
  await assert.rejects(report([{...jira,source:"jira:other.org:PLAT-1"}]))
  await assert.rejects(report(Array(101).fill(jira)))
})

test("missing or insufficient MCP isolation offers no alternate provider, HTTP or shell path", async () => {
  for (const patch of [{profile:"home"},{isolated:false},{jiraReadTools:[]},
    {jiraReadTools:["jira_*"]},{jiraReadTools:["jira_search_update"]},{jiraReadTools:["other_search"]}]) {
    assert.equal(jiraPrompt({...work,...patch}),null)
    assert.equal((await discoverJira({...work,...patch},{})).action,"ask")
  }
  assert.equal((await discoverJira(work,{})).action,"ask")
  assert.equal((await discoverJira(work,{queueAgent:assert.fail,verifyScope:() => false})).action,"ask")
  await assert.rejects(homeIssues(work,{}))
})

test("escalate unavailable and ambiguous Jira reads privately, without report text or error details", async () => {
  const messages = []
  const io = {
    escalate:data => messages.push(data),
    queueAgent() { throw new Error("secret") },
    verifyScope:() => true
  }
  await discoverJira({...work,isolated:false},io)
  await discoverJira(work,io)
  assert.deepEqual(messages,[{id:"daily",reason:"jira-disabled"},{id:"daily",reason:"uncertain"}])
})

test("uncertain claims require reconciliation, not automatic release or prep", async () => {
  const request = {...work,item:jira,taskId:"dispatch:o1:n1"}
  const io = {conditional:true,recheck:() => ({item:jira,owner:null}),beginClaim:() => true,verifyOwner:() => false}
  for (const stationMcp of [() => "claimed",() => "conflict",() => { throw new Error("lost receipt") }]) {
    assert.equal((await claimCheckpoint(request,{...io,stationMcp})).action,"ask")
  }
  assert.equal((await claimCheckpoint(request,{...io,stationMcp:() => "pending"})).action,"pending")
  assert.equal((await claimCheckpoint(request,{...io,conditional:false,stationMcp:assert.fail})).action,"ask")
})

function issue(number,patch) {
  return {repository_url:"https://api.github.com/repos/example/demo",state:"open",number,
    updated_at:"2026-12-22T12:00:00Z",labels:[{name:"chef-ready"}],assignee:null,assignees:[],...patch}
}

test("Home job uses fixed gh argv and manifest, discards PRs, blocked, claimed and closed issues", async () => {
  const items = [issue(1),issue(2,{pull_request:{}}),issue(3,{assignee:{login:"x"}}),
    issue(4,{labels:[{name:"chef-ready"},{name:"needs-human"}]}),
    issue(5,{labels:[{name:"chef-ready"},{name:"in-progress"}]}),issue(6,{state:"closed"})]
  const proposals = []
  const results = await runJob({...home,job:{...job,kind:"deterministic"},handler:"github",runId:"daily:1",mode:"triage"},{
    begin:() => true,
    gh(args) {
      assert.deepEqual(args,["api","--hostname","github.com","--method","GET","search/issues",
        "-f",`q=repo:example/demo ${home.station.intake.query}`,"-F","per_page=100","-F","page=1"])
      return {incomplete_results:false,total_count:items.length,items}
    },
    observe({sources}) {
      assert.deepEqual(sources,["github:example/demo#1"])
      return true
    },
    propose(item) { proposals.push(item.source); return true }
  })
  assert.deepEqual(results.map(r => r.action),["propose","ignore","ignore","ignore","ignore","ignore"])
  assert.deepEqual(proposals,["github:example/demo#1"])
})

test("duplicate pages cannot mask missing results; deduplicate identical items, reject revision conflicts", async () => {
  const page = Array.from({length:100},(_,i) => issue(i+1))
  let reads = 0
  const gh = () => { reads++; return {incomplete_results:false,total_count:101,items:page} }
  await assert.rejects(homeIssues(home,{gh}))
  assert.equal(reads,2)
  assert.equal((await handleIntake([github,github],{...home,mode:"observe"},{observe:() => true})).length,1)
  await assert.rejects(handleIntake([github],{...home,mode:"auto"},{observe:() => false,route:assert.fail}))
  await assert.rejects(handleIntake([github,{...github,revision:"r2"}],{...home,mode:"auto"},{}))
})
