import { fail, isBotActor, positive, sameObjectFormat } from './contract.mts';
import { MERGE_COMMITS, MERGE_PAGE } from './transport.mts';
import { kanbanVerdict } from './merge-kanban.mts';
import type { Context } from './operations.mts';

export type Data = Record<string,unknown>;
export const data = (value:unknown):Data => (value ?? {}) as Data;
const SONAR_APP_ID = 12526;
const SONAR_CHECK = 'SonarCloud Code Analysis';
const WORKFLOW = /^\.github\/workflows(?:\/|$)/i;
const refuse = ():never => fail('target-refused');

async function checkRuns(c:Context, sha:string):Promise<void> {
  const endpoint = `/repos/${c.repo.slug}/commits/${sha}/check-runs?filter=all&per_page=${MERGE_PAGE}`;
  const {total_count:count,check_runs:runs} = await c.http('GET',endpoint,c.token);
  if (!positive(count) || count > MERGE_PAGE || !Array.isArray(runs) || runs.length !== count) return refuse();
  // filter=all also lists superseded attempts. Per app, check suite and name only the newest run (highest id) decides;
  // a re-run job is a new check run in the same suite. Every entry, superseded or not, must still be well formed.
  const ids = new Set<number>(), newest = new Map<string,{id:number,green:boolean,sonar:boolean}>();
  for (const item of runs) {
    const {id,head_sha,status,conclusion,name,app,check_suite} = data(item), appId = data(app).id, suite = data(check_suite).id;
    if (!positive(id) || ids.has(id) || head_sha !== sha || !positive(appId) || !positive(suite)
      || typeof name !== 'string' || !name) return refuse();
    ids.add(id);
    const key = JSON.stringify([appId,suite,name]);
    if (id > (newest.get(key)?.id ?? 0)) newest.set(key,{id,green:status === 'completed' && conclusion === 'success',
      sonar:name === SONAR_CHECK && appId === SONAR_APP_ID});
  }
  let sonar = false;
  for (const run of newest.values()) {
    if (!run.green) return refuse();
    sonar ||= run.sonar;
  }
  if (!sonar) refuse();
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
