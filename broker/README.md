# GitHub App broker

Three local Node entrypoints share one implementation: `github-claude.mts` binds
the `claude` identity, `github-codex.mts` the `codex` identity and `github-qwen.mts`
the `qwen` identity. Three more, `github-claude-credential.mts`,
`github-codex-credential.mts` and `github-qwen-credential.mts`, are the git
credential helpers that only the broker's own Git pushes start. The broker is
disabled until an operator writes an enabled policy. Nothing here provisions an
App, key, installation, repository policy or permission.

The broker supports public and explicitly opted-in private repositories on github.com. It accepts one JSON
object on stdin and prints one bounded JSON receipt. There are no CLI flags,
request paths, runtime selectors, arbitrary URLs, personal tokens, `gh`, or OAuth
fallbacks. Ambient GitHub credential variables are ignored.

```sh
printf '%s' '{"operationId":"550e8400-e29b-41d4-a716-446655440000","repository":"example/project","operation":"issue.create","title":"Synthetic issue","body":"Synthetic content"}' | node broker/github-claude.mts
```

This synthetic example returns `policy-disabled` without an authorized policy.
Running the Codex entrypoint selects only its own identity. Distinct runtime
identities require distinct App/client, bot, installation and selected-key values.
The binding does not authenticate arbitrary callers sharing the same OS account.

| Operation | Accepted fields beyond operationId/repository/operation |
| --- | --- |
| `issue.create` | required title, optional body and labels |
| `issue.comment` | required issueNumber and body |
| `issue.update` | required issueNumber and at least one title/body/state/stateReason |
| `verify` | none; reads the recorded operation's exact target |
| `identity` | none; no key, no network, no receipt |
| `branch.push` | required branch and sha |
| `pr.create` | required head, base and title; optional body, draft and labels |
| `pr.update` | required prNumber and at least one title/body/state/base |
| `pr.comment` | required prNumber and body |
| `pr.ready` | required prNumber and sha (the full PR head ID) |
| `run.rerun` | required runId, optional failedOnly |
| `run.cancel` | required runId |
| `pr.merge` | required prNumber and sha (the full PR head ID) |
| `branch.delete` | required branch, sha (the branch head) and prNumber (a closed pull request of this branch) |
| `tag.create` | required tag (a release version) and sha (a full commit ID) |
| `token.read` | none, and no repository: `{"operationId":…,"operation":"token.read"}` |

Each operation authenticates with an exact installation-token permission set,
and a token that carries anything else besides `metadata: read` is refused.
See the [endpoint permission audit](PERMISSIONS.md) for the REST, GraphQL and
Git calls covered by each token:

| Operation | Token permissions |
| --- | --- |
| `issue.*` | `issues: write` |
| `branch.push` | `contents: write` |
| `tag.create` | `contents: write`; standalone `verify` uses only `contents: read` |
| `pr.merge` | `contents: write`, plus `pull_requests: read` for private repositories; Claude admission always adds `pull_requests: read`, `checks: read` and `actions: read` (the Actions job lookups that prove a re-run). Standalone `verify` needs neither Checks nor Actions. |
| `branch.delete` | `contents: write`, plus `pull_requests: read` for admission on a private repository; standalone `verify` only reads the ref |
| `pr.create` | `pull_requests: write`, plus `contents: read` for private creation (not standalone `verify`) and `issues: write` when labels are given |
| `pr.update`, `pr.comment` | `pull_requests: write` |
| `pr.ready` | `pull_requests: write`, `contents: write`, `actions: read`, `checks: read`, `statuses: read` |
| `run.rerun`, `run.cancel` | `actions: write` |
| `token.read` | `contents`, `issues`, `pull_requests`, `actions`, `checks`, `statuses`: all `read` |

The separate Git credential helper token remains `contents: write` only for
both push and deletion, including on private repositories. Public operation
token requests are unchanged.

There is no auto-merge, force-push, Git tag push or `workflows` permission, and the
only branch deletion is `branch.delete` of a closed pull request's head branch.
`pr.merge`, `pr.ready` and `tag.create` require separate per-repository opt-ins.

`contents: write` on `pr.ready` is a hypothesis, not documented behaviour. Every
observed `pr.ready` that ended `outcome-unknown` with the PR still a draft was on
a pull request another App had authored. The assumption is that GitHub refuses
the Ready mutation to a token of a non-author App without a contents scope; the
GitHub documentation does not state this. The `cause` of a failed mutation (see
below) confirms or refutes it. The App and its installation must grant
`contents: write`, or `pr.ready` refuses with `auth-refused` before any receipt.

State is `open` or `closed`; stateReason is `completed`, `not_planned`, or
`reopened`. Requests are at most 64 KiB, titles 256 codepoints, and bodies 32 KiB.
Labels are 1 to 20 unique, trimmed names of at most 50 characters without a comma.
Unknown fields, repository visibility mismatches, pull requests, unknown targets
and identity or scope mismatches fail closed. The provider's original issue author is never
reported as the updater. Update attribution means authenticated installation
context plus exact field readback, not independent actor evidence in `issue.user`.

Branch and base names are plain branch names of the same repository (no owner
prefix, `..`, ref prefix or trailing dot). A `sha` is a full lowercase hex Git
object ID: 40 characters for SHA-1 or 64 for SHA-256. IDs checked in a single
operation must use the same format. Draft and failedOnly are booleans. Pull
request state is `open` or `closed`.

## Release-tag creation

The operator must add `tag.create` to the runtime's version 2 `operations` and
`"tag":{"pattern":"semver"}` to the target repository entry. The `tag` object
accepts no other fields or pattern, and both opt-ins are required for creation.
The tool takes `tag` and `sha`: names are at most 200 characters, exactly
`vMAJOR.MINOR.PATCH` with optional SemVer pre-release identifiers, no leading
zeros in numeric parts and no build metadata (for example, `v2.4.0-rc.1`).

GitHub's default branch ref must resolve to a commit in the same object format as
`sha`. A [comparison](https://docs.github.com/en/rest/commits/commits#compare-two-commits)
from that exact tip to `sha` must confirm `sha` as the merge base, with HEAD
behind or identical. The broker uses the comparison summary, not the capped
commit list, and requests page 2 to omit the changed-file list. This is a
check before creation, not an atomic condition on the default branch ref;
the resulting tag always points to the exact admitted `sha`.

An existing lightweight tag with the same name and commit settles without a
write. An annotated tag or a different commit is refused. A durable receipt
precedes the single `POST /git/refs` for an absent tag. The broker reads the ref
back even after HTTP 422 and accepts only the exact name, type `commit`, and
commit ID. After an unclear answer, keep the operation ID and call `verify`;
never issue a new create call as a retry. Verification proves the ref state,
not who created it or whether a workflow ran. The broker never requests
Workflows write; see the [permission audit](PERMISSIONS.md#operation-calls).

## Read-only CLI token

`token.read` is the one operation that writes nothing and returns a secret. It
requires `token.read` in the runtime's policy `operations` (version 2; else
`policy-invalid` before the key is read), reads the selected key, checks the App
(`GET /app`) and its installation (`GET /app/installations/<id>`, not suspended,
granting every read permission), and mints one installation token with
`repository_ids` set to every repository ID of the runtime's policy (each once) and
the read permissions above. Conflicting IDs, slugs, or privacy settings for the
same repository are `policy-invalid` before any request. It refuses (`auth-refused`) a token that does not name
its permissions, names any other permission or level besides `metadata: read`, is
not `repository_selection: selected`, or does not list exactly the policy's
repositories (each policy ID exactly once, under exactly its policy slug, with
matching privacy and visibility as described below; no other entry); and one
valid for 15 s or less. GitHub refusing a request (HTTP 401, 403, 404, any other
4xx but 429, a redirect or a malformed answer) is `provider-refused`; only a
network failure, a timeout, HTTP 429 or 5xx is `transport-failed`. It
takes no lock and writes no receipt, grant or file. The answer is
`{"ok":true,"operationId":…,"operation":"token.read","runtime":…,"token":…,"expiresAt":<ISO 8601>,"repositories":[<slugs>],"policyRevision":<SHA-256 hex>}`,
`policyRevision` being the hash of the exact `policy.json` bytes it read and checked;
installation tokens last about an hour. This token is the only secret the broker
ever prints; the plugin puts it into the agent's `gh` configuration only (top-level
README, "Read access for gh").

`identity` returns `name` (the bot login) and `email`
(`<botId>+<botLogin>@users.noreply.github.com`). A session commits with
`git -c user.name=<name> -c user.email=<email> commit`; no repository or global
configuration is written.

`branch.push` runs in the git checkout of the current directory. Before the
write-ahead receipt it refuses (`target-refused`) when the sha is not a local
commit, the branch is the repository's default branch or starts with `v`, the
remote branch exists and is not a local ancestor of sha (no fast-forward), the
remote default branch tip is not available locally, or any newly added commit
has an author or committer email outside the allowed bot emails or touches
`.github/workflows` (merge commits are checked against every parent). The 256-commit
limit applies to commits reachable from `sha` but not from either the remote
default branch tip or the existing remote branch tip. For a new branch, only
the remote default branch tip is excluded. Both remote tips
come from GitHub's API readback, never from a ref of the checkout. When the
checkout does not contain the object of one of these tips, the refusal carries
the fixed reason `base-unavailable`: fetch the default branch (and the remote
branch, if it exists) into the checkout, for example with
`git fetch origin <default branch>`, and repeat the push with a new operationId.
No check is relaxed, and every other `branch.push` refusal stays without a reason. Every git call uses system Git from a fixed path, never
from `PATH`: `C:\Program Files\Git\cmd\git.exe` or `...\bin\git.exe` on
Windows, `/usr/bin/git` or `/usr/local/bin/git` elsewhere (owned by root and its
directory too, neither writable by group or others). Without one, `branch.push`
fails with `git-unavailable` before the receipt; API operations do not need Git.
The push itself is one fixed command. Its exact lease binds an update to the
branch tip checked in preflight (an empty `<old>` requires a new branch). Git
rejects a different advertised tip, and the server checks the advertised old
value again when updating the ref. The lease is not permission to rewrite
history: preflight still requires the old tip to be an ancestor of `sha`.

```text
git -c credential.helper= -c credential.helper=!'<node>' '<broker>/github-<rt>-credential.mts' <operationId>
    -c credential.useHttpPath=true -c http.extraHeader= -c core.askPass=
    -c protocol.ssh.allow=never -c protocol.git.allow=never -c protocol.file.allow=never
    push --porcelain --force-with-lease=refs/heads/<branch>:<old>
    https://github.com/<slug>.git <sha>:refs/heads/<branch>
```

The checkout is only read once, to find its toplevel and object directory. The
preflight and the push each run in their own clean bare repository under the
broker's private root, never under the caller's temporary directory: the root is
checked as a protected directory first (its whole chain on POSIX, its ACL on
Windows, where the new directory inherits it), then `mkdtemp` creates the
repository (prefix `hermes-github-broker-`; on POSIX owned by the broker and mode 0700,
else `target-refused`), removed in `finally` also on error. Clean repositories
older than ten minutes in the root, left by a crashed broker, are removed before
a new one is created. The repository borrows only the checkout's objects through `objects/info/alternates`
and has no hooks, refs (including replace refs), shallow file or grafts. The
push checkout's `git rev-parse --show-object-format` must agree with the request
ID. The fresh bare repository uses format version 0 for SHA-1 or version 1 with
`extensions.objectFormat=sha256` for SHA-256. See Git's [repository format
extension](https://git-scm.com/docs/hash-function-transition#_repository_format_extension)
and [`extensions.objectFormat`](https://git-scm.com/docs/git-config#Documentation/git-config.txt-extensionsobjectFormat).
Deletion uses the same config as its lease ID requires but no alternates.
`core.commitGraph` and `pack.useBitmaps` are both off. Git would otherwise trust
parent data in the alternate's commit-graph: a crafted one could hide a foreign
ancestor from the added commit set. Git does not verify object hashes on read, so
git only lists and fetches objects for the preflight: it reads every commit
reachable from `sha` and the remote tips, and the root and `.github` trees it decides on,
through `cat-file --batch`, recomputes each ID in the repository's format and
derives ancestry, authorship, the fast-forward and the workflow check from those
bytes alone. A forged loose
object under a real commit's or tree's name is refused. The push needs no such
check: GitHub names the objects it receives by their computed hash. Every git child in it gets a constructed
environment, nothing copied from the broker's: the fixed `PATH`
(`C:\Program Files\Git\cmd;C:\Windows\System32;C:\Windows` on Windows, `/usr/bin:/bin`
elsewhere), `HOME` set to the clean repository (no `~/.gitconfig`, `~/.config/git`
or `~/.netrc`), `GIT_CONFIG_NOSYSTEM=1`, an empty `GIT_CONFIG_GLOBAL`,
`GIT_ATTR_NOSYSTEM=1`, `GIT_NO_REPLACE_OBJECTS=1`, `GIT_TERMINAL_PROMPT=0`,
`GCM_INTERACTIVE=never`, on Windows `SystemRoot` and `WINDIR`. Proxy, TLS, CA,
trace, toolchain and Node variables, `url.*.insteadOf`, `http.*` settings and
`core.hooksPath` of the checkout, the user or the system never reach the push.
The empty first helper also resets every configured helper (manager, keychain,
store), so no personal credential can answer. No repository hook runs on a broker
push, so operator `pre-push` hooks, including a system-level `core.hooksPath`,
do not run for it. The discovery call in the checkout keeps the filtered environment (git
tracing, `GIT_CONFIG*`, askpass, alternative repository variables and
`GH_TOKEN`/`GITHUB_TOKEN` dropped, fixed `PATH`, `GIT_NO_REPLACE_OBJECTS=1`). The credential helper answers only `get` for
`https://github.com/<allowlisted slug>.git`, and only while a pending, locked
`branch.push` receipt (or the known `branch.delete` receipt of a deletion in flight)
for that runtime and operation, admitted less than 120 s earlier and listed in the
policy, exists, and once: the broker creates one grant file beside the receipt
(`O_EXCL`, mode 0600) while it holds the lock, right before the push, and removes
it after. The grant holds only the SHA-256 of a fresh 32-byte nonce, which the
broker passes as `HERMES_BROKER_PUSH_GRANT` in its git child's environment alone, never
in argv or a file. The first `get` that passes every other check and presents that
nonce redeems the grant, so a refused `get` or a wrong nonce never burns it and a
second `get` is refused. Then it mints a
`contents: write` token and writes it to git's pipe. `store` and `erase` get no answer and nothing is persisted. Any refusal is
silent with exit 1. The token never appears in argv, environment, disk, git
configuration, receipts or output. Readback compares the remote branch with sha.
A failed push leaves the receipt pending (`outcome-unknown`); retry with a new
operationId after checking the branch.

Residuals of `branch.push`. The grant holds only the SHA-256 of a nonce that
exists only in the environment of the broker's git child, and the helper answers
only a `get` that presents it. That closes one class of same-account process and
no other:

- A, a process that can only start the helper and knows the operationId: it gets
  no token and cannot burn the grant. The nonce closes this class.
- B, a same-account process that can write the receipt directory: it can write
  its own grant, receipt and lock and still obtain a token.
- C, a process that reads the broker's git child's variables from process memory
  (`/proc/<pid>/environ`, the Windows process environment block): it gets the
  nonce and can still obtain a token.

The nonce closes A only; anything that can read the key can obtain a token as
well. Nothing in the broker stops a session running as the same OS account from
doing B or C; only a host permission rule that allows an agent nothing but the
broker entry point does. After a
crash mid-push the grant and the retained lock stay usable until the 120 s window
ends. Forged object bytes at push time cost the operation (`outcome-unknown`),
never admit a foreign commit. The preflight reads every commit reachable from sha
and the base, linear in history, and refuses above 256 MB of commit data. For
legacy SHA-1 repositories, Node recomputes SHA-1 without collision detection.
Operator `pre-push` hooks do not run on a broker push. The
push supports no proxy and no system-level TLS setting (on Git for Windows the
system `http.sslBackend` no longer applies). Commit-graph files are off for the
reason above. The clean repository lives under the broker's private root; on
Windows it is safe by inheriting the checked root's ACL, not by its own check.

`pr.create` verifies that the PR author is the bot, that the head branch is in the
same repository and that title, body, base, head, draft and labels read back as
sent; labels are set on the PR's issue after the PR exists, and a repository with
`moduleLabels` refuses a `pr.create` without a listed label like `issue.create`.
`pr.update` and `pr.comment` act only on an existing PR of the repository.
`run.rerun` accepts only a completed run and verifies a new attempt triggered by
the bot. GitHub raises the attempt a few seconds after the rerun request, so a
readback that still sees the old attempt ends as `outcome-unknown` and a later
`verify` with the same operationId settles it. `run.cancel` accepts only a
running one and verifies the `cancelled` conclusion, which GitHub sets
asynchronously, so an early readback fails with `verification-failed` and a
later `verify` settles it. Successful results of these operations name their
`operation`.

`pr.ready` marks an open, unmerged draft ready for review at the exact SHA
named in the request. The PR's head and base must belong to the same repository.
The newest run for that head in the configured `pull_request` workflow must have
completed successfully and explicitly identify this PR, head and base. A manual or
automatic base change at or after the run's original creation time makes the run
stale, even if the PR returned to the original base without changing the head SHA.
A rerun of that run retains its original creation time. The head commit must also
have a successful GitHub check rollup with at least one context. The token can
read both check runs and commit statuses. Missing, ambiguous or non-green
evidence blocks Ready before mutation.

The broker writes a pending receipt, then rechecks the head, rollup and base
changes from the same original run time before sending one Ready mutation.
GitHub provides no atomic expected-head input. The broker checks the returned
target and head, then independently reads back the open non-draft PR at that
same head. A failed recheck or a lost or mismatched mutation acknowledgment
leaves the receipt pending with `outcome-unknown`. The same operationId cannot
write again. An acknowledged attempt that needs another readback can be checked
with `verify` or retried using the same operationId.

`pr.merge` merges one pull request once, at the exact head the caller names, with
the merge method of the repository's policy entry. Preflight reads the PR and
refuses with `target-refused`, before any receipt, unless it is open, unmerged and
not a draft, its base is the repository default branch, its head is in the same
repository (no fork), its head SHA equals the request `sha`, and `mergeable` is
`true` (`null`, not yet computed, also refuses; retry later).

Claude admission additionally requires the deciding check runs on that exact head
to be completed with `success`, including `SonarCloud Code Analysis` from the
SonarCloud GitHub App (ID 12526). The broker reads every check run of the head,
superseded attempts included, and groups them by GitHub App, check suite and name.
Any run without a positive unique ID, the exact head SHA, an App ID, a check suite
ID and a non-empty name refuses, before anything else is decided and even when the
run is superseded. Then each group is decided on its own:

- A group whose runs are all green passes; nothing in it is superseded.
- A group with a single run that is not green refuses.
- A group of several runs of any App other than GitHub Actions (ID 15368) refuses
  as soon as one of them is not green. Such runs, SonarCloud's included, are never
  superseded.
- A group of several GitHub Actions runs with a run that is not green passes only
  with proof that its runs are successive attempts of one job. For every run of
  the group the broker reads `GET /repos/{owner}/{repo}/actions/jobs/{id}` (an
  Actions job ID is its check run ID) and requires the same ID, the exact head
  SHA, the check run's name, a positive `run_attempt` and a positive `run_id`
  that is the same for the whole group. All `run_attempt` values must differ. The
  run of the highest attempt decides and must be green, and it must also carry
  the highest check run ID of the group; otherwise the answers are inconsistent
  and the merge refuses.

A failed job that was re-run successfully therefore no longer refuses, while a
newer attempt that failed or has not completed refuses even after an older
success. Same-named sibling jobs of one attempt, for example a matrix with a fixed
`name:`, share a group and a `run_attempt` and are never superseded: a red sibling
refuses whatever the IDs. A run from another App, in another check suite or under
another name never supersedes either: a failed run in another suite, for example
a separately triggered workflow run, still refuses. One merge makes at most 20 job
lookups, counted over all runs of all groups that need proof; more refuses before
the first lookup. The SonarCloud requirement is met only by a deciding run. It
also refuses an incomplete check
inventory, workflow changes in the comparison or any incoming commit (including
removals and either side of renames), and histories it cannot fully inspect. The bounded preflight accepts at
most 100 check runs, 10 linear incoming commits, 299 net files and 29 files per
commit. The bound of 100 applies to the raw inventory, superseded attempts
included: a head with more check runs refuses even when fewer would decide. The
broker does not rely on GitHub's default `latest` filter: it requests
`filter=all` and applies the rule above itself. The PR author
must match a configured App's GitHub bot identity. Review
evidence is a current `APPROVED` review of the same head by a different configured
App bot, or an approved cross-review on the optional local Kanban board described
below. Plain comments never count. A full review page is refused as incomplete.
Before the write-ahead receipt, a fresh PR read must still match the original PR
and base SHA, with all common preconditions intact.

GitHub independently enforces configured branch rules at merge time. Keep strict
branch rules without an App bypass: broker snapshots are not an atomic
compare-and-set for base, reviews or checks. The GitHub merge API pins only the
head in `PUT /repos/{owner}/{repo}/pulls/{n}/merge` with `{sha, merge_method}`.
Only the Claude runtime merges: for any other runtime `pr.merge` returns
`policy-invalid` before any key read or provider call, even when its policy lists
the operation and the repository has a `merge` entry.

The receipt is known before that PUT, so a lost answer is settled by `verify` or
a retry with the same operationId, never by a second PUT. Readback requires
`merged` true, `merged_by` this runtime's bot and the head still at the receipt
SHA; it checks `merge_commit_sha` only when GitHub returns it, because a public
pull answer under a `contents: write` installation token can omit it. The result
names `mergeSha` when the PUT answered.
A PUT that GitHub refuses (405, 409, 422) ends as `outcome-unknown`, and `verify`
or a retry then reports `verification-failed`; the receipt stays bound to that
attempt, so a new merge attempt needs a new operationId.

`branch.delete` removes the head branch of one closed pull request (merged or
not). Before any receipt it refuses with `target-refused` and a fixed `reason`
unless, in this order: the branch is not the default branch (`default-branch`);
the list of pull requests with this head (`state=all`, `per_page=30`) has fewer
than 30 items (`pull-list-incomplete`) and none of them is open
(`open-pull-request`); the named prNumber is in it (`pull-not-found`), closed
(`pull-not-closed`), its head is in this repository (`foreign-head`) with this
branch name at the request sha (`pull-head-mismatch`), and its author is a bot
whose noreply address `allowedAuthorBotIds` admits for this runtime
(`foreign-author`); no open pull request uses the branch as its base
(`open-base-pull-request`); no active ruleset rule applies to it
(`branch-rules`); `refs/pull/<n>/head` points at the request sha
(`pull-ref-mismatch`); and, read last, the branch is unprotected
(`protected-branch`) and still at the request sha (`head-moved`). A non-array
answer to a list read fails as `transport-failed`; any other malformed provider
answer refuses with `unexpected-answer`. A branch already absent at the
last read is not deleted again, after all the checks before it passed. Otherwise
the receipt is known before the one deletion, so a lost answer is settled by
`verify` or a retry, never by a second deletion. The deletion is no REST call: it
is the broker's own git push, the same path as `branch.push` (clean private
repository without objects, constructed environment, only the broker's credential
helper, one grant), of exactly `:refs/heads/{branch}` with
`--force-with-lease=refs/heads/{branch}:{sha}`. Git sends the deletion only when
the remote advertises the branch at the admitted sha, and the update it sends
names that sha as the ref's old value, which the server's ref update enforces; a
push that lands after admission, also between git's read and the update, is
therefore never deleted. The lease binds only the branch's sha: the pull
request, base and rule checks are reads before the push, so a pull request
opened or reopened on the branch, a pull request based on it, or a ruleset
added after those reads is not seen. GitHub closes an open pull request whose
head or base branch is deleted; its commits stay in `refs/pull/<n>/head`. The
helper answers this push's `get` only while its `branch.delete` receipt is
known without a result, locked, admitted less than 120 s earlier and listed in
the policy. Readback requires the ref to be absent. A verified result names `result`: `deleted` when this operation's push reported the
deletion and the ref then read absent, `absent` when it did not (already gone, a
refused update, or an answer lost). A failure, and `verify` of a receipt that is
known but not yet verified, names no `result`. When git or the server refuses the
update (a moved branch among them), readback decides: the branch still there is
`verification-failed`, at once and on every `verify` or retry. A push that ends
without such an answer (no credential, network) is `outcome-unknown`, then
`verification-failed` while the branch exists; a new attempt needs a new
operationId. The branch read uses `/branches/{branch}` and readback
`/git/ref/heads/{branch}`; if the two disagree the result is
`verification-failed`, never a false success.

Production policy lives in `<OS account home>/.hermes/github-broker/policy.json`.
The OS account home comes from `os.userInfo()`, ignoring HOME, USERPROFILE,
runtime homes, checkout and current directory. Selected keys are flat references
under `keys/`; operation state lives under `receipts/`. Internal test injection
can supply a synthetic root; no CLI, request or environment root override exists.

Policy schema version 1 admits the issue operations only and stays valid for
them. Version 2 has the same shape, admits every operation above (`identity`
needs no listing) and allows `allowedAuthorBotIds` per runtime: the configured
bot user IDs whose commits that runtime may push, and whose closed pull request
branches `branch.delete` may remove, default its own bot only.
A version 2 repository entry may add `merge: {"method": "rebase"|"squash"|"merge"}`;
`pr.merge`, even when listed in the runtime's operations, returns `policy-invalid`
before any key read or provider call for a repository without that entry, and
for every runtime other than `claude`.
To use the local Kanban route, set `"kanban": true` inside the Claude repository's
`merge` entry. Only enable it when the operator trusts the canonical default
`<OS account home>/.hermes/kanban.db` and its writers. The broker opens it read-only;
a caller-supplied board path, free-text comment or task ID is not evidence. The
review must be a linked child in `done`, with a completed run under the cross-review
profile for the author's implementation profile (Claude → Codex, Codex/Qwen →
Claude). Its latest run must record structured metadata, for example:

```json
{"review_outcome":"approved","mergeReview":{"repository":"example/hermes-project","prNumber":123,"sha":"0123456789abcdef0123456789abcdef01234567"}}
```

Only the newest run by that reviewer for the exact target that records a
`review_outcome` decides. Any verdict other than exactly `"approved"` there is a
board veto: the merge is refused even with a current GitHub approval, and before
the GitHub reviews are read. A newest approval that does not qualify (not the
latest run on its card, unfinished or failed, or on a card that is not a done,
linked review of the expected builder) is a veto as well; neither an older
approval nor a GitHub approval stands in for it. Once opted in, the board fails
closed: a missing board file, a path that is not a regular file or has more than
one hard link, and any error opening, querying or parsing the board refuse the
merge. A single run with malformed metadata anywhere on the board, on any card and
older than the deciding verdict included, refuses it as well; the broker checks it
in the same statement, hence the same snapshot, as the verdict itself. Only a successful query
without any such run is no board evidence, and only then, or without the opt-in,
does the GitHub review route decide. Board provisioning and actual GitHub review
submission are outside this broker change.

To enable `pr.ready`, list it in the selected runtime's operations and add
`"ready": {"workflowId": 123}` to its repository entry. Use the positive numeric
ID of the trusted Actions workflow. An omitted opt-in returns `policy-invalid`
before any key read or provider call.
Policy schema version 1 contains `enabled`, `runtimes.claude`, `runtimes.codex` and/or
`runtimes.qwen`. Each runtime names appId, clientId, botId, botLogin,
installationId, keyRef (a flat `.pem` reference), allowed operations and
repositories (`slug`, numeric `id`, optional `private` and `moduleLabels`, in version 2 optional
`merge` and `ready`). Configuration is maintained outside source
control by an authorized operator. No request field grants publication authority.

For a private repository, use an entry such as
`{"slug":"example/hermes-project","id":123,"private":true}` in either policy
version. The explicit entry is the allowlist: any repository name is admitted as
private by its own entry, and a private repository missing from the runtime's
entries is refused. There is no wildcard or name-prefix scope.
Omit `private` for a public repository; `false` and any other value
are invalid. A mutation's token repository list, when present, must report the
matching `private` flag. The authenticated target read and the required
`token.read` list must also match `visibility` when GitHub reports it: `public`
without the opt-in, `private` with it. A mismatch in either direction fails
closed, and `internal` is not supported. The opt-in does not enable additional
operations or change App permissions.

A repository entry with `moduleLabels` (1 to 100 names) refuses an `issue.create` with
`label-required`, before any provider call, unless a request label is in that list; a
repository without it keeps creating without labels. The broker cannot read a repository
file, so the operator keeps the list in the policy. Readback
compares the sorted label names, so labels GitHub dropped fail with `verification-failed`.
The comparison is case-sensitive, so a request label must match its stored case: `Bug` for
a stored `bug` creates the issue and then fails with `verification-failed`.

The selected key stays inside the broker. RS256 JWT claims use a 60-second clock
allowance and five-minute future expiration. App slug/client/installation checks and a numeric public bot-ID lookup precede
each mutation. Authentication includes an explicit one-repository token exchange with the operation's permission set; the token exists only in
process memory. Optional provider scope fields are validated when present.
Transport fixes `https://api.github.com`, API version `2026-03-10`, ten requests
(eleven for `branch.delete` and thirteen for `pr.ready`), 15 seconds per request, 1 MiB response, and refuses
redirects. It sends no `DELETE` and reads a
JSON array, with a bounded query string, only in an explicit list mode.
Ready uses one fixed Actions list endpoint with up to three pages of 25 runs
and two fixed documents on `POST /graphql`. The broker runs the same check
document twice on the bound PR node. Its timeline asks for at most 25 manual or
successful automatic base changes since one second before the original run.
The broker requires a complete page and valid UTC timestamps. The other
document sends the Ready mutation. Mutations never retry automatically. Errors
expose fixed codes, never provider messages or paths.

A failure is `{"ok":false,"error":<code>}` plus, when present, the refusal
`reason` and the operation's public IDs. When the mutation step itself fails
after the pending receipt, the error stays `outcome-unknown` and an additional
`cause` names why, from a closed set. `cause` only diagnoses: it changes no
retry, receipt, `verify` or refusal behaviour, and a replay of the pending
receipt, `verify` and every other failure carry no `cause`. The most specific
known value wins:

| `cause` | Meaning |
| --- | --- |
| `receipt-write` | the provider call returned, but writing the receipt failed (a later `verify` may still find the result) |
| `http-401`, `http-403`, `http-404`, `http-409`, `http-422`, `http-429` | GitHub answered with that HTTP status, to the mutation or to the Ready recheck just before it. A `pr.create` HTTP 422 falls back to `http-422` if its response cannot be classified. |
| `http-422-missing`, `http-422-missing-field`, `http-422-invalid`, `http-422-already-exists`, `http-422-unprocessable`, `http-422-custom` | a `pr.create` HTTP 422, classified by the first recognized GitHub `errors[].code` |
| `http-422-refs-unreadable` | a `pr.create` HTTP 422 whose first recognized error has code `custom` and the exact message `not all refs are readable` |
| `http-4xx`, `http-5xx` | any other client or server error status |
| `network`, `timeout`, `redirect`, `oversized`, `bad-json` | no usable answer: the request failed, took over 15 seconds, was redirected, exceeded 1 MiB, or was not the expected JSON |
| `graphql-forbidden`, `graphql-not-found`, `graphql-unprocessable`, `graphql-other` | the Ready mutation, or the Ready recheck just before it, answered with GraphQL `errors`, named by the first error's `type` (FORBIDDEN, NOT_FOUND, UNPROCESSABLE, anything else) |
| `ready-unconfirmed` | the Ready mutation answered without errors, but not with this operation's client mutation ID and the expected non-draft PR at the receipt head |
| a refusal reason, such as `head-moved` or `checks-not-green` | the Ready recheck before the mutation refused |
| an error code, such as `outcome-unknown` or `git-unavailable` | the handler failed with that code and no more specific detail |
| `other` | anything else, such as an unrecognised status class or an unexpected exception |

`cause` never carries provider text, URLs, tokens, receipt contents or
exception messages.

Version 1 receipts record issue operations; version 2 receipts add `kind`
(`push`, `pull`, `run`, `branch`, `tag`) and the public targets `branch`, `tag`, `sha`, `prNumber`,
`runId`, `attempt` and `admittedAt`, for `pr.merge` the merge commit `mergeSha`, and
for `branch.delete` its `result`. A Ready receipt also binds the base ref, PR
node ID and original workflow run time and records a checked acknowledgment.
Earlier acknowledged Ready receipts still support exact target readback.
Durable receipts store payload/field hashes and necessary public target IDs, never
bodies or secrets. An exclusive operation lock is never stolen based on age.
Pending operations with unknown outcomes cannot replay. Known IDs survive
readback failures. A matching repeated write returns its receipt or verifies a
known target (an unsettled `tag.create` requires `verify`); a changed payload
under the same operationId conflicts. Explicit
`verify` reads a protected existing snapshot without acquiring or releasing the
mutation lock. It always authenticates and reads the target again, including
when the saved status is already verified, and never mutates an issue/comment
or creates/writes a receipt, directory or lock. A successful invocation returns
verified with the exact checked IDs while leaving saved known/verified bytes
unchanged. A failed verification exposes no saved IDs or successful attribution.
Missing state refuses. A pending tag receipt already contains the exact name
and commit, so standalone `verify` can check it without changing the receipt.
Other pending state remains outcome-unknown without provider work. Token
acquisition may still use GitHub's token endpoint.

A terminated writer's retained lock still blocks mutation retries. Explicit
read-only verify can check its known target without removing that lock; its
per-call verified result is distinct from unchanged durable status. Stale locks
require separate operator investigation; there is no automatic destructive
recovery or cleanup write. The namespace remains runtime/App/repository/operationId.
Fresh checks use current policy and installation identity. Version 1 receipts do
not attest historical installation or numeric repository-policy equality, and
verification never re-stamps them.
The receipt directory admits at most 4096 state/lock entries.

POSIX access checks require current-owner private files/directories, single-link
regular files and protected ancestor ownership/write modes. Windows uses the
fixed system Windows PowerShell path under `C:\Windows`, a constant script and
selected-path stdin. It checks raw basic ACEs, protected non-null DACLs for
policy/keys/private directories, current-SID ownership, single-link files and
every ancestor to the drive root. Only the current SID, SYSTEM and Administrators
may hold Allow ACEs in the private tree. Other ancestor grants may contain only
read/traverse/metadata rights.
The drive root alone may be owned by the TrustedInstaller service SID
(`S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464`) and may hold a
non-inheriting Allow ACE giving Authenticated Users (`S-1-5-11`) the create-folder
right (`FILE_ADD_SUBDIRECTORY`, 0x4) in addition to read/traverse/metadata, which
is the Windows default for `C:\`. That right adds sibling folders but cannot rename,
delete, overwrite or redirect the existing `\Users` component: those need `DELETE`
on the component or `FILE_DELETE_CHILD`, `WRITE_DAC` or `WRITE_OWNER` on the root,
all still refused. TrustedInstaller is a constant service identity that only
SYSTEM-level code can hold. Inherit-only ACEs grant nothing on the ancestor that
carries them and are ignored outside the private tree; every child is checked on
its own DACL. Any other ancestor, including `C:\Users`, still refuses any right
outside read/traverse/metadata for untrusted SIDs.
Reparse paths, unsupported owners/ACEs, UNC/device
paths, alternate streams, missing metadata and helper failures refuse access.
No permission is repaired. Windows receipt directories must already be safely
provisioned; new receipt/lock/temp files inherit only trusted grants and are
checked before use. Nonstandard Windows system paths and ordinary profiles with
broader ACLs may be refused. These checks exclude compromised same-user,
administrator and OS processes, and do not claim universally race-free pathname
metadata reads. Native filesystem durability and positive Windows usability need
separate measurement.

Push tests use temporary repositories, a loopback smart-HTTP remote through
`git http-backend` that requires Basic credentials, and a fake helper reached
through the same single-quoted `!` command, including on Windows. On Windows the
flow tests replace only the PowerShell ACL probe with a passing answer, which is
control-flow evidence, not ACL evidence.
Synthetic local tests use generated RSA keys and injected HTTP responses; both
actual CLI subprocesses execute all three writes without reaching GitHub. Mock
Windows outcomes establish control flow only; descriptor-shape tests evaluate the
per-level PowerShell decision only where a PowerShell with .NET access-control
types runs, and are authoritative on Windows. Native Windows ACL enforcement,
installed file identity, actual App bindings, and live bot actions require their
own authorized measurements before operational use.

Provider references: [JWT](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app),
[Apps](https://docs.github.com/en/rest/apps/apps?apiVersion=2026-03-10),
[Issues](https://docs.github.com/en/rest/issues/issues?apiVersion=2026-03-10),
[Comments](https://docs.github.com/en/rest/issues/comments?apiVersion=2026-03-10),
[Pulls](https://docs.github.com/en/rest/pulls/pulls?apiVersion=2026-03-10),
[Git references](https://docs.github.com/en/rest/git/refs?apiVersion=2026-03-10),
[Workflow runs](https://docs.github.com/en/rest/actions/workflow-runs?apiVersion=2026-03-10),
[git credentials](https://git-scm.com/docs/gitcredentials).
