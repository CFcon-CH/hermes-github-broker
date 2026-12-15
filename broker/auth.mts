import { createPrivateKey, sign } from 'node:crypto';
import { fail } from './contract.mts';
import type { Identity } from './config.mts';
import type { Http } from './transport.mts';
export type Permissions = Record<string, 'read'|'write'>;
const ISSUES_WRITE:Permissions = Object.freeze({issues:'write'});
export function jwt(key: Buffer, clientId: string, now: number): string {
  try {
    const privateKey = createPrivateKey(key);
    /* c8 ignore next */ // Defensive: Node always reports an RSA key's modulus length.
    if (privateKey.asymmetricKeyType !== 'rsa' || (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) fail('key-access-denied');
    const encode = (x:unknown) => Buffer.from(JSON.stringify(x)).toString('base64url');
    const claims = `${encode({alg:'RS256',typ:'JWT'})}.${encode({iat:Math.floor(now/1000)-60,exp:Math.floor(now/1000)+300,iss:clientId})}`;
    return `${claims}.${sign('RSA-SHA256',Buffer.from(claims),privateKey).toString('base64url')}`;
  } catch { return fail('key-access-denied'); }
}
// The App or installation grants every wanted permission at the wanted level or above.
function grants(have:unknown, want:Permissions):boolean {
  const granted = have as Record<string,unknown>|null;
  return !!granted && Object.entries(want).every(([k,v]) => granted[k] === 'write' || v === 'read' && granted[k] === 'read');
}
type Answer = Record<string,unknown>;
// The App is the policy's, grants `permissions` and is the bot's App; returns the signed App JWT.
async function checkApp(http:Http, key:Buffer, identity:Identity, now:number, permissions:Permissions):Promise<string> {
  const signed = jwt(key, identity.clientId, now);
  const app = await http('GET','/app',signed);
  if (app.id !== identity.appId || app.client_id !== identity.clientId || !grants(app.permissions, permissions) || typeof app.slug !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(app.slug) || identity.botLogin !== `${app.slug}[bot]`) fail('auth-refused');
  return signed;
}
function checkInstallation(installation:Answer, identity:Identity, permissions:Permissions):void {
  if (installation.id !== identity.installationId || installation.app_id !== identity.appId || installation.suspended_at !== null || !grants(installation.permissions, permissions)) fail('auth-refused');
}
/**
 * A minted installation token: well formed, valid past the next 15 s, carrying exactly
 * `permissions` (and metadata:read) when it names its permissions, which `named` requires,
 * and selected repositories only.
 */
function checkToken(token:Answer, permissions:Permissions, now:number, named:boolean):string {
  if (typeof token.token !== 'string' || !/^[-A-Za-z0-9_.]+$/.test(token.token) || token.token.length > 4096 || typeof token.expires_at !== 'string' || !Number.isFinite(Date.parse(token.expires_at)) || Date.parse(token.expires_at) <= now + 15000) fail('auth-refused');
  if (named && token.permissions === undefined) fail('auth-refused');
  if (token.permissions !== undefined) {
    const perms = token.permissions as Answer;
    if (!perms || Object.entries(permissions).some(([k,v]) => perms[k] !== v) || Object.entries(perms).some(([k,v]) => !(permissions[k] === v || k === 'metadata' && v === 'read'))) fail('auth-refused');
  }
  if (token.repository_selection !== undefined && token.repository_selection !== 'selected') fail('auth-refused');
  return token.token;
}
/**
 * App and installation identity, then one repository-scoped installation token
 * with exactly `permissions` (plus GitHub's implicit metadata:read). The token
 * stays in memory. Returns it with the checked public repository object.
 */
export async function authenticateRepository(http:Http, key:Buffer, identity:Identity, repo:{slug:string;id:number}, now:number, permissions:Permissions): Promise<{token:string; target:Record<string,unknown>}> {
  const signed = await checkApp(http, key, identity, now, permissions);
  checkInstallation(await http('GET',`/repos/${repo.slug}/installation`,signed), identity, permissions);
  const token = await http('POST',`/app/installations/${identity.installationId}/access_tokens`,signed,{repository_ids:[repo.id],permissions});
  const secret = checkToken(token, permissions, now, false);
  /* c8 ignore next */ // Later optional chains only run once repositories[0] matched the repository ID.
  if (token.repositories !== undefined && (!Array.isArray(token.repositories) || token.repositories.length !== 1 || token.repositories[0]?.id !== repo.id || token.repositories[0]?.full_name !== repo.slug || token.repositories[0]?.private !== false)) fail('auth-refused');
  let bot:Answer;
  try {bot=await http('GET',`/users/${encodeURIComponent(identity.botLogin)}`,secret);}catch{return fail('auth-refused');}
  if (bot.id!==identity.botId || bot.login!==identity.botLogin || bot.type!=='Bot') fail('auth-refused');
  const target = await http('GET',`/repos/${repo.slug}`,secret);
  if (target.id !== repo.id || target.full_name !== repo.slug || target.private !== false || target.visibility !== undefined && target.visibility !== 'public') fail('target-refused');
  return {token:secret, target};
}
/**
 * The policy repositories of `identity` as ID to slug. A repeated identical pair counts once;
 * one ID under two slugs, or one slug under two IDs, is a contradictory policy (policy-invalid).
 */
function repositoryPairs(identity:Identity):Map<number,string> {
  const slugs = new Map<number,string>();
  for (const r of identity.repositories) {
    if ((slugs.get(r.id) ?? r.slug) !== r.slug) fail('policy-invalid');
    slugs.set(r.id, r.slug);
  }
  if (new Set(slugs.values()).size !== slugs.size) fail('policy-invalid');
  return slugs;
}
/**
 * `listed` names every policy repository exactly once, each by its ID and exactly its policy
 * slug, not private and, when GitHub reports a visibility, public; and no other repository.
 */
function listsExactly(listed:unknown, slugs:Map<number,string>):boolean {
  if (!Array.isArray(listed) || listed.length !== slugs.size) return false;
  const seen = new Set<unknown>();
  return listed.every((entry:unknown) => {
    const r = (entry ?? {}) as Answer, fresh = slugs.has(r.id as number) && !seen.has(r.id);
    seen.add(r.id);
    return fresh && r.full_name === slugs.get(r.id as number) && r.private === false && (r.visibility === undefined || r.visibility === 'public');
  });
}
/**
 * One installation token with exactly `permissions` for every policy repository of the
 * identity, never the whole installation. The token must name its permissions and list
 * exactly those repositories, each public under its policy slug. Three requests: the
 * App, the installation, the token, none for a contradictory policy. Returns the token, its expiry (ISO 8601) and the slugs.
 */
export async function authenticateRead(http:Http, key:Buffer, identity:Identity, now:number, permissions:Permissions): Promise<{token:string; expiresAt:string; repositories:string[]}> {
  const slugs = repositoryPairs(identity);
  const signed = await checkApp(http, key, identity, now, permissions);
  checkInstallation(await http('GET',`/app/installations/${identity.installationId}`,signed), identity, permissions);
  const token = await http('POST',`/app/installations/${identity.installationId}/access_tokens`,signed,{repository_ids:[...slugs.keys()],permissions});
  const secret = checkToken(token, permissions, now, true);
  if (token.repository_selection !== 'selected' || !listsExactly(token.repositories, slugs)) fail('auth-refused');
  return {token:secret, expiresAt:new Date(Date.parse(token.expires_at as string)).toISOString(), repositories:[...slugs.values()]};
}
export async function authenticate(http:Http, key:Buffer, identity:Identity, repo:{slug:string;id:number}, now:number, permissions:Permissions=ISSUES_WRITE): Promise<string> {
  return (await authenticateRepository(http,key,identity,repo,now,permissions)).token;
}
