import { fail, isBotActor, positive, sameObjectFormat } from './contract.mts';
import { MERGE_COMMITS, MERGE_JOBS, MERGE_PAGE } from './transport.mts';
import { kanbanVerdict } from './merge-kanban.mts';
import type { Context } from './operations.mts';

export type Data = Record<string,unknown>;
export const data = (value:unknown):Data => (value ?? {}) as Data;
const SONAR_APP_ID = 12526, ACTIONS_APP_ID = 15368;
const SONAR_CHECK = 'SonarCloud Code Analysis';
const WORKFLOW = /^\.github\/workflows(?:\/|$)/i;
const refuse = ():never => fail('target-refused');

type Run = {id:number; name:string; app:number; green:boolean; sonar:boolean};
// Proof from the Actions job API that the runs of one group are attempts of one job, never siblings of one attempt:
// an Actions job ID is its check run ID. Returns the run of the highest attempt, which must also carry the highest ID.
async function newestAttempt(c:Context, sha:string, group:Run[]):Promise<Run> {
  const attempts = new Set<number>();
  let run:unknown, top = 0, newest = group[0];
  for (const entry of group) {
    const job = await c.http('GET',`/repos/${c.repo.slug}/actions/jobs/${entry.id}`,c.token), attempt = job.run_attempt;
    run ??= job.run_id;
    if (job.id !== entry.id || job.head_sha !== sha || job.name !== entry.name || !positive(job.run_id) || job.run_id !== run
      || !positive(attempt) || attempts.has(attempt)) return refuse();
    attempts.add(attempt);
    if (attempt > top) { top = attempt; newest = entry; }
  }
  return group.some(entry=>entry.id > newest.id) ? refuse() : newest;
}

async function checkRuns(c:Context, sha:string):Promise<void> {
  const endpoint = `/repos/${c.repo.slug}/commits/${sha}/check-runs?filter=all&per_page=${MERGE_PAGE}`;
  const {total_count:count,check_runs:runs} = await c.http('GET',endpoint,c.token);
  if (!positive(count) || count > MERGE_PAGE || !Array.isArray(runs) || runs.length !== count) return refuse();
  // filter=all also lists superseded attempts. Runs are grouped by app, check suite and name, and every entry,
  // superseded or not, must be well formed before anything else is decided.
  const ids = new Set<number>(), groups = new Map<string,Run[]>();
  for (const item of runs) {
    const {id,head_sha,status,conclusion,name,app,check_suite} = data(item), appId = data(app).id, suite = data(check_suite).id;
    if (!positive(id) || ids.has(id) || head_sha !== sha || !positive(appId) || !positive(suite)
      || typeof name !== 'string' || !name) return refuse();
    ids.add(id);
    const key = JSON.stringify([appId,suite,name]), run = {id,name,app:appId,green:status === 'completed' && conclusion === 'success',
      sonar:name === SONAR_CHECK && appId === SONAR_APP_ID};
    groups.set(key,[...groups.get(key) ?? [],run]);
  }
  // A group that is green throughout hides nothing and needs no supersession. Any other group refuses, unless it is a
  // GitHub Actions group of several runs: there a red run may be superseded, but only by a proven newer attempt of the
  // same job. A same-named sibling job of the same attempt lands in the same group and must never be superseded.
  const disputed:Run[][] = [];
  let sonar = false, lookups = 0;
  for (const group of groups.values()) {
    if (group.every(run=>run.green)) { sonar ||= group[0].sonar; continue; }
    if (group.length === 1 || group[0].app !== ACTIONS_APP_ID) return refuse();
    disputed.push(group);
    lookups += group.length;
  }
  if (!sonar || lookups > MERGE_JOBS) return refuse();
  for (const group of disputed) if (!(await newestAttempt(c,sha,group)).green) return refuse();
}

function checkPaths(files:unknown[]):void {
  for (const file of files) {
    const {filename,previous_filename:previous,status} = data(file);
    if (typeof filename !== 'string' || WORKFLOW.test(filename)) return refuse();
    if (status === 'renamed' && typeof previous !== 'string') return refuse();
    if (typeof previous === 'string' && WORKFLOW.test(previous)) return refuse();
  }
}

async function workflowsUnchanged(c:Context, item:Data, sha:string):Promise<void> {
  const base = data(item.base).sha, count = item.changed_files;
  if (!sameObjectFormat(base,sha) || !positive(count) || count >= 300) return refuse();
  const repo = `/repos/${c.repo.slug}`;
  const result = await c.http('GET',`${repo}/compare/${base}...${sha}?per_page=${MERGE_COMMITS}&page=1`,c.token);
  const {files,commits,total_commits:total} = result;
  if (data(result.base_commit).sha !== base || !Array.isArray(files) || files.length !== count) return refuse();
  checkPaths(files);
  // The aggregate diff is not enough: a later commit can revert a workflow edit.
  // Require an entirely visible linear chain, from the compare merge base to the exact head.
  let parent = data(result.merge_base_commit).sha;
  if (!sameObjectFormat(parent,sha) || !positive(total) || total > MERGE_COMMITS || !Array.isArray(commits) || commits.length !== total) return refuse();
  const seen = new Set<unknown>([parent]);
  for (const commit of commits) {
    const id = data(commit).sha;
    if (!sameObjectFormat(id,sha) || seen.has(id)) return refuse();
    seen.add(id);
    const details = await c.http('GET',`${repo}/commits/${id}`,c.token);
    const changed = details.files, parents = details.parents;
    if (details.sha !== id || !Array.isArray(parents) || parents.length !== 1 || data(parents[0]).sha !== parent
      || !Array.isArray(changed) || changed.length >= 30) return refuse();
    checkPaths(changed);
    parent = id;
  }
  if (parent !== sha) refuse();
}

async function githubApproved(c:Context, authorId:number, sha:string):Promise<boolean> {
  const pr = c.request.prNumber;
  const {items} = await c.http('GET',`/repos/${c.repo.slug}/pulls/${pr}/reviews?per_page=${MERGE_PAGE}`,c.token,undefined,false,true);
  // A full page is ambiguous: there may be a later dismissal or changes request.
  const reviews = items as unknown[]; // Transport list mode has already required an array.
  if (reviews.length >= MERGE_PAGE) return false;
  const verdicts = new Map<number,boolean>();
  for (const value of reviews) {
    const review = data(value);
    const bot = c.identity.reviewBots!.find(candidate=>isBotActor(candidate,review.user));
    if (!bot || bot.botId === authorId || review.state === 'COMMENTED' || review.state === 'PENDING') continue;
    // GitHub returns reviews in chronological order. Only the latest decisive
    // review by each configured peer can authorize the exact head under review.
    verdicts.set(bot.botId,review.state === 'APPROVED' && review.commit_id === sha);
  }
  return [...verdicts.values()].includes(true);
}

export async function checkClaudeMerge(c:Context, item:Data):Promise<void> {
  const sha = c.request.sha!;
  await checkRuns(c,sha);
  const author = c.identity.reviewBots!.find(bot=>isBotActor(bot,item.user));
  if (!author) return refuse();
  await workflowsUnchanged(c,item,sha);
  // 'none' is the only branch that defers to the GitHub reviews; a board approval admits on its own, and a veto (or any
  // value outside the verdict type) refuses before the reviews are read.
  switch (await kanbanVerdict(c,author.runtime)) {
    case 'none': if (!await githubApproved(c,author.botId,sha)) refuse(); return;
    case 'approved': return;
    default: return refuse();
  }
}
