# GitHub App permission audit

The [broker README](README.md#github-app-broker) lists the exact permissions sent in
installation-token requests. This audit lists the permissions the individual
provider calls need. REST paths below are relative to `/repos/{owner}/{repo}`
unless absolute paths are listed in the authentication table. **Read** is
satisfied by the same permission at **write**. Every installation token also
has Metadata read.

## Authentication calls

| Call | GitHub authentication or permission | Used by |
| --- | --- | --- |
| `GET /app` | App JWT, no installation-token permission | All token minting |
| `GET /repos/{owner}/{repo}/installation` | App JWT | Repository operations, `verify`, Git credential helper |
| `GET /app/installations/{id}` | App JWT | `token.read` |
| `POST /app/installations/{id}/access_tokens` | App JWT; requested permissions and repository IDs must be granted to the installation | All token minting |
| `GET /users/{botLogin}` | No permission for public user data; broker uses the installation token | Repository operations, `verify`, Git credential helper |
| `GET /repos/{owner}/{repo}` | Metadata read | Repository operations, `verify`, Git credential helper |

`identity` does not call GitHub. `token.read` makes only its three authentication
calls above. It requests Contents, Issues, Pull requests, Actions, Checks and
Commit statuses at read for downstream `gh` usage, not for additional broker
requests. See GitHub's [Apps][apps], [Users][users] and [Repositories][repos]
references.

## Operation calls

The **readback** column covers both the post-write check and the calls made by
standalone `verify` for that operation. `verify` skips admission and mutation.

| Operation | Admission | Mutation | Readback (including `verify`) |
| --- | --- | --- | --- |
| `issue.create` | — | `POST /issues` — Issues write | `GET /issues/{n}` — Issues read |
| `issue.update` | `GET /issues/{n}` — Issues read | `PATCH /issues/{n}` — Issues write (for an issue) | `GET /issues/{n}` — Issues read |
| `issue.comment` | `GET /issues/{n}` — Issues read | `POST /issues/{n}/comments` — Issues **or** Pull requests write | `GET /issues/comments/{id}` — Issues **or** Pull requests read; `GET /issues/{n}` — Issues read |
| `pr.create` | — | `POST /pulls` — Pull requests write; GitHub also checks visibility of both refs on private repositories, so the broker includes Contents read. With labels: `PATCH /issues/{n}` — GitHub lists Issues **or** Pull requests write; the broker uses Issues write for the label update. | `GET /pulls/{n}` — Pull requests read¹ |
| `pr.update` | `GET /pulls/{n}` — Pull requests read¹ | `PATCH /pulls/{n}` — Pull requests write | `GET /pulls/{n}` — Pull requests read¹ |
| `pr.comment` | `GET /pulls/{n}` — Pull requests read¹ | `POST /issues/{n}/comments` — Issues **or** Pull requests write | `GET /issues/comments/{id}` — Issues **or** Pull requests read; `GET /pulls/{n}` — Pull requests read¹ |
| `pr.merge` | `GET /pulls/{n}` — Pull requests read¹. Claude also reads PR reviews (Pull requests read), the compare and incoming commits (Contents read, covered by Contents write), exact-head check runs (Checks read), and the Actions jobs of re-run check runs, `GET /actions/jobs/{id}` (Actions read; requested for every Claude admission). | `PUT /pulls/{n}/merge` — Contents write | `GET /pulls/{n}` — Pull requests read¹ |
| `pr.ready` | `GET /pulls/{n}` — Pull requests read¹; `GET /actions/workflows/{id}/runs` — Actions read; `POST https://api.github.com/graphql` (`READY_CHECK_QUERY`)² | `POST https://api.github.com/graphql` (`READY_CHECK_QUERY`, then `markPullRequestReadyForReview`)² | `GET /pulls/{n}` — Pull requests read¹ |
| `run.rerun` | `GET /actions/runs/{id}` — Actions read | `POST /actions/runs/{id}/rerun` or `POST /actions/runs/{id}/rerun-failed-jobs` — Actions write | `GET /actions/runs/{id}` — Actions read |
| `run.cancel` | `GET /actions/runs/{id}` — Actions read | `POST /actions/runs/{id}/cancel` — Actions write | `GET /actions/runs/{id}` — Actions read |
| `branch.push` | `GET /git/ref/heads/{branch}` for topic and default branch — Contents read | Git HTTPS push³ — Contents write | `GET /git/ref/heads/{branch}` — Contents read |
| `tag.create` | `GET /git/ref/heads/{default}`, `GET /compare/{tip}...{sha}`, and `GET /git/ref/tags/{tag}` — Contents read | [`POST /git/refs`][create-ref] — Contents write⁴ | `GET /git/ref/tags/{tag}` — Contents read; standalone `verify` requests only read |
| `branch.delete` | `GET /pulls` with head filter, then base filter — Pull requests read; `GET /rules/branches/{branch}` — Metadata read; `GET /git/ref/pull/{n}/head` and `GET /branches/{branch}` — Contents read | Git HTTPS leased deletion³ — Contents write; no REST deletion | `GET /git/ref/heads/{branch}` — Contents read |

1. GitHub's [REST App permissions table][rest] lists `GET /pulls/{n}` under
   Pull requests read and Contents read with its multiple-permissions marker.
   In a read-only probe on an opted-in private repository, GitHub answered
   **403** with Contents write alone, **200** with Pull requests read alone,
   and **200** with both. The two filtered `GET /pulls` calls likewise changed
   from **403** to **200** when Pull requests read was added. Contents write
   alone suffices for the branch and saved-ref reads; Metadata read covers the
   rules read. No repository mutation was needed for these observations.
2. GitHub documents the [GraphQL query fields and Ready mutation][graphql-pulls],
   [status rollup][graphql-commits] and [App authentication][graphql-auth],
   but does not publish exact per-field or per-mutation permission sets here.
   The broker uses Pull requests write (PR and Ready), Checks read and Commit
   statuses read (both kinds of rollup context), and Contents write. The last
   is an existing, unconfirmed Ready requirement for cross-App authorship, not
   a published GitHub requirement. `pr.ready` scopes are unchanged.
3. Git smart HTTPS uses `GET /{owner}/{repo}.git/info/refs?service=git-receive-pack`
   and `POST /{owner}/{repo}.git/git-receive-pack`. GitHub documents [Contents
   for Git access][git-access]; push and leased deletion use **write**. The Git
   credential helper mints its own Contents-write token and makes only the
   authentication calls above. It does not call the PR API. The broker never
   sends its separate admission token to Git.
4. [Create a reference][create-ref] lists two permission sets for App installation
   tokens: Contents write alone, or Contents write plus Workflows write. It does
   not document precisely when a target involving `.github/workflows` requires
   the latter set. The broker only tags commits GitHub reports as already on the
   default branch and never requests Workflows write or retries with more scope
   if GitHub refuses. See also [Compare two commits][compare]. A ref readback
   does not prove that a tag-triggered workflow ran.

Sources: [REST App permissions][rest], [Issues][issues], [Issue comments][comments],
[Pull requests][pulls], [Workflow runs][runs], [Rules][rules], [Git refs][refs], and
[Branches][branches].

[apps]: https://docs.github.com/en/rest/apps/apps?apiVersion=2026-03-10
[users]: https://docs.github.com/en/rest/users/users?apiVersion=2026-03-10#get-a-user
[repos]: https://docs.github.com/en/rest/repos/repos?apiVersion=2026-03-10#get-a-repository
[rest]: https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps?apiVersion=2026-03-10
[graphql-pulls]: https://docs.github.com/en/graphql/reference/pulls
[graphql-commits]: https://docs.github.com/en/graphql/reference/commits#statuscheckrollup
[graphql-auth]: https://docs.github.com/en/graphql/guides/forming-calls-with-graphql#authenticating-with-a-github-app
[git-access]: https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app#choosing-permissions-for-git-access
[issues]: https://docs.github.com/en/rest/issues/issues?apiVersion=2026-03-10
[comments]: https://docs.github.com/en/rest/issues/comments?apiVersion=2026-03-10
[pulls]: https://docs.github.com/en/rest/pulls/pulls?apiVersion=2026-03-10
[runs]: https://docs.github.com/en/rest/actions/workflow-runs?apiVersion=2026-03-10
[rules]: https://docs.github.com/en/rest/repos/rules?apiVersion=2026-03-10
[refs]: https://docs.github.com/en/rest/git/refs?apiVersion=2026-03-10
[create-ref]: https://docs.github.com/en/rest/git/refs?apiVersion=2026-03-10#create-a-reference
[compare]: https://docs.github.com/en/rest/commits/commits?apiVersion=2026-03-10#compare-two-commits
[branches]: https://docs.github.com/en/rest/branches/branches?apiVersion=2026-03-10
