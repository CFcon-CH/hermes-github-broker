import path from 'node:path';
import { BrokerError, fail } from './contract.mts';
import type { Detail, ReadRequest, Runtime } from './contract.mts';
import { readPolicy } from './config.mts';
import { readProtected } from './key-access.mts';
import { authenticateRead } from './auth.mts';
import type { Permissions } from './auth.mts';
import { transport } from './transport.mts';
import type { Dependencies } from './operations.mts';
/** Read-only access for gh: code, issues, pull requests, Actions runs, checks and statuses (metadata is implicit). */
export const READ_PERMISSIONS:Permissions = Object.freeze({contents:'read',issues:'read',pull_requests:'read',actions:'read',checks:'read',statuses:'read'});
/** Transport failures that may pass: the network, a timeout, a rate limit or a GitHub server error. */
const TRANSIENT:readonly (Detail|undefined)[] = ['network','timeout','http-429','http-5xx'];
/**
 * `token.read`: one installation token with READ_PERMISSIONS for every repository of the
 * runtime's policy, only when the runtime lists `token.read`. It writes nothing, takes no
 * lock and keeps no receipt; the token (about an hour) is the broker's only output that holds a secret.
 * `policyRevision` is the SHA-256 of the policy bytes this mint was checked against. Any
 * transport failure but a transient one (a 401, 403 or 404, a redirect, a malformed answer)
 * is `provider-refused`, so the plugin drops a token it still holds; only a transient one stays `transport-failed`.
 */
export async function readToken(runtime:Runtime, request:ReadRequest, root:string, deps:Dependencies):Promise<Record<string,unknown>> {
  const {identity, revision} = await readPolicy(root, runtime, request);
  const key = await readProtected(path.join(root,'keys'), identity.keyRef, 16384, root);
  let minted:{token:string; expiresAt:string; repositories:string[]};
  try {
    minted = await authenticateRead(transport(deps.fetch,3), key, identity, (deps.now??Date.now)(), READ_PERMISSIONS);
  } catch (error) {
    if (error instanceof BrokerError && error.code === 'transport-failed' && !TRANSIENT.includes(error.detail)) fail('provider-refused');
    throw error;
  } finally {key.fill(0);}
  return {ok:true, operationId:request.operationId, operation:'token.read', runtime, ...minted, policyRevision:revision};
}
