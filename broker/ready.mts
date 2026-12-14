import { BrokerError, fail, nodeId, pickIds, positive, refName, SHA, slug } from './contract.mts';
import type { Detail, RefusalReason } from './contract.mts';
import type { Context, Handler } from './operations.mts';
import { pull } from './pulls.mts';
import { readyTargets } from './receipt.mts';
import type { ReadyTarget } from './receipt.mts';
import { ABSENT, READY_CHECK_QUERY, READY_MUTATION, READY_RUN_PAGE, READY_RUN_PAGES, READY_TIMELINE_PAGE, utcSecond } from './transport.mts';

type Data = Record<string,unknown>;
const data = (v:unknown):Data => v && typeof v === 'object' && !Array.isArray(v) ? v as Data : {};
const refuse = (reason:RefusalReason):never => fail('target-refused',reason);
const repository = (c:Context, v:unknown) => data(v).id === c.repo.id && data(v).full_name === c.repo.slug;

function restTarget(c:Context, item:Data, target:ReadyTarget, draft:boolean):boolean {
  const head = data(item.head), base = data(item.base);
  return item.number === target.prNumber && item.id === target.targetId && item.node_id === target.nodeId
    && item.state === 'open' && item.merged === false && item.draft === draft
    && repository(c,head.repo) && repository(c,base.repo)
    && head.ref === target.branch && base.ref === target.base && head.sha === target.sha;
}

function graphTarget(c:Context, item:Data, target:ReadyTarget, draft:boolean):boolean {
  return item.id === target.nodeId && item.number === target.prNumber
    && item.state === 'OPEN' && item.merged === false && item.isDraft === draft
    && data(item.repository).id === c.target.node_id && data(item.headRepository).id === c.target.node_id
    && item.headRefName === target.branch && item.baseRefName === target.base && item.headRefOid === target.sha;
}

const GRAPHQL_ERRORS:Record<string,Detail> = {FORBIDDEN:'graphql-forbidden',NOT_FOUND:'graphql-not-found',UNPROCESSABLE:'graphql-unprocessable'};
/** Only the fixed type of the first GraphQL error names the cause; its message never leaves the broker. */
function graphqlError(errors:unknown):Detail {
  const type = Array.isArray(errors) ? data(errors[0]).type : undefined;
  return typeof type === 'string' && Object.hasOwn(GRAPHQL_ERRORS,type) ? GRAPHQL_ERRORS[type] : 'graphql-other';
}

async function latestRun(c:Context, workflowId:number, target:ReadyTarget):Promise<Data> {
  const path = `/repos/${c.repo.slug}/actions/workflows/${workflowId}/runs?event=pull_request&head_sha=${target.sha}&per_page=${READY_RUN_PAGE}`;
  const ids = new Set<number>(), numbers = new Set<number>();
  let total = 0;
  let latest:Data|undefined, latestNumber = 0;
  for (let page = 1; page <= READY_RUN_PAGES; page++) {
    const result = await c.http('GET',`${path}&page=${page}`,c.token).catch(() => refuse('workflow-incomplete'));
    const {total_count:count, workflow_runs:runs} = result;
    if (!positive(count) || count > READY_RUN_PAGE * READY_RUN_PAGES || !Array.isArray(runs)) return refuse('workflow-incomplete');
    if (page === 1) total = count;
    const remaining = total - (page - 1) * READY_RUN_PAGE;
    if (count !== total || runs.length !== Math.min(READY_RUN_PAGE,remaining) || result.hasNext && remaining <= READY_RUN_PAGE) return refuse('workflow-incomplete');
    for (const item of runs) {
      const run = data(item);
      const origin = data(run.head_repository);
      const {id,run_number:number} = run;
      if (!positive(id) || ids.has(id) || !positive(number) || numbers.has(number) || !positive(run.run_attempt)
        || run.workflow_id !== workflowId || run.event !== 'pull_request' || !repository(c,run.repository) || run.head_sha !== target.sha
        || !positive(origin.id) || !slug(origin.full_name) || typeof run.head_branch !== 'string' || !run.head_branch) return refuse('workflow-incomplete');
      if ((origin.id === c.repo.id) !== (origin.full_name === c.repo.slug)) return refuse('workflow-unbound');
      ids.add(id);
      numbers.add(number);
      if (number > latestNumber && repository(c,origin) && run.head_branch === target.branch) {
        latest = run;
        latestNumber = number;
      }
    }
    if (remaining <= READY_RUN_PAGE) break;
  }
  return latest ?? refuse('workflow-unbound');
}

function bindRun(c:Context, run:Data, target:ReadyTarget):void {
  const associated = run.pull_requests;
  // A reused branch and SHA do not identify the pull request or its run base.
  if (!Array.isArray(associated) || associated.length !== 1) return refuse('workflow-unbound');
  const pr = data(associated[0]), head = data(pr.head), base = data(pr.base);
  if (pr.number !== target.prNumber || pr.id !== target.targetId
    || data(base.repo).id !== c.repo.id || data(head.repo).id !== c.repo.id
    || base.ref !== target.base || head.ref !== target.branch || head.sha !== target.sha) refuse('workflow-unbound');
}

function checkBaseHistory(value:unknown, runCreatedAt:string):void {
  const {nodes,pageInfo} = data(value);
  if (!Array.isArray(nodes) || nodes.length > READY_TIMELINE_PAGE || data(pageInfo).hasNextPage !== false) return refuse('unexpected-answer');
  const ids = new Set<string>();
  let stale = false;
  for (const event of nodes) {
    const {__typename,id,createdAt} = data(event);
    if (__typename !== 'BaseRefChangedEvent' && __typename !== 'AutomaticBaseChangeSucceededEvent') refuse('unexpected-answer');
    if (!nodeId(id) || ids.has(id) || !utcSecond(createdAt)) return refuse('unexpected-answer');
    ids.add(id);
    if (createdAt >= runCreatedAt) stale = true;
  }
  if (stale) refuse('workflow-unbound');
}

async function checkHead(c:Context, target:ReadyTarget, runCreatedAt:string):Promise<void> {
  // Include the original run's whole second even when GitHub's since filter is exclusive.
  const since = new Date(Date.parse(runCreatedAt) - 1000).toISOString().replace('.000Z','Z');
  // The refusal stays unexpected-answer; its detail keeps the transport class or GraphQL type for a mutate-time cause.
  const response = await c.http('POST','/graphql',c.token,{query:READY_CHECK_QUERY,variables:{pullRequestId:target.nodeId,since}})
    .catch((e:unknown) => fail('target-refused','unexpected-answer',e instanceof BrokerError ? e.detail : undefined));
  if (Object.hasOwn(response,'errors')) fail('target-refused','unexpected-answer',graphqlError(response.errors));
  const item = data(data(response.data).node);
  if (typeof item.headRefOid !== 'string' || !SHA.test(item.headRefOid)) refuse('unexpected-answer');
  if (item.headRefOid !== target.sha) refuse('head-moved');
  if (!graphTarget(c,item,target,true)) refuse('pull-not-open-draft');
  const commits = data(item.commits).nodes;
  if (!Array.isArray(commits) || commits.length !== 1) return refuse('checks-not-green');
  const commit = data(data(commits[0]).commit), rollup = data(commit.statusCheckRollup);
  if (commit.oid !== target.sha) refuse('head-moved');
  if (rollup.state !== 'SUCCESS' || !positive(data(rollup.contexts).totalCount)) refuse('checks-not-green');
  checkBaseHistory(item.timelineItems,runCreatedAt);
}

export const readyHandler:Handler = {
  kind:'pull',
  fields:() => ({}),
  requests:13,
  async preflight(c) {
    const {prNumber,sha} = c.request as {prNumber:number;sha:string};
    const workflowId = c.repo.ready?.workflowId ?? fail('policy-invalid');
    const item = await c.http('GET',`/repos/${c.repo.slug}/pulls/${prNumber}`,c.token,undefined,true).catch(() => refuse('unexpected-answer'));
    if (item === ABSENT) refuse('pull-not-found');
    const head = data(item.head), base = data(item.base);
    if (item.number !== prNumber || !positive(item.id) || !nodeId(item.node_id) || !nodeId(c.target.node_id) || !refName(head.ref)
      || !refName(base.ref) || !repository(c,base.repo) || typeof head.sha !== 'string' || !SHA.test(head.sha)) return refuse('unexpected-answer');
    if (!repository(c,head.repo)) refuse('foreign-head');
    if (head.sha !== sha) refuse('head-moved');
    const target = {prNumber,sha,targetId:item.id,nodeId:item.node_id,branch:head.ref,base:base.ref};
    if (!restTarget(c,item,target,true)) refuse('pull-not-open-draft');
    const run = await latestRun(c,workflowId,target);
    bindRun(c,run,target);
    if (run.status !== 'completed' || run.conclusion !== 'success') refuse('workflow-not-green');
    const runCreatedAt = run.created_at;
    if (!utcSecond(runCreatedAt)) return refuse('workflow-incomplete');
    await checkHead(c,target,runCreatedAt);
    return {...target,runCreatedAt};
  },
  async mutate(c, receipt) {
    if (!readyTargets(receipt) || !utcSecond(receipt.runCreatedAt)) fail('outcome-unknown');
    // Read the head and retarget history again after the durable write-ahead receipt,
    // immediately before the only mutation. Preflight provides specific refusals.
    await checkHead(c,receipt,receipt.runCreatedAt);
    const clientMutationId = c.request.operationId;
    const response = await c.http('POST','/graphql',c.token,{query:READY_MUTATION,variables:{pullRequestId:receipt.nodeId,clientMutationId}});
    const payload = data(data(response.data).markPullRequestReadyForReview);
    // The provider offers no expected-head input. Verify the head returned by
    // the mutation before treating the acknowledgment as evidence of Ready.
    if (Object.hasOwn(response,'errors')) fail('outcome-unknown',undefined,graphqlError(response.errors));
    if (payload.clientMutationId !== clientMutationId || !nodeId(c.target.node_id)
      || !graphTarget(c,data(payload.pullRequest),receipt,false)) fail('outcome-unknown',undefined,'ready-unconfirmed');
    return {readyConfirmed:true};
  },
  known:receipt => readyTargets(receipt) && receipt.readyConfirmed === true,
  async readback(c, receipt) {
    if (!readyTargets(receipt) || receipt.readyConfirmed !== true) fail('outcome-unknown');
    const item = await pull(c.http,c.token,c.repo.slug,receipt.prNumber,'verification-failed');
    if (!restTarget(c,item,receipt,false)) fail('outcome-unknown');
  },
  ids:receipt => pickIds(receipt,['prNumber','targetId','sha']),
  attribution:() => 'authenticated-installation',
};
