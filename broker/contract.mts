export type Runtime = 'claude' | 'codex' | 'qwen';
export const ISSUE_OPERATIONS = ['issue.create','issue.comment','issue.update'] as const;
export const GITHUB_OPERATIONS = ['branch.push','pr.create','pr.update','pr.comment','run.rerun','run.cancel','pr.merge','branch.delete','pr.ready','tag.create'] as const;
export type IssueOperation = typeof ISSUE_OPERATIONS[number];
export type Operation = IssueOperation | typeof GITHUB_OPERATIONS[number];
/** Opt-in operations that write nothing: `token.read` mints a read-only token for every policy repository. */
export const READ_OPERATIONS = ['token.read'] as const;
export type PolicyOperation = Operation | typeof READ_OPERATIONS[number];
/** A `token.read` request: no repository, it covers every repository of the runtime's policy. */
export type ReadRequest = { operationId: string; operation: typeof READ_OPERATIONS[number] };
export type Request = { operationId: string; repository: string; operation: Operation | 'verify' | 'identity'; issueNumber?: number; title?: string; body?: string; labels?: string[]; state?: 'open' | 'closed'; stateReason?: 'completed' | 'not_planned' | 'reopened';
  branch?: string; tag?: string; sha?: string; head?: string; base?: string; draft?: boolean; prNumber?: number; runId?: number; failedOnly?: boolean };
// The fixed codes a receipt can carry. The plugin checks receipts against broker/receipt-codes.json,
// which contract.test.mts holds equal to these lists (errors, reasons, details, causes beyond those, results).
export const ERROR_CODES = ['invalid-request','label-required','policy-disabled','policy-invalid','key-access-denied','auth-refused','target-refused','transport-failed','verification-failed','operation-conflict','operation-busy','receipt-invalid','receipt-full','outcome-unknown','git-unavailable','provider-refused'] as const;
export type ErrorCode = typeof ERROR_CODES[number];
/** Fixed target refusal reasons, without provider text. */
export const REFUSAL_REASONS = ['default-branch','pull-list-incomplete','open-pull-request','pull-not-found','pull-not-closed','foreign-head','pull-head-mismatch',
  'foreign-author','open-base-pull-request','branch-rules','pull-ref-mismatch','protected-branch','head-moved','unexpected-answer',
  'pull-not-open-draft','workflow-incomplete','workflow-unbound','workflow-not-green','checks-not-green','base-unavailable'] as const;
export type RefusalReason = typeof REFUSAL_REASONS[number];
/** Fixed classes of a failed provider answer, without provider text. */
export const TRANSPORT_DETAILS = ['http-401','http-403','http-404','http-409','http-422','http-429','http-4xx','http-5xx',
  'network','timeout','redirect','oversized','bad-json','other'] as const;
export type TransportDetail = typeof TRANSPORT_DETAILS[number];
export const PR_CREATE_DETAILS = ['http-422-missing','http-422-missing-field','http-422-invalid','http-422-already-exists',
  'http-422-unprocessable','http-422-custom','http-422-refs-unreadable'] as const;
export type PrCreateDetail = typeof PR_CREATE_DETAILS[number];
/** Fixed detail of a failure: a transport class or the outcome of the Ready mutation answer. */
export const DETAILS = [...TRANSPORT_DETAILS,...PR_CREATE_DETAILS,'graphql-forbidden','graphql-not-found','graphql-unprocessable','graphql-other','ready-unconfirmed'] as const;
export type Detail = typeof DETAILS[number];
/** The closed set a failed mutation step reports as `cause`; never provider text. */
export const CAUSES = [...ERROR_CODES,...REFUSAL_REASONS,...DETAILS,'receipt-write'] as const;
export type Cause = typeof CAUSES[number];
/** What a verified branch deletion reports as `result`. */
export const DELETE_RESULTS = ['deleted','absent'] as const;
export class BrokerError extends Error {
  code: ErrorCode; reason?: RefusalReason; detail?: Detail;
  constructor(code: ErrorCode, reason?: RefusalReason, detail?: Detail) { super(code); this.code = code; if (reason) this.reason = reason; if (detail) this.detail = detail; }
}
export function fail(code: ErrorCode, reason?: RefusalReason, detail?: Detail): never { throw new BrokerError(code, reason, detail); }
/** The most specific fixed name of a failure: detail, then refusal reason, then code; any other exception is `other`. */
export function causeOf(error: unknown): Cause {
  return error instanceof BrokerError ? error.detail ?? error.reason ?? error.code : 'other';
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid-request');
  return value as Record<string, unknown>;
}
export function exact(value: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(value).some(k => !allowed.includes(k))) fail('invalid-request');
}
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const OBJECT_ID = /(?:[0-9a-f]{40}|[0-9a-f]{64})/;
export const SHA = new RegExp(`^${OBJECT_ID.source}$`);
/** Match a full object ID of the same format as a previously validated ID. */
export function sameObjectFormat(value:unknown, expected:string):value is string {
  return matches(value,SHA) && value.length === expected.length;
}
/** Git's storage format for a validated object ID. */
export const objectFormat = (sha:string):'sha1'|'sha256' => sha.length === 64 ? 'sha256' : 'sha1';
/** A string that is one of `allowed`; never a coerced array or object. */
export function oneOf(value: unknown, allowed: readonly string[]): value is string { return typeof value === 'string' && allowed.includes(value); }
/** A string matching `pattern`; never a coerced array or object. */
export function matches(value: unknown, pattern: RegExp): value is string { return typeof value === 'string' && pattern.test(value); }
export const nodeId = (v:unknown):v is string => typeof v === 'string' && /^[A-Za-z0-9_+/-]{1,254}={0,2}$/.test(v);
export function positive(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0; }
export function slug(value: unknown): value is string { return typeof value === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/.test(value); }
/** A plain branch name of this repository: no ref prefix, owner, glob, `..` or trailing dot. */
export function refName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 200 && value !== 'HEAD' && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) && !/\.\.|\/\/|\/\.|\.lock(?:\/|$)/.test(value) && !/[/.]$/.test(value);
}
function validLabels(value: unknown): boolean {
  return Array.isArray(value) && value.length >= 1 && value.length <= 20 && new Set(value).size === value.length
    && value.every(l => typeof l === 'string' && l.length > 0 && l.length <= 50 && l === l.trim() && !l.includes(','));
}
const CORE_NUMBER = '(?:0|[1-9][0-9]*)';
const PRERELEASE_ID = `(?:${CORE_NUMBER}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)`;
const RELEASE_TAG = new RegExp(`^v${CORE_NUMBER}\\.${CORE_NUMBER}\\.${CORE_NUMBER}(?:-${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*)?(?![\\s\\S])`);
export function releaseTag(value:unknown):value is string {
  return typeof value === 'string' && value.length <= 200 && RELEASE_TAG.test(value);
}
const FIELDS: Record<string, string[]> = {
  'issue.create':['title','body','labels'], 'issue.comment':['issueNumber','body'], 'issue.update':['issueNumber','title','body','state','stateReason'], verify:[], identity:[],
  'branch.push':['branch','sha'], 'pr.create':['head','base','title','body','draft','labels'], 'pr.update':['prNumber','title','body','state','base'], 'pr.comment':['prNumber','body'],
  'run.rerun':['runId','failedOnly'], 'run.cancel':['runId'], 'pr.merge':['prNumber','sha'], 'branch.delete':['branch','sha','prNumber'], 'pr.ready':['prNumber','sha'], 'tag.create':['tag','sha'],
};
const REQUIRED: Record<string, string[]> = {
  'issue.create':['title'], 'issue.comment':['issueNumber','body'], 'issue.update':['issueNumber'], 'branch.push':['branch','sha'], 'pr.create':['head','base','title'],
  'pr.update':['prNumber'], 'pr.comment':['prNumber','body'], 'run.rerun':['runId'], 'run.cancel':['runId'], 'pr.merge':['prNumber','sha'], 'branch.delete':['branch','sha','prNumber'], 'pr.ready':['prNumber','sha'], 'tag.create':['tag','sha'],
};
function parseObject(text: string): Record<string, unknown> {
  if (Buffer.byteLength(text) > 65536) fail('invalid-request');
  try { return object(JSON.parse(text)); } catch { return fail('invalid-request'); }
}
/** Any broker input: a `token.read` request, or a request that parseRequest accepts. */
export function parseInput(text: string): Request | ReadRequest {
  const x = parseObject(text);
  if (x.operation !== 'token.read') return checkRequest(x);
  exact(x, ['operationId', 'operation']);
  if (!matches(x.operationId, UUID)) fail('invalid-request');
  return { operationId: x.operationId.toLowerCase(), operation: 'token.read' };
}
/** A repository request; `token.read` is refused here (see parseInput). */
export function parseRequest(text: string): Request {
  return checkRequest(parseObject(text));
}
function checkRequest(x: Record<string, unknown>): Request {
  if (typeof x.operationId !== 'string' || !UUID.test(x.operationId) || !slug(x.repository)) fail('invalid-request');
  if (typeof x.operation !== 'string' || !Object.hasOwn(FIELDS, x.operation)) fail('invalid-request');
  exact(x, ['operationId', 'repository', 'operation', ...FIELDS[x.operation]]);
  if ((REQUIRED[x.operation] ?? []).some(k => x[k] === undefined)) fail('invalid-request');
  if (['issueNumber','prNumber','runId'].some(k => x[k] !== undefined && !positive(x[k]))) fail('invalid-request');
  if (['branch','head','base'].some(k => x[k] !== undefined && !refName(x[k])) || x.sha !== undefined && !matches(x.sha, SHA)) fail('invalid-request');
  if (x.operation === 'tag.create' && !releaseTag(x.tag)) fail('invalid-request');
  if (['draft','failedOnly'].some(k => x[k] !== undefined && typeof x[k] !== 'boolean')) fail('invalid-request');
  if (x.title !== undefined && (typeof x.title !== 'string' || !x.title.trim() || [...x.title].length > 256)) fail('invalid-request');
  if (x.body !== undefined && (typeof x.body !== 'string' || Buffer.byteLength(x.body) > 32768)) fail('invalid-request');
  if (x.labels !== undefined && !validLabels(x.labels)) fail('invalid-request');
  if (x.state !== undefined && !oneOf(x.state, ['open','closed']) || x.stateReason !== undefined && !oneOf(x.stateReason, ['completed','not_planned','reopened'])) fail('invalid-request');
  if (x.operation === 'issue.update' && !['title','body','state','stateReason'].some(k => x[k] !== undefined)) fail('invalid-request');
  if (x.operation === 'pr.update' && !['title','body','state','base'].some(k => x[k] !== undefined)) fail('invalid-request');
  x.operationId = x.operationId.toLowerCase();
  return x as Request;
}
/** The given receipt fields that are set, in the given order: the public IDs of an operation. */
export function pickIds<T extends object>(receipt: T, keys: (keyof T & string)[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter(k => receipt[k]).map(k => [k, receipt[k]]));
}
/** The actor is exactly the runtime's bot account. */
export function isBotActor(identity: { botId: number; botLogin: string }, actor: unknown): boolean {
  const user = actor as Record<string, unknown> | null;
  return !!user && user.id === identity.botId && user.login === identity.botLogin && user.type === 'Bot';
}
export function payload(r: Request): Record<string, unknown> {
  return Object.fromEntries(['title','body','labels','state','stateReason'].filter(k => r[k as keyof Request] !== undefined).map(k => [k === 'stateReason' ? 'state_reason' : k, r[k as keyof Request]]));
}
