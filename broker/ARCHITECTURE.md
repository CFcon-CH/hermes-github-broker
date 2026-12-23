# GitHub broker architecture

```mermaid
flowchart LR
  claude[Constant Claude CLI] --> contract[Bounded stdin contract]
  codex[Constant Codex CLI] --> contract
  qwen[Constant Qwen CLI] --> contract
  contract --> policy[Canonical default-off runtime policy]
  policy -->|identity| commit[Bot name and noreply email, no key or network]
  policy -->|token.read opt-in| read[Key, App and installation checks, one read-only token for every policy repository, no receipt]
  policy --> mode{Operation}
  mode -->|mutation| admission[Exclusive durable operation admission]
  mode -->|verify| snapshot[Protected existing snapshot, no lock or state writes]
  snapshot --> key
  admission --> key[Selected protected key loader]
  key --> auth[RS256 JWT and App/installation identity]
  auth --> token[One repository token with the operation's exact permissions, in memory]
  token --> route{Operation}
  route -->|mutation| target[Repository visibility and target preflight]
  route -->|verify| readback
  target --> intent[Durable write-ahead receipt]
  intent --> write[One fixed issue, pull request, Ready, merge, branch delete, tag create or run operation]
  intent -->|branch.push| push[Fixed git push from a clean repository under the broker root, constructed environment, nonce in the git child only]
  push --> helper[Runtime credential helper: pending locked receipt under 120 s, one grant redeemed by the nonce]
  helper --> ctoken[Contents-write token to git's pipe only]
  ctoken --> ids
  write --> ids[Persist known IDs]
  ids --> readback[Exact target and field readback]
  readback --> safe[Fresh verified result, checked IDs only]
```

`broker.mts` runs one flow for every operation: policy, admission, key,
authentication with the exact permission set from `operations.mts`, then the
operation's handler for preflight, mutation, known IDs, readback and public IDs.
Claude `pr.merge` admission uses `pull_requests: read`, `checks: read` and
`actions: read`.
Private `pr.merge` adds `pull_requests: read` for admission and readback,
including standalone `verify`. Private `branch.delete` adds it for admission
only: standalone `verify` reads the branch ref. The separate Git credential
helper remains Contents-write only. See the [endpoint audit](PERMISSIONS.md).
`issues.mts`, `pulls.mts`, `ready.mts`, `merge.mts`, `branch-delete.mts`,
`runs.mts`, `git-push.mts` and `tag-create.mts` are those handlers.
`tag-create.mts` uses a fixed comparison between two full object IDs: the
observed default-branch tip and the requested commit. Readback of the tag is
independent of the create response. A `tag` receipt stores the exact name and
commit before the one create call, so even pending state can be checked with a
Contents-read token through `verify`. There is no Git transport, tag updater or
tag deletion route. The write token contains Contents write, never Workflows.
`branch-delete.mts` reads the pull requests with the branch as head, those with it
as base, the active rules, the saved `refs/pull/<n>/head` and, last, the branch;
each refusal is `target-refused` with a fixed reason from `RefusalReason` in
`contract.mts`. It marks the receipt known before its one deletion, a git push of
`:refs/heads/<branch>` with a lease on the admitted sha through the same
`brokerPush` in `git-push.mts` that `branch.push` uses, so the server deletes the
branch only while it is still at that sha; it reads back the ref as absent. Its
handler declares `requests: 11` against the default limit of ten. `transport.mts`
sends no `DELETE`. It returns a JSON array as `items` in explicit
list mode, and admits a separate fixed Actions list route for Ready.
Every transport failure stays `transport-failed` (only `token.read` reports a
non-transient one as `provider-refused`); the thrown `BrokerError`
also carries a fixed `detail` (HTTP status class, network, timeout, redirect,
oversized or bad JSON). `ready.mts` sets a fixed GraphQL or `ready-unconfirmed`
detail on its `outcome-unknown`. When the mutation step fails, `broker.mts` keeps
`outcome-unknown` and adds `cause`: `receipt-write` if a receipt write failed,
otherwise the inner error's detail, refusal reason or code (`causeOf` in
`contract.mts`), and `other` for a non-broker exception.
`merge.mts` checks the pull request (open, unmerged, not a draft, default-branch
base, same-repository head at the request SHA, `mergeable` true), marks the
receipt known before its one `PUT .../pulls/{n}/merge`, so a lost answer is
settled by readback and never by a second PUT, and reads back `merged` by the
bot at the receipt SHA. For Claude, `merge-guard.mts` validates exact-head check
runs, workflow-free linear history and exact-head independent review; then the
handler re-reads the PR before issuing the single head-bound PUT. `merge-kanban.mts`
can read a linked, completed review from the opted-in local default board without
trusting request fields or comments; an opted-in board that cannot be read or
whose newest verdict does not qualify vetoes, and only a board without evidence
defers to the GitHub reviews. GitHub's branch rules remain the atomic
provider-side gate.
`ready.mts` binds an open same-repository draft to its head and base, selects
the latest matching run of the opted-in `pull_request` workflow and requires a
successful run with an exact PR association. The operation's token reads both
check runs and commit statuses, and also carries `contents: write`: an
undocumented hypothesis for Ready on a PR another App authored (README). A fixed GraphQL query on the bound PR node
checks the head rollup and reads up to 25 manual or successful automatic base
changes since one second before the run was created. Incomplete timeline data
and base changes at or after creation refuse admission. The pending receipt
stores the original run time for the same GraphQL check immediately before the
fixed Ready mutation. `transport.mts` admits only these two documents to
`POST /graphql`, with exact variable shapes. The Ready handler allows up to
13 requests, including authentication, the two checks and independent REST
readback after the returned PR is verified.
`git-push.mts` also owns the local preflight (local commit, fast-forward, default
and `v*` branches, bot authorship of every new commit, no `.github/workflows`
path) and the fixed push command, run by system Git from a fixed path with a fixed
child `PATH` (`git-unavailable` when absent). `commit-range.mts` makes the
preflight's decisions from hash-verified bytes: git only lists and fetches
objects, Node recomputes the SHA-1 or SHA-256 of every commit and of the root and `.github`
trees it decides on, and derives ancestry, authorship, the fast-forward and the
workflow check itself, because git does not verify object hashes on read.
Preflight and push each build a broker-owned clean bare repository (`mkdtemp`
under the checked private root, removed in `finally`; leftovers older than ten
minutes are swept) that borrows
only the checkout's objects through alternates, with commit-graph and bitmaps off.
The clean repository uses the same Git object format as the requested ID and
the checkout (SHA-256 requires `core.repositoryFormatVersion=1` and
`extensions.objectFormat=sha256`). Git runs there with a constructed
environment, so no configuration, hook, ref,
shallow file, proxy or TLS variable of the session or user applies. The remote
tips come from GitHub's readback only. On an existing branch, the proposed head
must contain that branch's tip, and authorship, workflows and the 256-commit
limit apply only to commits reachable from the proposed head but from neither
remote tip. On a new branch, only the remote default branch tip is excluded.
The fixed push supplies an exact lease for the target tip (or absence) observed
in preflight, so an intervening ref change cannot invalidate the checked range.
The lease does not replace the independent fast-forward check.
`credential.mts` is the git credential helper
behind `github-<runtime>-credential.mts`: it answers only `get` for an
allowlisted `https://github.com/<slug>.git` while the broker holds the lock of
that operation's pending `branch.push` receipt admitted within 120 s, redeems
the push's one grant file (created by `receipt.mts` under the lock for the push's
duration, holding only the SHA-256 of a nonce that the broker passes in its git
child's environment alone) with the nonce it finds there, and writes the `contents: write` token only to git's pipe. The broker process never sees that
token; the helper never sees the broker's.
`read-token.mts` serves `token.read` before any receipt store exists: policy (the
runtime must list `token.read`), key, then `authenticateRead` in `auth.mts`, which
shares the App, installation and token checks with the per-operation path and asks
for one read-only token for every policy repository, three requests in all. It holds
no lock and writes nothing; its token is the broker's only output that carries a secret.
It returns the SHA-256 of the policy bytes `config.mts` `readPolicy` read, so the
plugin can tell a policy that changed during the mint.
`contract.mts` owns strict input and fixed errors; `config.mts` selects canonical
policy (schema 1 for issue operations, schema 2 for every operation and the
allowed author bots) and validates runtime/repository scope. The separate repository
opt-ins are `merge.method` for `pr.merge` and `ready.workflowId` for `pr.ready`.
An operation without its opt-in returns `policy-invalid`. `broker.mts` enforces
optional `moduleLabels` on `issue.create` before reading a key. `key-access.mts` composes the metadata-only `windows-access.mts` gate and refuses unsafe
selected files. The Windows gate's per-level decision is one PowerShell function inside the constant script, so tests can evaluate real descriptors. `auth.mts` signs, constrains installation authentication and validates the public bot numeric ID before mutation. Canonical policy is fixed under the OS-account home, independently of runtime homes and environment selectors.
`transport.mts` alone constructs fixed GitHub requests. `issues.mts` projects
payloads and checks targets, fields and bot authors. `receipt.mts` owns atomic
write-ahead state and non-stealing locks. `broker.mts` composes this production
path. `cli.mts` owns bounded stdin/output and imports without side effects.
No repository hook runs in the clean repository, and the broker writes no
attribution log of its own: the receipt is the only durable record.

Residuals of the push. The nonce closes class A only: A, a process that can only
start the helper and knows the operationId, gets no token and cannot burn the
grant. B, a same-account process that can write the receipt directory, can write
its own grant, receipt and lock and still obtain a token. C, a process that reads
the broker's git child's variables from process memory, gets the nonce and can
still obtain a token; so can anything that can read the key. Nothing in the broker
stops a session running as the same OS account from doing B or C; only a host
permission rule that allows an agent nothing but the broker entry point does. After a crash mid-push the grant and
the retained lock remain usable until the 120 s window ends. Forged object bytes
at push time cost the operation (`outcome-unknown`). The preflight is linear in
history (refused above 256 MB of commit data). For legacy SHA-1 repositories it
relies on SHA-1 collision resistance in Node, without collision detection. Operator
`pre-push` hooks, including a system-level `core.hooksPath`, do not run on a
broker push. The push supports no proxy and no system-level TLS settings (on Git
for Windows the system `http.sslBackend` no longer applies). Commit-graph files
are off because git trusts their parent data from an alternate object store.
The clean repository lives under the broker's private root; on Windows it is safe
by inheriting the checked root's ACL, not by its own check.

Configuration is trusted operator input, not authority supplied by the caller.
Each runtime's explicit repository entries are its only allowlist; no name pattern
or wildcard widens it, and a private repository is admitted by its own entry alone.
An entry without `private` requires `private: false` from GitHub; an entry with
the literal `"private": true` requires `private: true`. This applies to a
mutation's token list if present, its authenticated target read, and the required
`token.read` list. The target read and `token.read` list also require matching
`public` or `private` visibility when GitHub reports it; `internal` fails closed.
The runtime binding selects configured identities but cannot defend against arbitrary code executed
as the same OS account. Update author fields describe the original author, so
update attribution reports only the authenticated installation context.

The broker is installed as plain source: the `broker/` directory of this
repository, run by Node type stripping, with entrypoints and credential helpers
side by side. No installer creates policy or reads a key. Source and mock
readiness does not establish a native installation or live App acceptance.

Explicit verify reads the existing protected receipt snapshot before using the
same current authentication and exact target-readback functions. It acquires no
mutation lease and performs no persistence. A missing directory/receipt refuses;
pending stays outcome-unknown with no provider work. A failed reader emits no
saved IDs. A successful reader leaves durable known/verified bytes and any
retained writer lock unchanged, so it cannot overwrite a newer writer result.
A reader observing an atomic replacement either gets a complete checked snapshot
or refuses; no automatic retry or weakened protected-read check is added.

Mutation admission, write-ahead/no-replay and exclusive locks remain unchanged;
version 2 receipts add the operation kind and public targets. A push is
idempotent at the provider, but a failed push still stays pending and is never
replayed under the same operationId.
The namespace is still runtime/App/repository/operationId. Authentication and
numeric repository checks use current policy; version 1 receipts do not prove
historical installation/policy equality. Fresh per-call verification is not a
re-stamp of historical local state or perpetual target equality.
