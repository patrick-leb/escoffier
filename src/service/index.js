import { briefing } from "./briefing.js"
import { due, validateJob } from "./clock.js"
import { discoverJira, handleIntake, homeIssues } from "./intake.js"

export { briefing, due, validateJob, discoverJira, handleIntake, homeIssues }
export { retryDue } from "./clock.js"
export { intake, validItem, jiraPrompt, claimCheckpoint } from "./intake.js"
export { slack, handleSlack } from "./slack.js"

// Optional host helpers. Enqueue is idempotent by taskId. Advance uses
// the version of the original schedule record and may skip unchanged no-run ticks.
export async function tick(job, record, now, io) {
  const plan = due(job,record.cursor,now)
  if (plan.run && await io.enqueue({taskId:plan.run.id,kind:"job",target:job.id,
    payload:{at:plan.run.at},due:plan.run.at}) !== true) return false
  return io.advance(job.id,record.version,plan)
}

// Handler selection and scope come from private registration only. begin
// must CAS the active run, including for manual tasks, before any I/O.
// The host retains the lock for pending reports and uncertain effects.
export async function runJob(context, io) {
  const {job,runId,handler} = context
  if (!validateJob(job) || job.paused || typeof runId !== "string" ||
      !/^[a-zA-Z0-9:_-]{1,160}$/.test(runId) ||
      !(job.kind === "agent" ? handler === "jira" : ["briefing","github","forge"].includes(handler)) ||
      await io.begin(job.id,runId) !== true) return {action:"skip",reason:"inactive"}
  switch (handler) {
    case "jira":
      return discoverJira({...context,jobId:job.id},io)
    case "github":
      return handleIntake(await homeIssues(context,io),context,io)
    case "briefing":
      return io.head(briefing(await io.snapshot(),io.now()))
    case "forge":
      return io.reconcile()
  }
}
