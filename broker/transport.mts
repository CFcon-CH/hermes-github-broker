import { BrokerError, fail, nodeId, object, OBJECT_ID, UUID } from './contract.mts';
import type { Detail, TransportDetail } from './contract.mts';
import { prCreateValidation } from './pr-create-validation.mts';
/** The one answer of a GET that was asked to treat 404 as absent. Compare by identity. */
export const ABSENT: Record<string, unknown> = Object.freeze({});
/** `list` reads a top-level JSON array as `{items}` (GET only, and only there with a query); any other answer must be an object. */
export type Http = (method:typeof METHODS[number], endpoint:string, token:string, body?:Record<string, unknown>, absent?:boolean, list?:boolean) => Promise<Record<string, unknown>>;
// Created/accepted/no-content answers may carry no body (workflow run rerun and cancel).
const EMPTY_OK = [201, 202, 204];
const PATH = /^\/(?:[A-Za-z0-9_./-]|%5B|%5D)+$/, QUERY = /^\/(?:[A-Za-z0-9_./-]|%5B|%5D)+\?[A-Za-z0-9_.=&:/-]+$/;
// No DELETE: branch.delete deletes through the broker's leased git push, never through the REST API.
const METHODS = ['GET','POST','PATCH','PUT'] as const;
const REPO_PATH = '/repos/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+';
const CREATE_PULL_PATH = new RegExp(`^${REPO_PATH}/pulls$`);
const TAG_COMPARE = new RegExp(`^${REPO_PATH}/compare/${OBJECT_ID.source}\\.\\.\\.${OBJECT_ID.source}\\?per_page=1&page=2$`);
export const MERGE_PAGE = 100;
export const MERGE_COMMITS = 10;
/** Actions job lookups one merge may make to prove that check runs are attempts of one job. */
export const MERGE_JOBS = 20;
const MERGE_COMPARE = new RegExp(`^${REPO_PATH}/compare/${OBJECT_ID.source}\\.\\.\\.${OBJECT_ID.source}\\?per_page=${MERGE_COMMITS}&page=1$`);
const MERGE_JOB = new RegExp(`^${REPO_PATH}/actions/jobs/[1-9][0-9]*$`);
const MERGE_CHECKS = new RegExp(`^${REPO_PATH}/commits/${OBJECT_ID.source}/check-runs\\?filter=all&per_page=${MERGE_PAGE}$`);
export const READY_RUN_PAGE = 25, READY_RUN_PAGES = 3, READY_TIMELINE_PAGE = 25;
const UTC_SECOND = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export function utcSecond(value:unknown):value is string {
  if (typeof value !== 'string' || !UTC_SECOND.test(value)) return false;
  const millis = Date.parse(value);
  // Date.parse alone normalizes out-of-range days in otherwise ISO-shaped dates.
  return Number.isFinite(millis) && new Date(millis).toISOString() === value.replace('Z','.000Z');
}
const READY_RUNS = new RegExp(`^${REPO_PATH}/actions/workflows/[1-9][0-9]*/runs\\?event=pull_request&head_sha=${OBJECT_ID.source}&per_page=${READY_RUN_PAGE}&page=[1-${READY_RUN_PAGES}]$`);

// No operation can submit a caller-provided GraphQL document.
const READY_PULL_FIELDS = 'id number state merged isDraft headRefOid headRefName baseRefName repository { id } headRepository { id }';
export const READY_CHECK_QUERY = `query BrokerReadyCheck($pullRequestId: ID!, $since: DateTime!) {
  node(id: $pullRequestId) {
    ... on PullRequest {
      ${READY_PULL_FIELDS}
      timelineItems(first: ${READY_TIMELINE_PAGE}, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT], since: $since) {
        pageInfo { hasNextPage }
        nodes {
          __typename
          ... on BaseRefChangedEvent { id createdAt }
          ... on AutomaticBaseChangeSucceededEvent { id createdAt }
        }
      }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: 1) { totalCount } } } } }
    }
  }
}`;
export const READY_MUTATION = `mutation BrokerMarkReady($pullRequestId: ID!, $clientMutationId: String!) {
  markPullRequestReadyForReview(input: {pullRequestId: $pullRequestId, clientMutationId: $clientMutationId}) {
    clientMutationId
    pullRequest { ${READY_PULL_FIELDS} }
  }
}`;
function readyGraphql(body:Record<string,unknown>|undefined):boolean {
  if (!body || Object.keys(body).length !== 2 || !Object.hasOwn(body,'query') || !Object.hasOwn(body,'variables')) return false;
  const variables = body.variables as Record<string,unknown> | null;
  if (!variables || !Object.hasOwn(variables,'pullRequestId') || !nodeId(variables.pullRequestId)) return false;
  const count = Object.keys(variables).length;
  if (count !== 2) return false;
  if (body.query === READY_CHECK_QUERY) return Object.hasOwn(variables,'since') && utcSecond(variables.since);
  return body.query === READY_MUTATION && Object.hasOwn(variables,'clientMutationId')
    && typeof variables.clientMutationId === 'string' && UUID.test(variables.clientMutationId);
}
const STATUS: Record<number, TransportDetail> = {401:'http-401',403:'http-403',404:'http-404',409:'http-409',422:'http-422',429:'http-429'};
/** The fixed class of a refused HTTP status; the provider's answer text never leaves transport. */
export function statusClass(status:number):TransportDetail {
  const known = STATUS[status];
  if (known) return known;
  if (status >= 400 && status < 500) return 'http-4xx';
  if (status >= 500 && status < 600) return 'http-5xx';
  return 'other';
}
const broken = (detail:Detail):never => fail('transport-failed', undefined, detail);
/** `limit` requests per invocation; an operation raises it only through its handler's `requests`. */
export function transport(fetcher: typeof fetch = fetch, limit = 10): Http {
  let count = 0;
  return async (method, endpoint, token, body, absent, list) => {
    const readyRuns = READY_RUNS.test(endpoint), compare = TAG_COMPARE.test(endpoint) || MERGE_COMPARE.test(endpoint);
    const shaped = /^\/+graphql(?:[/?]|$)/i.test(endpoint) ? endpoint === '/graphql' && method === 'POST' && !absent && !list && readyGraphql(body)
      : readyRuns || compare || MERGE_CHECKS.test(endpoint) || MERGE_JOB.test(endpoint) ? method === 'GET' && !body && !absent && !list
      : list ? method === 'GET' && (PATH.test(endpoint) || QUERY.test(endpoint)) : PATH.test(endpoint);
    const pathToCheck = compare ? endpoint.slice(0,endpoint.lastIndexOf('/')) : endpoint;
    if (++count > limit || !shaped || !(METHODS as readonly string[]).includes(method) || pathToCheck.includes('..')) fail('transport-failed');
    const controller = new AbortController();
    let timedOut = false, failure: unknown;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 15000);
    try {
      const response = await fetcher(`https://api.github.com${endpoint}`, {method, redirect:'error', signal:controller.signal, headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${token}`,'X-GitHub-Api-Version':'2026-03-10','User-Agent':'hermes-github-broker','Content-Type':'application/json'}, ...(body ? {body:JSON.stringify(body)} : {})});
      if (absent && method === 'GET' && response.status === 404 && !response.redirected) { await response.body?.cancel(); return ABSENT; }
      if (!response.ok) {
        if (response.status === 422 && method === 'POST' && CREATE_PULL_PATH.test(endpoint) && !response.redirected) {
          broken(await prCreateValidation(response.body));
        }
        broken(statusClass(response.status));
      }
      if (response.redirected) broken('redirect');
      if (Number(response.headers.get('content-length')) > 1048576) broken('oversized');
      if (!response.body) return !list && EMPTY_OK.includes(response.status) ? {} : broken('bad-json');
      const chunks: Uint8Array[] = []; let bytes = 0;
      for await (const chunk of response.body) { bytes += chunk.byteLength; if (bytes > 1048576) { controller.abort(); broken('oversized'); } chunks.push(chunk); }
      if (bytes === 0 && !list && EMPTY_OK.includes(response.status)) return {};
      const answer: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (list) return Array.isArray(answer) ? {items:answer} : broken('bad-json');
      const item = object(answer);
      if (readyRuns) return {...item,hasNext:/;\s*rel="next"/i.test(response.headers.get('link') ?? '')};
      return item;
    } catch (error) {
      failure = error;
    } finally { clearTimeout(timer); }
    // Every failure stays transport-failed. object() is the only fixed failure here
    // without a detail: an answer that is JSON but not an object.
    if (failure instanceof BrokerError) return broken(failure.detail ?? 'bad-json');
    if (failure instanceof SyntaxError) return broken('bad-json');
    // redirect:'error' makes fetch reject a 3xx without following it: a TypeError caused by 'unexpected redirect'.
    if (failure instanceof TypeError && (failure.cause as Error | undefined)?.message === 'unexpected redirect') return broken('redirect');
    return broken(timedOut ? 'timeout' : 'network');
  };
}
