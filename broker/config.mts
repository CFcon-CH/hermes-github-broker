import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { exact, fail, GITHUB_OPERATIONS, ISSUE_OPERATIONS, object, positive, READ_OPERATIONS, slug } from './contract.mts';
import type { PolicyOperation, ReadRequest, Request, Runtime } from './contract.mts';
import { readProtected } from './key-access.mts';
/** A repository's opt-in to pr.merge: the one merge method the broker sends. */
const MERGE_METHODS = ['rebase','squash','merge'] as const;
export type MergePolicy = {method:typeof MERGE_METHODS[number]; kanban?:true};
export type RepositoryPolicy = {slug:string; id:number; private?:true; moduleLabels?:string[]; merge?:MergePolicy; ready?:{workflowId:number}; tag?:{pattern:'semver'}};
export type Identity = { appId:number; clientId:string; botId:number; botLogin:string; installationId:number; keyRef:string; operations:PolicyOperation[]; repositories:RepositoryPolicy[];
  allowedAuthorBotIds?:number[]; authorEmails?:string[]; reviewBots?:ReviewBot[] };
export type ReviewBot = {runtime:Runtime; botId:number; botLogin:string};
export function canonicalRoot(): string {
  try { return path.join(os.userInfo().homedir, '.hermes', 'github-broker'); }
  catch { return fail('policy-disabled'); }
}
function validMerge(value: unknown): boolean {
  const m = object(value); exact(m, ['method','kanban']);
  return typeof m.method === 'string' && (MERGE_METHODS as readonly string[]).includes(m.method)
    && (!Object.hasOwn(m,'kanban') || m.kanban === true);
}
function validReady(value: unknown): boolean {
  const ready = object(value); exact(ready, ['workflowId']);
  return positive(ready.workflowId);
}
function validTag(value: unknown): boolean {
  const tag = object(value); exact(tag, ['pattern']);
  return tag.pattern === 'semver';
}
function validModuleLabels(value: unknown): boolean {
  return Array.isArray(value) && value.length >= 1 && value.length <= 100 && value.every(l => typeof l === 'string' && l.length > 0);
}
/** The GitHub noreply commit address of a bot account, in its original case. */
export const noreply = (botId:number, botLogin:string) => `${botId}+${botLogin}@users.noreply.github.com`;
/**
 * Version 1 admits the issue operations only. Version 2 adds the push, pull
 * request and run operations, `identity`, and an optional allowedAuthorBotIds per
 * runtime: the configured bots whose commits that runtime may push (default: its own),
 * separate optional per-repository `merge`, `ready` and `tag` opt-ins, and the opt-in
 * `token.read`, which names no repository and covers all of the runtime's.
 */
export function validatePolicy(value: unknown, runtime: Runtime, request: Request | ReadRequest): Identity {
  try {
    const p = object(value); exact(p, ['version','enabled','runtimes']);
    if (p.enabled !== true) fail('policy-disabled');
    if (p.version !== 1 && p.version !== 2) fail('policy-invalid');
    const v2 = p.version === 2, admitted: readonly string[] = v2 ? [...ISSUE_OPERATIONS, ...GITHUB_OPERATIONS, ...READ_OPERATIONS] : ISSUE_OPERATIONS;
    const runtimes = object(p.runtimes); exact(runtimes, ['claude','codex','qwen']);
    for (const v of Object.values(runtimes)) {
      const i = object(v); exact(i,['appId','clientId','botId','botLogin','installationId','keyRef','operations','repositories',...(v2?['allowedAuthorBotIds']:[])]);
      if (![i.appId,i.botId,i.installationId].every(positive) || typeof i.clientId !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(i.clientId) || typeof i.botLogin !== 'string' || !/^[A-Za-z0-9_-]{1,100}\[bot\]$/.test(i.botLogin) || typeof i.keyRef !== 'string' || !/^[A-Za-z0-9_-]{1,80}\.pem$/.test(i.keyRef)) fail('policy-invalid');
      if (!Array.isArray(i.operations) || !i.operations.length || i.operations.some(o => !admitted.includes(o))) fail('policy-invalid');
      if (!Array.isArray(i.repositories) || !i.repositories.length || i.repositories.length > 100) fail('policy-invalid');
      for (const r of i.repositories) { const repo = object(r); exact(repo,['slug','id','private','moduleLabels',...(v2?['merge','ready','tag']:[])]);
        if ('private' in repo && repo.private !== true) fail('policy-invalid');
        if (!slug(repo.slug) || !positive(repo.id) || repo.moduleLabels !== undefined && !validModuleLabels(repo.moduleLabels) || repo.merge !== undefined && !validMerge(repo.merge)
          || repo.ready !== undefined && !validReady(repo.ready) || repo.tag !== undefined && !validTag(repo.tag)) fail('policy-invalid'); }
    }
    const values = Object.values(runtimes) as Identity[];
    // Distinct identities are required between every pair of configured runtimes.
    for (let a=0;a<values.length;a++) for (let b=a+1;b<values.length;b++)
      if (['appId','clientId','botId','installationId','keyRef'].some(k => values[a][k as keyof Identity] === values[b][k as keyof Identity])) fail('policy-invalid');
    for (const i of values) {
      const ids = i.allowedAuthorBotIds;
      if (ids !== undefined && (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || ids.some(id => !values.some(o => o.botId === id)))) fail('policy-invalid');
    }
    // An own key only: a runtime name such as `constructor` must not select an inherited value.
    const selected = Object.hasOwn(runtimes, runtime) ? runtimes[runtime] as Identity : fail('policy-invalid');
    const authors = (selected.allowedAuthorBotIds ?? [selected.botId]).map(id => values.find(o => o.botId === id)!);
    // Keep unrelated public entries usable when an older policy still lists a non-Hermes private repo.
    // Never pass an empty repository ID set to the installation-token endpoint.
    const repositories = selected.repositories.filter(r => r.private !== true || /^[^/]+\/hermes-/i.test(r.slug));
    const result = {...selected, repositories, authorEmails: authors.map(o => noreply(o.botId, o.botLogin).toLowerCase())};
    if (request.operation === 'token.read') return repositories.length && selected.operations.includes('token.read') ? result : fail('policy-invalid');
    const entry = repositories.find(r => r.slug === request.repository);
    if (!entry) fail('policy-invalid');
    if (request.operation === 'identity' ? !v2 : request.operation !== 'verify' && !selected.operations.includes(request.operation)) fail('policy-invalid');
    // Only the Claude App merges, and only through the broker's own merge guard.
    if (request.operation === 'pr.merge') {
      if (runtime !== 'claude' || !entry.merge) fail('policy-invalid');
      result.reviewBots = (Object.entries(runtimes) as [Runtime,Identity][]).map(([runtime,{botId,botLogin}])=>({runtime,botId,botLogin}));
    }
    if (request.operation === 'tag.create' && !entry.tag) fail('policy-invalid');
    if (request.operation === 'pr.ready' && (!entry.ready || selected.repositories.filter(r => r.slug === entry.slug).length !== 1)) fail('policy-invalid');
    return result;
  } catch (e) { if (e instanceof Error && e.message === 'policy-disabled') throw e; fail('policy-invalid'); }
}
/** The runtime's identity and the policy's revision: the SHA-256 (hex) of exactly the policy bytes read and checked. */
export async function readPolicy(root: string, runtime: Runtime, request: Request | ReadRequest): Promise<{identity:Identity; revision:string}> {
  try {
    const bytes = await readProtected(root, 'policy.json', 65536);
    return {identity: validatePolicy(JSON.parse(bytes.toString('utf8')), runtime, request), revision: createHash('sha256').update(bytes).digest('hex')};
  } catch (e) { if (e instanceof Error && ['policy-invalid','policy-disabled'].includes(e.message)) throw e; return fail('policy-disabled'); }
}
export async function loadPolicy(root: string, runtime: Runtime, request: Request | ReadRequest): Promise<Identity> {
  return (await readPolicy(root, runtime, request)).identity;
}
