# hermes-github-broker

A GitHub App broker for [Hermes Agent](https://github.com/NousResearch/hermes-agent),
plus a thin Hermes plugin (`github-broker`) that exposes its operations as tools.

Each Hermes profile acts as its own GitHub App bot. The plugin runs a local Node
broker that holds the App's private key, mints one short-lived, repository-scoped
installation token per operation with only the permissions that operation needs,
performs exactly one GitHub write, reads it back and returns a JSON receipt.
There is no fallback to `gh`, personal access tokens, OAuth or `GH_TOKEN` /
`GITHUB_TOKEN`; the plugin strips those variables from the broker's environment.

For reading GitHub (`gh pr view`, `gh api` GETs, `gh run view`, PR and CI status)
the agent's own `gh` uses a short-lived, read-only installation token of the
profile's App for the repositories of its policy, minted by the broker's opt-in
`token.read`, never the operator's `gh` login (see [Read access for gh](#read-access-for-gh)).

- Public github.com repositories only, listed per identity in a local policy.
- No repository creation, no force push, no tag push, no `workflows` permission,
  no auto-merge.
- Every write is idempotent under its `operationId` with a durable write-ahead
  receipt; an uncertain outcome is settled with `github_verify`, never by a
  blind retry.

The broker derives from the GitHub broker of
[CFcon-CH/kherep](https://github.com/CFcon-CH/kherep) (`modules/github-broker`,
Apache-2.0); see [NOTICE](NOTICE). Its full behaviour reference is
[broker/README.md](broker/README.md), its design
[broker/ARCHITECTURE.md](broker/ARCHITECTURE.md).

## Layout

| Path | Content |
| --- | --- |
| `plugin.yaml`, `__init__.py` | Hermes plugin manifest and entry point (`register(ctx)`) |
| `plugin/` | Python package: tool schemas and the broker runner |
| `broker/` | TypeScript broker, run directly by Node type stripping, no runtime dependencies |
| `tests/` | Python tests (unit, plus end to end against the real broker) |

## Tools and operations

Every tool takes `repository` (`owner/name`). Write tools get a fresh UUID v4
`operationId` from the plugin; the receipt reports it.

| Tool | Broker operation | Fields beyond `repository` |
| --- | --- | --- |
| `github_identity` | `identity` | none; returns the bot `name` and noreply `email` (no key, no network) |
| `github_verify` | `verify` | required `operationId` of an earlier write |
| `github_issue_create` | `issue.create` | required `title`; optional `body`, `labels` |
| `github_issue_comment` | `issue.comment` | required `issueNumber`, `body` |
| `github_issue_update` | `issue.update` | required `issueNumber`; at least one of `title`, `body`, `state`, `stateReason` |
| `github_branch_push` | `branch.push` | required `checkout` (absolute local path of the clone; no UNC or device path, no `..` component; inside `checkout_roots` when set), `branch`, `sha` |
| `github_pr_create` | `pr.create` | required `head`, `base`, `title`; optional `body`, `draft`, `labels` |
| `github_pr_update` | `pr.update` | required `prNumber`; at least one of `title`, `body`, `state`, `base` |
| `github_pr_comment` | `pr.comment` | required `prNumber`, `body` |
| `github_pr_ready` | `pr.ready` | required `prNumber`, `sha` (the PR head) |
| `github_pr_merge` | `pr.merge` | required `prNumber`, `sha` (the PR head) |
| `github_run_rerun` | `run.rerun` | required `runId`; optional `failedOnly` |
| `github_run_cancel` | `run.cancel` | required `runId` |
| `github_branch_delete` | `branch.delete` | required `branch`, `sha` (the branch head), `prNumber` (a closed PR of that branch) |

`token.read` has no tool and no tool returns its token: the plugin writes it only
into the configuration of the agent's `gh` (see [Read access for gh](#read-access-for-gh)).
The agent can still read that file, so treat the token as visible to the model.

A tool returns the broker's receipt, for example
`{"ok":true,"operationId":"…","runtime":"claude","repository":"example/project","issueNumber":7,"targetId":90,"status":"verified","attribution":"bot-author","bot":"example-claude-app[bot]"}`,
or a failure `{"ok":false,"error":"<code>"}` with fixed codes. The plugin passes on
only the documented receipt fields (`ok`, `error`, `reason`, `cause`, `operationId`,
`runtime`, `repository`, `operation`, `name`, `email`, `issueNumber`, `branch`, `sha`,
`prNumber`, `targetId`, `runId`, `attempt`, `mergeSha`, `result`, `status`,
`attribution`, `bot`), never the broker's stderr. It accepts a receipt only when the
broker's stdout reached a clean end of file within the timeout, the broker then
exited, and stdout is one JSON object of at most 64 KiB whose `ok` agrees with the
exit code (0 exactly when `ok`), whose `operationId` and `runtime` are the request's
and the profile's, whose `repository`, `operation` and targets (`branch`, `sha`,
`prNumber`, `runId`, `issueNumber`) repeat the request's where it names them, and
which, on success, is `verified` and names every field its operation's receipt
has; numbers (`issueNumber`, `prNumber`, `runId`, `targetId`, `attempt`) must be
positive safe integers and `reason`, `cause` and `result` one of the broker's fixed
codes ([broker/receipt-codes.json](broker/receipt-codes.json)). A request number
such as `7.0` is sent as `7`; a fraction, string or boolean is `invalid-request`. The plugin adds its own codes: `identity-not-configured` (the profile has no
identity; the broker is not started), `invalid-request` (also a request over the
broker's 64 KiB or a body over 32 KiB of UTF-8, refused before the broker starts),
`invalid-settings`, `broker-unavailable`, `broker-timeout` (with the `operationId`,
to verify later; the broker and every process it started are stopped, and a
descendant that keeps stdout open past the timeout counts as a timeout),
`broker-failed` (also oversized output or a read error) and `plugin-error`. When the
process tree could not be confirmed stopped (taskkill failed, or the child or a
process holding its stdout outlived a bounded wait) the error adds
`"cause":"teardown-incomplete"`.

To commit as the bot, call `github_identity` and commit with
`git -c user.name=<name> -c user.email=<email> commit`; `branch.push` refuses
commits whose author or committer is not an allowed bot.

## Setup

Requirements on each host: Node.js `^22.18` or `>=23.6` (type stripping), Python
for Hermes, and, for `branch.push`, system Git at a fixed path
(`/usr/bin/git` or `/usr/local/bin/git`, root-owned; on Windows
`C:\Program Files\Git\cmd\git.exe`).

### 1. Create one GitHub App per identity

The broker knows three identity slots, `claude`, `codex` and `qwen`. Each slot
used must be a distinct GitHub App (App ID, client ID, bot, installation and key
all differ). Create the App with these repository permissions and nothing else:

| Permission | Access |
| --- | --- |
| Contents | Read and write |
| Issues | Read and write |
| Pull requests | Read and write |
| Actions | Read and write |
| Checks | Read-only |
| Commit statuses | Read-only |
| Metadata | Read-only (always granted) |
| Workflows | **No access** |

Install the App on the selected public repositories only. Note the App ID,
client ID, installation ID, the App slug and the bot user ID
(`https://api.github.com/users/<app-slug>%5Bbot%5D` returns it as `id`).
Generate a private key (RSA, PEM).

### 2. Private broker root and key

The broker reads only `<OS account home>/.hermes/github-broker/`. The home comes
from the OS account (`os.userInfo()`), not from `HOME`, `USERPROFILE` or the
Hermes profile, so one host has one policy shared by all its profiles.

POSIX:

```sh
mkdir -p ~/.hermes/github-broker/keys ~/.hermes/github-broker/receipts
chmod 700 ~/.hermes ~/.hermes/github-broker ~/.hermes/github-broker/keys ~/.hermes/github-broker/receipts
install -m 600 /path/to/downloaded-key.pem ~/.hermes/github-broker/keys/claude.pem
```

Every ancestor must be owned by you or root and not writable by group or others
(a root-owned sticky directory is allowed). Key and policy files must be owned by
you, mode `0600`, with one hard link.

Windows (PowerShell, not elevated, so that you own the files): every directory and
file of the private tree needs a protected DACL (no inheritance from above) that
grants only your account, SYSTEM and Administrators, and `receipts` must exist
beforehand:

```powershell
$root = "$env:USERPROFILE\.hermes\github-broker"
New-Item -ItemType Directory -Force "$root\keys", "$root\receipts" | Out-Null
Copy-Item C:\path\to\downloaded-key.pem "$root\keys\claude.pem"
# Run the two loops again after writing policy.json (step 3).
foreach ($dir in $root, "$root\keys", "$root\receipts") {
  icacls $dir /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F" "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F"
}
foreach ($file in (Get-ChildItem -File -Recurse $root).FullName) {
  icacls $file /inheritance:r /grant:r "${env:USERNAME}:F" "SYSTEM:F" "Administrators:F"
}
```

Ancestors such as `C:\Users\<you>` may grant other accounts read and traverse
rights only; profiles with broader grants are refused. The broker never repairs
permissions.

### 3. Policy

Write `~/.hermes/github-broker/policy.json` (mode `0600`). The values below are
placeholders:

```json
{
  "version": 2,
  "enabled": true,
  "runtimes": {
    "claude": {
      "appId": 1000001,
      "clientId": "Iv23liEXAMPLE0000001",
      "botId": 2000001,
      "botLogin": "example-claude-app[bot]",
      "installationId": 3000001,
      "keyRef": "claude.pem",
      "operations": ["issue.create", "issue.comment", "issue.update", "branch.push", "pr.create",
                     "pr.update", "pr.comment", "pr.ready", "pr.merge", "run.rerun", "run.cancel", "branch.delete",
                     "token.read"],
      "allowedAuthorBotIds": [2000001],
      "repositories": [
        {
          "slug": "example-org/example-repo",
          "id": 4000001,
          "moduleLabels": ["area:docs", "area:broker"],
          "merge": {"method": "squash"},
          "ready": {"workflowId": 5000001}
        }
      ]
    }
  }
}
```

- `version` 1 admits the issue operations only; version 2 admits all of them.
- `operations` lists what this identity may do; `identity` and `verify` need no listing.
- Add `token.read` (version 2) to `operations` so the agent's `gh` can read the
  identity's repositories with the App's read-only token. Without it every `gh` call of
  the agent fails with HTTP 401 while `read_token` is on (the default with an identity).
- `allowedAuthorBotIds` (optional, version 2): bot IDs of configured identities
  whose commits this identity may push and whose closed PR branches it may
  delete; default its own bot.
- `moduleLabels` (optional): `issue.create` and `pr.create` must carry one of these labels.
- `merge` (optional): opt-in for `pr.merge` with that merge method.
- `ready` (optional): opt-in for `pr.ready`, naming the trusted `pull_request` workflow ID.
- `id` is the numeric repository ID (`https://api.github.com/repos/<owner>/<name>` returns it).

### 4. Install the plugin and choose the identity per profile

```sh
hermes plugins install CFcon-CH/hermes-github-broker --ref <full commit SHA> --enable
```

The plugin ships the broker in its `broker/` folder. Then, in each profile that
should act on GitHub, set its identity (`none`, the default, refuses every call):

```sh
hermes plugins config github-broker
```

or in that profile's `config.yaml`:

```yaml
plugins:
  entries:
    github-broker:
      settings:
        identity: claude        # claude, codex, qwen or none
        node_path: /usr/local/bin/node  # required: absolute Node path (Windows: C:\Program Files\nodejs\node.exe)
        broker_dir: ""          # optional: absolute path; empty uses the shipped broker/
        timeout_seconds: 300    # optional: broker execution deadline, 1 to 3600
        checkout_roots: []      # optional: absolute directories that must hold every push checkout
        read_token: true        # optional: default true when identity is not none; false leaves gh alone
```

`node_path` is required: pin the Node.js the broker runs with (`command -v node`,
on Windows `where.exe node`, once, while setting up). The plugin never looks Node up
on `PATH`; a missing or relative value fails with `invalid-settings` and starts
nothing. Set `checkout_roots` to the directories where the agent's clones live to
keep `github_branch_push` from reading any other directory: the checkout string
must have no `..` component (refused with or without roots) and lie inside a root
before any filesystem call, and its resolved path (links
and junctions followed) inside a resolved root afterwards, compared
case-insensitively on Windows.

`timeout_seconds` is the broker's execution deadline, not a bound on the whole call:
when it passes, stopping the process tree may add a bounded cleanup time (at most
about 40 seconds: `taskkill` up to 30 on Windows, then 5 each for the child and its
output pipe) before the call returns `broker-timeout`.

Two profiles with the same identity act as the same bot.

### 5. Check

Call `github_identity` with a configured repository. It reads only the policy and
returns the bot's name and email; then try a harmless write such as
`github_issue_comment` on a test issue. With `token.read` listed, let the agent run
`gh auth status` (it names `<profile home>/github-broker-gh/hosts.yml`) and
`gh pr list --repo <owner>/<name>` in its terminal.

## Read access for gh

The broker operation `token.read` (all three entrypoints) mints one installation
token with exactly `contents`, `issues`, `pull_requests`, `actions`, `checks` and
`statuses` read (plus GitHub's implicit `metadata: read`) for exactly the
repositories of the identity's policy, not the whole installation, and refuses a
token that names other permissions or other repositories. It needs `token.read` in
the identity's `operations`, writes nothing (no receipt, no lock), and answers
`{"ok":true,"operationId":…,"operation":"token.read","runtime":…,"token":…,"expiresAt":…,"repositories":[…]}`.
The token lives about an hour and is the broker's only output that contains a secret.

The plugin hands it to the agent's `gh` through Hermes' `ctx.register_session_env`:
every subprocess a session starts (terminal foreground and background,
`execute_code`'s `terminal()`) gets

- `GH_CONFIG_DIR=<profile home>/github-broker-gh` (owner-only: `0700` on POSIX, on
  Windows owned by your account with your account as its only grantee; its files are
  `0600` or inherit that rule), whose `hosts.yml` holds the token for `github.com`
  and whose `config.yml` pins gh's config version, so gh runs no migration;
- `GH_HOST`, `GH_ENTERPRISE_TOKEN` and `GITHUB_ENTERPRISE_TOKEN` unset, which Hermes
  otherwise passes through and which would point gh at another login.

The plugin mints the token again five minutes before it expires (at the next
subprocess start) and waits a minute after a failed or refused mint. It never logs
the token or returns it to a tool.

Why a file and not `GH_TOKEN`: Hermes removes `GH_TOKEN` and `GITHUB_TOKEN` from
every value a plugin's session resolver returns (Tier 1 credentials,
`terminal_backends/local.py` `_inject_session_context_env` with
`terminal_backends/local_env_policy.py` `_ALWAYS_STRIP_KEYS`), and
`terminal.env_passthrough` cannot bring a Tier 1 name back. `GH_CONFIG_DIR` passes.
No Hermes configuration is needed beyond a Hermes that has `ctx.register_session_env`.

Supported start paths: the guarantees below hold only for a Hermes with
`ctx.register_session_env` and only for the subprocesses it resolves session values
for, that is those that carry the session's `HERMES_SESSION_ID` (terminal foreground
and background, `execute_code`'s `terminal()`). Hermes calls no resolver for a child
without a session, and a resolver that raises contributes nothing, so this plugin's
resolver never raises. Other ways `gh` runs, such as Hermes' own `gh` calls, the
kanban gate below, hooks, MCP servers or a shell the agent starts without
`GH_CONFIG_DIR`, keep whatever login they find. On a Hermes without
`ctx.register_session_env` the plugin registers its tools only and, while
`read_token` is on, logs a warning naming this unsupported mode. The setting is a
guard against using the operator's login by accident, not a sandbox: a process of
the same OS account can unset `GH_CONFIG_DIR` or read the keyring itself.

Fail closed: a `gh` whose configuration names no token for `github.com`, or that
gets no `GH_CONFIG_DIR` at all, falls back to the operator's login in the OS keyring
(where `gh auth login` stores it; cli/cli `internal/config/config.go`,
`ActiveToken`). So while `read_token` is on the resolver always sets
`GH_CONFIG_DIR`, and to one of two places only:

- the profile's `github-broker-gh` after this very call wrote `config.yml` and
  `hosts.yml` and read both back as private regular files with exactly that content,
  in the same directory (no link, junction or other reparse point, POSIX: owned by
  your account). `hosts.yml` then holds either a valid token or, without one (no
  `token.read` in the policy, a refused or failed mint, an expired token, identity
  `none` with `read_token: true`), the fixed placeholder
  `hermes-github-broker-no-token`, and gh fails with HTTP 401;
- otherwise (the directory is a link or another account's, cannot be created,
  written or locked, or does not read back) a path that gh cannot load:
  `/dev/null/github-broker-gh` (`/dev/null` is no directory), on Windows
  `C:\Windows\github-broker-gh|refused` (`|` is in no Windows name). gh then stops
  with "failed to read configuration" before any request. A failed write never
  leaves an older token or another identity's token selected.

`hosts.yml` is also the token cache of every Hermes process of the profile: its
first line, a YAML comment gh ignores, records the token's expiry, the next mint
attempt and a revision of the plugin settings and the broker's `policy.json`
(`~/.hermes/github-broker/policy.json` of the OS account). Each call takes one lock
(`.lock` in the directory) across threads and processes, reads that state, mints if
needed and writes, so no process writes an older token over a newer one or over
the placeholder, and two processes never mint at once. On Windows a call waits about
ten seconds for the lock and then gets the refused path. Any change of
`policy.json` (a repository or `token.read` removed) makes the next call mint
again, and a refusal of the broker (every error but `transport-failed`) replaces a
still valid token with the placeholder at once; only `transport-failed` or a broker
that gives no answer keeps a still valid token until the next attempt. That stops
new `gh` calls from using the token; it does not revoke it. A token already issued,
or copied out of `hosts.yml`, stays valid at GitHub until it expires (about an hour)
unless you revoke it there (`DELETE /installation/token` with that token, or
suspend or uninstall the App).

On Windows the plugin runs a fixed PowerShell script (by absolute path under
`C:\Windows`, with a constructed environment) once per directory and process: it
refuses a reparse point and makes your account the owner and the only grantee of the
directory, inheritance cut; files written into it inherit that single rule. A
directory that cannot be set so is refused (refused path).

`git` is not affected: public repositories need no credential to fetch, and writes go
through the broker. A `gh` set up as git's credential helper (`gh auth setup-git`)
answers with the read-only token.

### Kanban PR acceptance

Hermes' kanban completion gate (`hermes_cli/kanban_pr_acceptance.py`) runs `gh api`
outside the agent's session, as the card's assignee profile, with `GH_TOKEN`,
`GITHUB_TOKEN` and `GH_CONFIG_DIR` taken from that profile's own `.env` and secret
sources. To make it read with the App token too, set in the profile's `.env`:

```sh
GH_CONFIG_DIR=<profile home>/github-broker-gh
```

and set no `GH_TOKEN` or `GITHUB_TOKEN` there (gh prefers them). The gate then reads
the same `hosts.yml`. Limits, not verified against a live App: the file is refreshed
only when a session of that profile starts a subprocess, so a gate that runs more than
an hour after the last one reads an expired token and fails with HTTP 401 (the gate
reports an authentication failure, it never falls back); and the gate's GraphQL query
reads the base branch's `branchProtectionRule`, which GitHub may refuse to an App
without `administration: read` (the token has none). The `.env` value also applies to
Hermes' own `gh` calls for that profile.
The gate reads the directory without the plugin's checks: before a session of the
profile first wrote it, or after you remove it, the directory names no token and
the gate's `gh` falls back to the keyring login, so let one session start a
subprocess first and do not delete `github-broker-gh` while it is configured there.

## Security notes

- The binding of identity to entrypoint (`github-claude.mts`, `github-codex.mts`,
  `github-qwen.mts`) selects a configured identity; it does not authenticate the
  caller. Any process running as the same OS account can run the broker, read
  the key and the receipt directory, and so act as any configured bot. Separate
  trust levels need separate OS accounts.
- `branch.push` hands its token to git only through a one-time grant tied to a
  nonce in git's environment. That stops a process that can only start the
  credential helper; it does not stop a same-account process that can write the
  receipt directory or read the git child's environment (see
  [broker/README.md](broker/README.md), "Residuals of `branch.push`").
- Repository content, policy and receipts are trusted local state; requests from
  the agent never widen the policy. Private repositories are refused.
- `token.read` is the only broker output with a secret: a read-only installation
  token of about an hour for the identity's policy repositories. It cannot write, but
  treat it and every authenticated read as sensitive even for public repositories:
  it reads what anonymous access cannot, such as Actions logs and artifacts, under
  the App's higher rate limit and in its name. The file is owner-only, so another OS
  account cannot read it; any process of the same account can, like the App key, and
  so can the agent: nothing stops a readable file from reaching the model (`cat`
  in a terminal is enough). Keep secrets out of logs and artifacts of the policy
  repositories, and revoke a token you believe was copied (see
  [Read access for gh](#read-access-for-gh)).
- The plugin passes no command-line arguments to the broker (the broker refuses
  any) and uses no shell. It starts Node by absolute path with a constructed
  environment, never the inherited one: nothing on POSIX, and `SystemRoot` and
  `WINDIR` (`C:\Windows`) on Windows, which Windows programs need. So no
  `NODE_OPTIONS`, loader, proxy, CA or TLS setting and no GitHub token reaches the
  process that reads the key. The broker needs no variable: it takes its home from the
  OS account, git from fixed paths, and builds every git child's environment itself.
- The broker runs in its own process group (Windows: process group, stopped with
  `taskkill /T /F`, whose exit status is checked; on failure the plugin kills the
  direct child and reports `teardown-incomplete`); on a timeout or an oversized
  answer the plugin stops it and every process it started. On Windows `taskkill /T`
  cannot reach a descendant whose parent already exited; such a process is reported,
  never waited for without bound, and its output is never parsed.

## Development

```sh
npm ci
npm run typecheck   # tsc --noEmit
npm test            # node --test with c8, 100 % lines, branches, functions and statements
python -m pip install pytest pytest-cov
python -m pytest    # 100 % line and branch coverage of __init__.py and plugin/
```

The plugin tests also run the real GitHub CLI (`gh` on `PATH`, as on GitHub's runners)
to show that it reads the published token and, without one, the placeholder, and
that the refused path stops it.

The Python end-to-end tests run the real broker with a synthetic OS account home.
The plugin forwards no `NODE_OPTIONS`, so each test sets `broker_dir` to its own
directory of test-only bootstrap entrypoints that replace `os.userInfo()` and then
start the real entrypoint; they need Node on `PATH` and are skipped without it.

## License

Apache License 2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE).
