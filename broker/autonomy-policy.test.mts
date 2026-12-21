import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { validatePolicy } from './config.mts';

const entry = (name:string, id:number) => ({slug:`example/${name}`,id,private:true});
const allowed = entry('hermes-widget',1), denied = entry('other-widget',2);
const actor = {appId:11, clientId:'synthetic', botId:33, botLogin:'synthetic[bot]', installationId:44,
  keyRef:'synthetic.pem', operations:['issue.create','token.read']};
const policy = (...repositories:unknown[]) => ({version:2,enabled:true,runtimes:{claude:{...actor,repositories}}});
const identity = (repository:string) => ({operation:'identity' as const,repository,operationId:randomUUID()});
const read = {operation:'token.read' as const, operationId:randomUUID()};

test('private visibility requires both explicit per-repository opt-in and the hermes- repository prefix', () => {
  const p = policy(allowed,denied);
  assert.equal(validatePolicy(p,'claude',identity(allowed.slug)).repositories[0].private,true);
  assert.throws(() => validatePolicy(p,'claude',identity(denied.slug)), {message:'policy-invalid'});
  assert.throws(() => validatePolicy(p,'claude',identity('example/hermes-unlisted')), {message:'policy-invalid'});
  assert.throws(() => validatePolicy(policy(entry('other-widget',2)),'claude',read), {message:'policy-invalid'});
  assert.deepEqual(validatePolicy(p,'claude',read).repositories,[allowed]);
});

test('the hermes- prefix applies to the repository name only, never to the owner or a look-alike name', () => {
  for (const slug of ['hermes-org/widget','example/xhermes-widget','example/hermes_widget','example/hermeswidget']) {
    const p = policy({slug,id:3,private:true},{slug:'example/public',id:4});
    assert.throws(() => validatePolicy(p,'claude',identity(slug)), {message:'policy-invalid'}, slug);
    assert.deepEqual(validatePolicy(p,'claude',read).repositories.map(r=>r.slug),['example/public'], slug);
  }
});
