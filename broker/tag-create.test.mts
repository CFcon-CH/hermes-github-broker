import assert from 'node:assert/strict';
import test from 'node:test';
import { tag, tagFlow } from './tag-create.fixture.mts';

for (const size of [40,64]) for (const privateRepo of [false,true]) {
  test(`creates one durable lightweight tag (${size} hex, private=${privateRepo})`,async t=>{
    const f = tagFlow(t,{size,privateRepo});
    const result = await f.create();
    assert.equal(result.status,'verified',JSON.stringify(result));
    assert.equal(result.tag,tag);
    assert.equal(result.sha,f.sha);
    assert.equal(f.store.read()?.status,'verified');
    assert.equal((await f.verify()).status,'verified');
    assert.deepEqual(f.scopes(),[{contents:'write'},{contents:'read'}]);
    assert.equal(f.posts().length,1);
    assert.equal((await f.create()).status,'verified');
    assert.equal(f.posts().length,1);
  });
}

for (const options of [{operation:false},{optIn:false},{policy:{pattern:'glob'}},{policy:{pattern:'semver',glob:'*'}},{policy:null}]) {
  test(`refuses tag without exact policy opt-in: ${JSON.stringify(options)}`,async t=>{
    const f = tagFlow(t,options);
    assert.equal((await f.create()).error,'policy-invalid');
    assert.deepEqual(f.calls,[]);
  });
}

for (const fields of [{tag:undefined},{sha:undefined},{branch:'main'},{tag:null},{tag:'v01.2.3'},{tag:'v1.02.3'},
  {tag:'v1.2.03'},{tag:'1.2.3'},{tag:'v1.2.3-01'},{tag:'v1.2.3-a..b'},{tag:'v1.2.3+meta'},
  {tag:'v1.2.3\n'},{tag:'v1.2.3\u2028'},{tag:'v1.2.3-'+'a'.repeat(194)}, {sha:'A'.repeat(40)}]) {
  test(`rejects invalid tag request ${JSON.stringify(fields)}`,async t=>{
    const f = tagFlow(t);
    assert.equal((await f.create(fields)).error,'invalid-request');
    assert.deepEqual(f.calls,[]);
  });
}

test('allows an exact default branch tip using the identical status',async t=>{
  const f = tagFlow(t);
  f.state.head = {ref:'refs/heads/main',object:{type:'commit',sha:f.sha}};
  f.state.comparison = {status:'identical',ahead_by:0,behind_by:0,base_commit:{sha:f.sha},merge_base_commit:{sha:f.sha}};
  assert.equal((await f.create()).status,'verified');
  assert.equal(f.posts().length,1);
});

for (const [key,value] of [['status','diverged'],['status','ahead'],['ahead_by',1],['behind_by',0],['base_commit',null],['merge_base_commit',{}]] as const) {
  test(`does not infer ancestry from incomplete or unrelated comparison: ${key}:${JSON.stringify(value)}`,async t=>{
    const f = tagFlow(t);
    f.state.comparison[key] = value;
    assert.equal((await f.create()).error,'target-refused');
    assert.deepEqual(f.posts(),[]);
  });
}

for (const [name, head] of [
  ['other ref',{ref:'refs/heads/other',object:{type:'commit',sha:'b'.repeat(40)}}],
  ['not a commit',{ref:'refs/heads/main',object:{type:'tree',sha:'b'.repeat(40)}}],
  ['mixed object formats',{ref:'refs/heads/main',object:{type:'commit',sha:'b'.repeat(64)}}],
] as const) test(`rejects a default branch answer naming ${name}`,async t=>{
  const f = tagFlow(t);
  f.state.head = head;
  assert.equal((await f.create()).error,'target-refused');
  assert.deepEqual(f.posts(),[]);
});

test('an identical existing lightweight tag settles without a POST',async t=>{
  const f = tagFlow(t);
  f.state.current = f.refAnswer;
  assert.equal((await f.create()).status,'verified');
  assert.equal(f.store.read()?.status,'verified');
  assert.deepEqual(f.posts(),[]);
});

test('a missing default branch name is refused before reading refs',async t=>{
  const f = tagFlow(t);
  f.state.defaultBranch = null;
  assert.equal((await f.create()).error,'target-refused');
  assert.equal(f.calls.some(call=>call.includes('/git/ref')),false);
});

for (const change of [{version:3},{kind:'pull'},{tag:'refs/tags/v1.0.0'},{sha:'a'},{fieldHashes:{head:'0'.repeat(64)}}]) {
  test(`verify refuses a malformed tag receipt: ${JSON.stringify(change)}`,async t=>{
    const f = tagFlow(t);
    assert.equal((await f.create()).ok,true);
    f.store.write({...f.store.read()!,...change} as NonNullable<ReturnType<typeof f.store.read>>);
    const before = f.calls.length;
    assert.equal((await f.verify()).error,'receipt-invalid');
    assert.equal(f.calls.length,before);
  });
}

for (const [type,sha] of [['commit','b'.repeat(40)],['tag','a'.repeat(40)]]) {
  test(`refuses existing ${type} target without moving or peeling it`,async t=>{
    const f = tagFlow(t);
    f.state.current = {...f.refAnswer,object:{type,sha}};
    assert.equal((await f.create()).error,'target-refused');
    assert.deepEqual(f.posts(),[]);
  });
}

test('a 422 race settles only after observing the exact tag',async t=>{
  const f = tagFlow(t);
  f.state.answer = 'race';
  assert.equal((await f.create()).status,'verified');
  assert.equal(f.posts().length,1);
});

for (const wrong of [null,{ref:'refs/tags/v1.0.0',object:{type:'commit',sha:'a'.repeat(40)}}]) {
  test(`a 422 race with no matching tag does not verify (${JSON.stringify(wrong)})`,async t=>{
    const f = tagFlow(t);
    f.state.answer = 'race';
    f.state.raceTarget = wrong;
    assert.equal((await f.create()).error,'verification-failed');
    assert.equal((await f.verify()).error,'verification-failed');
    assert.equal(f.posts().length,1);
  });
}

test('a successful POST response is not proof without the exact ref readback',async t=>{
  const f = tagFlow(t);
  f.state.answer = 'noop';
  assert.equal((await f.create()).error,'verification-failed');
  assert.equal(f.posts().length,1);
});

for (const [answer,cause] of [['lost','network'],['forbid','http-403']] as const) {
  test(`settles ${cause} only via read-only verify, without a second POST`,async t=>{
    const f = tagFlow(t);
    f.state.answer = answer;
    const result = await f.create();
    assert.equal(result.error,'outcome-unknown');
    assert.equal(result.cause,cause);
    assert.equal(result.tag,tag);
    assert.equal(f.store.read()?.status,'pending');
    assert.equal((await f.create()).error,'outcome-unknown');
    const observed = await f.verify();
    if (answer === 'lost') {
      assert.equal(observed.status,'verified');
      assert.equal(observed.tag,tag);
    } else assert.equal(observed.error,'verification-failed');
    assert.deepEqual(f.scopes(),[{contents:'write'},{contents:'read'}]);
    assert.equal(f.posts().length,1);
  });
}
