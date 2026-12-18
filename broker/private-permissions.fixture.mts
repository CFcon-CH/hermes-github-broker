// Independent provider rules: never derive these from the broker's permission table.
import assert from 'node:assert/strict';
import type { Permissions } from './auth.mts';

type Scope = readonly [string, 'read'|'write'];
const route = (method:string, path:RegExp, ...anyOf:Scope[]) => ({method,path,anyOf});
const routes = [
  route('GET', /^\/$/, ['metadata','read']),
  route('GET', /^\/rules\/branches\//, ['metadata','read']),
  route('GET', /^\/(?:git\/ref|branches)\//, ['contents','read']),
  route('GET', /^\/compare\//, ['contents','read']),
  route('POST', /^\/git\/refs$/, ['contents','write']),
  route('GET', /^\/pulls(?:\/\d+)?$/, ['pull_requests','read']),
  route('POST', /^\/pulls$/, ['pull_requests','write']),
  route('PATCH', /^\/pulls\/\d+$/, ['pull_requests','write']),
  route('PUT', /^\/pulls\/\d+\/merge$/, ['contents','write']),
  route('GET', /^\/issues\/\d+$/, ['issues','read']),
  route('POST', /^\/issues$/, ['issues','write']),
  route('PATCH', /^\/issues\/\d+$/, ['issues','write'], ['pull_requests','write']),
  route('GET', /^\/issues\/comments\/\d+$/, ['issues','read'], ['pull_requests','read']),
  route('POST', /^\/issues\/\d+\/comments$/, ['issues','write'], ['pull_requests','write']),
  route('GET', /^\/actions\/(?:workflows\/\d+\/)?runs(?:\/\d+)?$/, ['actions','read']),
  route('POST', /^\/actions\/runs\/\d+\/(?:cancel|rerun|rerun-failed-jobs)$/, ['actions','write']),
];
const permits = (permissions:Permissions|undefined, [scope,level]:Scope):boolean =>
  permissions?.[scope] === 'write' || permissions?.[scope] === level;

/** Gate private data routes against the actual permission response for the bearer token. */
export function enforcePrivatePermissions(fetcher:typeof fetch, repository:string, isPrivate:()=>boolean):typeof fetch {
  const expected = `/repos/${repository}`, tokens = new Map<string,Permissions>();
  return async (input, init) => {
    const {pathname} = new URL(String(input)), method = init?.method ?? 'GET';
    const auth = new Headers(init?.headers).get('Authorization');
    if (method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(pathname)) {
      const result = await fetcher(input,init);
      if (result.ok) {
        const {token,permissions} = await result.clone().json() as {token?:string;permissions?:Permissions};
        if (typeof token === 'string') tokens.set(`Bearer ${token}`,{metadata:'read',...permissions});
      }
      return result;
    }
    if (!isPrivate()) return fetcher(input,init);
    const permissions = tokens.get(auth ?? '');
    let allowed: boolean;
    if (pathname === '/graphql') {
      const {query} = JSON.parse(String(init?.body));
      const required:Scope[] = query.startsWith('query ')
        ? [['pull_requests','read'],['contents','read'],['checks','read'],['statuses','read']]
        : [['pull_requests','write']];
      allowed = required.every(scope=>permits(permissions,scope));
    } else if (pathname === expected || pathname.startsWith(`${expected}/`) && pathname !== `${expected}/installation`) {
      const relative = pathname.slice(expected.length) || '/';
      const rule = routes.find(r=>r.method === method && r.path.test(relative));
      assert(rule,`Missing fixture permission rule: ${method} ${relative}`);
      allowed = rule.anyOf.some(scope=>permits(permissions,scope));
      // GitHub also resolves the private head and base on PR creation.
      if (method === 'POST' && relative === '/pulls') allowed &&= permits(permissions,['contents','read']);
    } else return fetcher(input,init);
    return allowed ? fetcher(input,init) : Response.json({message:'Resource not accessible by integration'},{status:403});
  };
}
