// Qwen runtime binding tests: policy acceptance, pairwise identity uniqueness
// across every configured runtime, and the entrypoint's commit identity.
// Synthetic keys and policies only; nothing here reaches the network or a real key.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { validatePolicy } from './config.mts';
import { coverageEnv, stubWindowsAcl } from './flow.fixture.mts';
import { run as runQwenCredential } from './github-qwen-credential.mts';

const identityRequest = {operationId:'550e8400-e29b-41d4-a716-446655440000', repository:'example/project', operation:'identity' as const};
const operations = ['issue.create','issue.comment','issue.update'] as const;
const claude = {appId:11,clientId:'Iv.syntheticA',botId:33,botLogin:'syntheticA[bot]',installationId:44,keyRef:'claude.pem',operations,repositories:[{slug:'example/project',id:55}]};
const codex = {appId:12,clientId:'Iv.syntheticB',botId:34,botLogin:'syntheticB[bot]',installationId:45,keyRef:'codex.pem',operations,repositories:[{slug:'example/project',id:55}]};
const qwen = {appId:13,clientId:'Iv.syntheticC',botId:35,botLogin:'syntheticC[bot]',installationId:46,keyRef:'qwen.pem',operations,repositories:[{slug:'example/project',id:55}]};
const policy = (runtimes:Record<string,unknown>) => ({version:2,enabled:true,runtimes});

test('a three-runtime policy with qwen is accepted',()=> {
  const p = policy({claude,codex,qwen});
  assert.equal(validatePolicy(p,'qwen',identityRequest).botLogin,'syntheticC[bot]');
  assert.equal(validatePolicy(p,'claude',identityRequest).appId,11);
  assert.equal(validatePolicy(p,'codex',identityRequest).appId,12);
});

test('a qwen-only policy is accepted',()=> {
  assert.equal(validatePolicy(policy({qwen}),'qwen',identityRequest).botLogin,'syntheticC[bot]');
});

test('a two-runtime policy stays valid unchanged, and selecting the unconfigured qwen refuses',()=> {
  const p = policy({claude,codex});
  assert.equal(validatePolicy(p,'claude',identityRequest).appId,11);
  assert.equal(validatePolicy(p,'codex',identityRequest).appId,12);
  assert.throws(()=>validatePolicy(p,'qwen',identityRequest),{message:'policy-invalid'});
});

test('unknown runtime keys are still refused',()=> {
  for (const key of ['gemini','qwen2','Qwen','']) assert.throws(()=>validatePolicy(policy({claude,codex,[key]:qwen}),'claude',identityRequest),{message:'policy-invalid'},JSON.stringify(key));
});

test('duplicate identity fields between any two configured runtimes are refused',()=> {
  for (const field of ['appId','clientId','botId','installationId','keyRef'] as const) {
    // qwen duplicates claude (the first pair) ...
    assert.throws(()=>validatePolicy(policy({claude,codex,qwen:{...qwen,[field]:claude[field]}}),'qwen',identityRequest),{message:'policy-invalid'},field);
    // ... and codex (a pair beyond the first two runtimes).
    assert.throws(()=>validatePolicy(policy({claude,codex,qwen:{...qwen,[field]:codex[field]}}),'qwen',identityRequest),{message:'policy-invalid'},field);
  }
});

test('the qwen entrypoint answers identity with the configured bot, in process',async t=> {
  stubWindowsAcl();
  const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'github-broker-qwen-')));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const root=path.join(base,'.hermes','github-broker');
  fs.mkdirSync(path.join(root,'keys'),{recursive:true,mode:0o700});
  for (const dir of [path.join(base,'.hermes'),root]) fs.chmodSync(dir,0o700);
  fs.writeFileSync(path.join(root,'policy.json'),JSON.stringify(policy({claude,codex,qwen})),{mode:0o600});
  const {run}=await import('./github-qwen.mts');
  const result=await run(JSON.stringify({...identityRequest,operationId:randomUUID()}),{root});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.runtime,'qwen');
  assert.equal(result.operation,'identity');
  assert.equal(result.bot,'syntheticC[bot]');
  assert.equal(result.name,'syntheticC[bot]');
  assert.equal(result.email,'35+syntheticC[bot]@users.noreply.github.com');
});

test('the qwen subprocess entrypoint performs identity with only a synthetic policy',t=> {
  const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'github-broker-qwen-cli-')));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const root=path.join(base,'.hermes','github-broker');
  fs.mkdirSync(path.join(root,'keys'),{recursive:true,mode:0o700});
  for (const dir of [path.join(base,'.hermes'),root]) fs.chmodSync(dir,0o700);
  fs.writeFileSync(path.join(root,'policy.json'),JSON.stringify(policy({qwen})),{mode:0o600});
  // The preload points the canonical root at the temporary base and, on Windows,
  // replaces only the PowerShell ACL probe with a passing answer (control-flow
  // evidence, never ACL evidence); identity needs no key and no network.
  const preload=path.join(base,'fixture.mjs');
  fs.writeFileSync(preload,`import os from 'node:os';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
os.userInfo=()=>({homedir:import.meta.dirname});
const original=childProcess.spawnSync;
childProcess.spawnSync=((command,...rest)=>/powershell\\.exe$/i.test(String(command))
  ? {status:0,signal:null,stdout:'ok',stderr:'',pid:0,output:[]}
  : Reflect.apply(original,childProcess,[command,...rest]));
syncBuiltinESMExports();
`);
  const result=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning','--import',pathToFileURL(preload).href,path.join(import.meta.dirname,'github-qwen.mts')],
    {input:JSON.stringify({operationId:randomUUID(),repository:'example/project',operation:'identity'}),encoding:'utf8',env:{PATH:process.env.PATH,...coverageEnv()},timeout:30000,windowsHide:true});
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stdout+result.stderr);
  const receipt=JSON.parse(result.stdout);
  assert.equal(receipt.ok,true);
  assert.equal(receipt.runtime,'qwen');
  assert.equal(receipt.bot,'syntheticC[bot]');
});


test('the qwen credential export refuses get without a pending Qwen push',async t=> {
  stubWindowsAcl();
  const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'github-broker-qwen-credential-')));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const root=path.join(base,'.hermes','github-broker');
  for (const dir of ['keys','receipts']) fs.mkdirSync(path.join(root,dir),{recursive:true,mode:0o700});
  for (const dir of [path.join(base,'.hermes'),root]) fs.chmodSync(dir,0o700);
  fs.writeFileSync(path.join(root,'policy.json'),JSON.stringify(policy({qwen:{...qwen,operations:['branch.push']}})),{mode:0o600});

  const input='protocol=https\nhost=github.com\npath=example/project.git\n';
  await assert.rejects(runQwenCredential([randomUUID(),'get'],input,{
    root,env:{},fetch:async()=>assert.fail('a push without a receipt reached the provider'),
  }),{message:'auth-refused'});
  for (const dir of ['keys','receipts']) assert.deepEqual(fs.readdirSync(path.join(root,dir)),[]);
});

test('the qwen credential CLI ignores store and erase and silently refuses an unrelated host',()=> {
  const entry=path.join(import.meta.dirname,'github-qwen-credential.mts'), id=randomUUID();
  const input='protocol=https\nhost=example.invalid\npath=example/project.git\n';
  const env={PATH:process.env.PATH,NODE_V8_COVERAGE:process.env.NODE_V8_COVERAGE};
  for (const [verb,status] of [['store',0],['erase',0],['get',1]] as const) {
    const result=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',entry,id,verb],
      {input,encoding:'utf8',env,timeout:10000,windowsHide:true});
    assert.ifError(result.error);
    assert.equal(result.status,status,verb);
    assert.equal(result.stdout,'',verb);
    assert.equal(result.stderr,'',verb);
  }
});
