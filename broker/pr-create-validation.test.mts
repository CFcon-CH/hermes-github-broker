import assert from 'node:assert/strict';
import test from 'node:test';
import { BrokerError } from './contract.mts';
import { transport } from './transport.mts';

const endpoint = '/repos/example/project/pulls';
const canary = 'sensitive provider text';
const validation = (errors:unknown) => Response.json({message:canary,errors},{status:422});
async function failsWith(response:Response, detail:string, method:'GET'|'POST'='POST', path=endpoint) {
  await assert.rejects(transport(async () => response)(method,path,'synthetic'), (error:unknown) => {
    assert.ok(error instanceof BrokerError);
    assert.equal(error.code,'transport-failed');
    assert.equal(error.detail,detail);
    assert.ok(!JSON.stringify(error).includes(canary));
    return true;
  });
}

test('PR creation classifies the known private ref-read error without provider text', async () => {
  await failsWith(validation([null,{code:canary},{code:'custom',message:'not all refs are readable'}]),'http-422-refs-unreadable');
  await failsWith(validation([{code:'custom',message:`not all refs are readable: ${canary}`}]),'http-422-custom');
});

test('PR creation admits only fixed GitHub validation codes', async () => {
  for (const [code, detail] of [
    ['missing','http-422-missing'], ['missing_field','http-422-missing-field'], ['invalid','http-422-invalid'],
    ['already_exists','http-422-already-exists'], ['unprocessable','http-422-unprocessable'],
  ]) await failsWith(validation([{code,message:canary}]),detail);
  for (const errors of [[{code:'__proto__'},{code:canary}], null, undefined]) await failsWith(validation(errors),'http-422');
});

test('invalid, missing, oversized, or interrupted validation bodies preserve the HTTP status', async () => {
  await failsWith(new Response(canary,{status:422}),'http-422');
  await failsWith(new Response(null,{status:422}),'http-422');
  await failsWith(Response.json(null,{status:422}),'http-422');
  await failsWith(validation([{code:'invalid',message:'x'.repeat(8192)}]),'http-422');
  const broken = new ReadableStream({start(controller) { controller.error(new Error(canary)); }});
  await failsWith(new Response(broken,{status:422}),'http-422');
});

test('other endpoints and redirected responses do not classify their validation body', async () => {
  const error = [{code:'invalid'}];
  await failsWith(validation(error),'http-422','GET');
  await failsWith(validation(error),'http-422','POST','/repos/example/project/issues');
  const redirected = validation(error);
  Object.defineProperty(redirected,'redirected',{value:true});
  await failsWith(redirected,'http-422');
});
