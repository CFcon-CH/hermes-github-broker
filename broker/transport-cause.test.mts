import assert from 'node:assert/strict';
import test from 'node:test';
import { BrokerError, causeOf } from './contract.mts';
import { statusClass, transport } from './transport.mts';

// Provider text that must never reach a failure: answer bodies and exception messages.
const CANARY = 'private-canary https://example.invalid/path ghs_synthetic';

/** The detail of a transport failure; the code stays transport-failed and nothing else is exposed. */
async function detail(fetcher:typeof fetch, list=false):Promise<unknown> {
  try {
    await transport(fetcher)('GET','/app','synthetic',undefined,undefined,list);
  } catch (error) {
    assert.ok(error instanceof BrokerError);
    assert.equal(error.code,'transport-failed');
    assert.equal(error.message,'transport-failed');
    assert.equal(error.reason,undefined);
    return error.detail;
  }
  return assert.fail('transport must fail');
}

test('statusClass names six statuses and three fixed classes', () => {
  for (const status of [401,403,404,409,422,429]) assert.equal(statusClass(status),`http-${status}`);
  for (const status of [400,405,418,499]) assert.equal(statusClass(status),'http-4xx',String(status));
  for (const status of [500,502,503,599]) assert.equal(statusClass(status),'http-5xx',String(status));
  for (const status of [0,200,304,399,600]) assert.equal(statusClass(status),'other',String(status));
});

test('a refused HTTP answer fails as transport-failed with its status class only', async () => {
  for (const [status, expected] of [[401,'http-401'],[403,'http-403'],[404,'http-404'],[409,'http-409'],[422,'http-422'],[429,'http-429'],[405,'http-4xx'],[503,'http-5xx'],[301,'other']] as const) {
    assert.equal(await detail(async () => new Response(CANARY,{status})),expected,String(status));
  }
});

test('redirect, oversized and malformed answers each have a fixed detail', async () => {
  const redirected = async () => { const response = Response.json({id:1}); Object.defineProperty(response,'redirected',{value:true}); return response; };
  assert.equal(await detail(redirected),'redirect');
  // Native fetch with redirect:'error' rejects a 3xx itself; a bare TypeError stays network.
  assert.equal(await detail(async () => { throw new TypeError('fetch failed',{cause:new Error('unexpected redirect')}); }),'redirect');
  assert.equal(await detail(async () => { throw new TypeError('fetch failed',{cause:new Error(CANARY)}); }),'network');
  assert.equal(await detail(async () => { throw new TypeError('fetch failed'); }),'network');
  assert.equal(await detail(async () => new Response('{}',{headers:{'content-length':'1048577'}})),'oversized');
  assert.equal(await detail(async () => new Response('x'.repeat(1048577))),'oversized');
  assert.equal(await detail(async () => new Response(`{${CANARY}`)),'bad-json');
  assert.equal(await detail(async () => new Response('[1]')),'bad-json');
  assert.equal(await detail(async () => Response.json({}),true),'bad-json');
  assert.equal(await detail(async () => new Response(null,{status:200})),'bad-json');
  assert.equal(await detail(async () => new Response(null,{status:204}),true),'bad-json');
  assert.deepEqual(await transport(async () => new Response(null,{status:204}))('GET','/app','synthetic'),{});
});

test('a failed request is network and one that outlives 15 seconds is timeout', async t => {
  assert.equal(await detail(async () => { throw new Error(CANARY); }),'network');
  t.mock.timers.enable({apis:['setTimeout']});
  const pending = detail(async (_url, init) => new Promise<Response>((_resolve, reject) => {
    init!.signal!.addEventListener('abort',() => reject(new DOMException(CANARY,'AbortError')));
  }));
  t.mock.timers.tick(15000);
  assert.equal(await pending,'timeout');
});

test('a budget or shape refusal before fetch keeps transport-failed without a detail', async () => {
  const http = transport(async () => Response.json({}),1);
  await http('GET','/app','synthetic');
  await assert.rejects(http('GET','/app','synthetic'),(error:unknown) => error instanceof BrokerError && error.detail === undefined);
});

test('causeOf prefers detail, then refusal reason, then code, and names anything else other', () => {
  assert.equal(causeOf(new BrokerError('outcome-unknown',undefined,'graphql-forbidden')),'graphql-forbidden');
  assert.equal(causeOf(new BrokerError('transport-failed','head-moved','http-403')),'http-403');
  assert.equal(causeOf(new BrokerError('target-refused','head-moved')),'head-moved');
  assert.equal(causeOf(new BrokerError('git-unavailable')),'git-unavailable');
  assert.equal(causeOf(new Error(CANARY)),'other');
  assert.equal(causeOf(CANARY),'other');
});
