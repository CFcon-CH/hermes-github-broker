import { causeOf, fail, pickIds, positive, refName, sameObjectFormat } from './contract.mts';
import type { Context, Handler } from './operations.mts';
import { ABSENT } from './transport.mts';

type Target = {tag:string; sha:string};
const endpoint = (c:Context) => `/repos/${c.repo.slug}`;
const record = (value:unknown) => (value ?? {}) as Record<string,unknown>;
const tagRef = (tag:string) => `refs/tags/${tag}`;
const commitRef = (answer:Record<string,unknown>, ref:string) =>
  answer.ref === ref && record(answer.object).type === 'commit';
function readTag(c:Context, tag:string) {
  return c.http('GET',`${endpoint(c)}/git/ref/tags/${tag}`,c.token,undefined,true);
}
function matchesTag(answer:Record<string,unknown>, target:Target) {
  return commitRef(answer,tagRef(target.tag)) && record(answer.object).sha === target.sha;
}

async function requireReachable(c:Context, sha:string):Promise<void> {
  const branch = c.target.default_branch;
  if (!refName(branch)) fail('target-refused','unexpected-answer');
  const branchRef = await c.http('GET',`${endpoint(c)}/git/ref/heads/${branch}`,c.token);
  const tip = record(branchRef.object).sha;
  if (!commitRef(branchRef,`refs/heads/${branch}`) || !sameObjectFormat(tip,sha)) fail('target-refused','unexpected-answer');
  // Compare the default tip (BASE) to the proposed tag (HEAD). The summary is
  // independent of the commit list; page 2 omits the potentially large file list.
  const comparison = await c.http('GET',`${endpoint(c)}/compare/${tip}...${sha}?per_page=1&page=2`,c.token);
  if (record(comparison.base_commit).sha !== tip || record(comparison.merge_base_commit).sha !== sha || comparison.ahead_by !== 0) fail('target-refused');
  const consistent = tip === sha
    ? comparison.status === 'identical' && comparison.behind_by === 0
    : comparison.status === 'behind' && positive(comparison.behind_by);
  if (!consistent) fail('target-refused');
}

export const tagHandler: Handler = {
  kind:'tag',
  fields:() => ({}),
  async preflight(c) {
    const target = c.request as Target;
    await requireReachable(c,target.sha);
    const current = await readTag(c,target.tag);
    if (current !== ABSENT) {
      if (!matchesTag(current,target)) fail('target-refused');
      c.tagPresent = true;
    }
    return {tag:target.tag,sha:target.sha};
  },
  async mutate(c, receipt) {
    const target = receipt as Target;
    if (c.tagPresent) return {};
    try {
      await c.http('POST',`${endpoint(c)}/git/refs`,c.token,{ref:tagRef(target.tag),sha:target.sha});
    } catch (e) {
      // A 422 can be a concurrent create. Only the subsequent GET can settle it.
      if (causeOf(e) !== 'http-422') throw e;
    }
    return {};
  },
  known:() => true,
  async readback(c, receipt) {
    const target = receipt as Target;
    if (!matchesTag(await readTag(c,target.tag),target)) fail('verification-failed');
  },
  ids:receipt => pickIds(receipt,['tag','sha']),
  // A matching ref is evidence of state, not authorship of a concurrent or existing tag.
  attribution:() => 'authenticated-installation',
};
