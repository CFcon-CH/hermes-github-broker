import { fail, isBotActor, matches, pickIds, positive, sameObjectFormat, SHA } from './contract.mts';
import { owner, pull } from './pulls.mts';
import type { Context, Handler } from './operations.mts';
import { checkClaudeMerge } from './merge-guard.mts';
import { MERGE_COMMITS, MERGE_JOBS } from './transport.mts';
const side = (value:unknown) => (value ?? {}) as Record<string, unknown>;
// config.mts admits pr.merge only for a repository with a merge entry.
const method = (c:Context) => c.identity.repositories.find(r => r.slug === c.repo.slug)?.merge?.method ?? fail('policy-invalid');
function checkTarget(c:Context,item:Record<string,unknown>):void {
  if (item.state !== 'open' || item.merged !== false || item.draft !== false || side(item.base).ref !== c.target.default_branch
    || owner(item.head) !== c.repo.slug || side(item.head).sha !== c.request.sha || item.mergeable !== true) fail('target-refused');
}
export const mergeHandler: Handler = {
  kind:'pull',
  requests:12 + MERGE_COMMITS + MERGE_JOBS,
  fields:() => ({}),
  async preflight(c) {
    // config.mts admits pr.merge for Claude alone; refuse here too, so no runtime ever merges without the guard.
    if (c.runtime !== 'claude') fail('policy-invalid');
    const r = c.request, slug = c.repo.slug;
    const item = await pull(c.http, c.token, slug, r.prNumber!, 'target-refused');
    checkTarget(c,item);
    await checkClaudeMerge(c,item);
    const current = await pull(c.http,c.token,slug,r.prNumber!,'target-refused');
    checkTarget(c,current);
    if (current.id !== item.id || side(current.base).sha !== side(item.base).sha) fail('target-refused');
    return {prNumber:r.prNumber, targetId:item.id as number, sha:r.sha};
  },
  async mutate(c, _receipt, save) {
    // Known before the PUT: a lost answer is settled by verify or a retry, never by a second PUT.
    save({});
    const result = await c.http('PUT', `/repos/${c.repo.slug}/pulls/${c.request.prNumber}/merge`, c.token, {sha:c.request.sha, merge_method:method(c)});
    if (!matches(result.sha,SHA)) return {};
    // The write may already have happened; keep the known receipt for later readback, not this answer.
    if (!sameObjectFormat(result.sha,c.request.sha!)) fail('verification-failed');
    return {mergeSha:result.sha};
  },
  known:receipt => positive(receipt.prNumber) && positive(receipt.targetId),
  async readback(c, receipt) {
    if (!receipt.prNumber || !receipt.targetId || !receipt.sha) fail('outcome-unknown');
    const item = await pull(c.http, c.token, c.repo.slug, receipt.prNumber, 'verification-failed');
    // GitHub omitted merge_commit_sha from the pull answer under a contents-only
    // installation token (observed in practice), so it is checked only when present.
    const commit = item.merge_commit_sha;
    if (item.id !== receipt.targetId || item.merged !== true || !isBotActor(c.identity, item.merged_by) || side(item.head).sha !== receipt.sha
      || (commit != null && !sameObjectFormat(commit,receipt.sha))) fail('verification-failed');
  },
  ids:receipt => pickIds(receipt, ['prNumber', 'targetId', 'mergeSha']),
  attribution:() => 'bot-actor',
};
