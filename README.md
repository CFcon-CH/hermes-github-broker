# GitHub App Broker for Hermes

Give a Hermes profile a GitHub App identity instead of using the operator's GitHub login for brokered writes. The local broker checks policy, obtains short-lived installation credentials scoped to the requested repository and operation, and reads the target back before it reports a verified result. Optional GitHub CLI integration gives supported Hermes session subprocesses read-only access under the same App identity.

**Before installing:** This is a manual-install plugin, not an approved Hermes Market listing. It reads a GitHub App private key from disk and, when GitHub CLI integration is enabled, writes an installation token into a profile-local `hosts.yml`. A Hermes profile is **not** a separate OS security boundary: processes running under the same OS account can access that account's keys and tokens. See [Privacy and data flow](#privacy-and-data-flow) and [catalog readiness](docs/catalog-readiness.md).

## What it can do

| Task | Hermes tools |
| --- | --- |
| Resolve the configured bot identity without contacting GitHub | `github_identity` |
| Check a previously attempted write by operation ID | `github_verify` |
| Create, comment on, or update an issue | `github_issue_create`, `github_issue_comment`, `github_issue_update` |
| Push a branch or remove the head branch of a closed PR | `github_branch_push`, `github_branch_delete` |
| Create a release tag at a commit on the default branch | `github_tag_create` |
| Create, update, comment on, mark ready, or merge a pull request | `github_pr_create`, `github_pr_update`, `github_pr_comment`, `github_pr_ready`, `github_pr_merge` |
| Rerun or cancel a GitHub Actions run | `github_run_rerun`, `github_run_cancel` |

Every tool takes an `owner/name` repository slug. Targets must be allowlisted repositories on `github.com`: public by default, or private with `"private": true` in the repository's own policy entry, whatever its name (the explicit entry is the allowlist; there is no wildcard). A visibility mismatch in either direction is refused, and internal repositories are unsupported. There is no GitHub Enterprise support, force-pushing, Git tag push, workflow-file pushing, or auto-merge. Ready, merge and release-tag creation are separately enabled for each repository. A pending or unknown result is not an invitation to repeat a write: the plugin generates a fresh `operationId` for each write call. Keep the original ID and call `github_verify` instead. See the [broker reference](broker/README.md) for operation fields, preconditions, errors and receipt semantics.

Tools that ask for a commit ID accept full SHA-1 (40 lowercase hex characters)
or SHA-256 (64 lowercase hex characters) IDs. A branch push needs a checkout in
the same object format as the remote.

`github_tag_create` requires `tag.create` in the runtime's operations and
`"tag":{"pattern":"semver"}` on that repository. It creates only a lightweight
tag, never moves or deletes one, and does not use a checkout. A matching tag can
start a release workflow, so confirm the exact version and commit before calling.
See [release-tag creation](broker/README.md#release-tag-creation).

## Privacy and data flow

- **Network.** The broker sends HTTPS requests to `api.github.com` (REST and, for Ready, GraphQL) for App and installation checks, token minting, repository/target data, operation payloads and readback. It sends App JWTs and installation tokens to GitHub, not the PEM itself. Branch pushes and deletions use Git over HTTPS to `github.com`; a push uploads the required Git objects, including commit metadata and file contents. Optional session `gh` uses GitHub endpoints for the commands you run. The broker has no telemetry or usage-reporting service. GitHub retains the content and attribution of successful operations under its own policies.
- **Local reads and storage.** The broker reads `policy.json` and the selected RSA PEM from the OS account's `.hermes/github-broker/` tree, outside the plugin and independent of the Hermes profile location. The policy stores App, installation, repository and bot identifiers. The broker keeps write-ahead receipts and locks under `receipts/`: operation IDs, hashes, and target/verification metadata, not issue or PR bodies or tokens. Push reads the named checkout and its Git objects and uses temporary bare repositories in the private broker tree. A temporary one-use Git credential grant stores a nonce hash; the helper supplies the write token over a pipe. API operation tokens are not persisted by the broker.
- **Optional `gh` credentials.** With `read_token` on, the plugin may mint at local session subprocess startup, not only for commands named `gh`. It writes a read-only App installation token to `github-broker-gh/g-<id>/hosts.yml` under the Hermes profile home and sets `GH_CONFIG_DIR` for the child. The profile tree also holds `config.yml`, lock and state metadata (generation, expiry, retry time and revision hashes). A token usually lasts about an hour; the next eligible spawn can refresh near expiry. On a later resolver call, expired generations are scrubbed after a grace period, but their directories remain to avoid fallback to a personal login. Disabling or changing policy does not revoke an already issued token or erase a copy. Authenticated reads may include non-anonymous data such as Actions logs and artifacts, even on a public repository, or private repository content if opted in. Treat the token as readable by the agent as well as by other processes running as that OS account.
- **Execution.** The plugin starts a configured absolute Node executable without a shell or inherited GitHub tokens. The broker invokes system Git for branch operations; Git invokes the broker's credential helper, not the operator's helper or push hooks. On Windows, bounded system PowerShell calls check broker ACLs and provision/check `gh` generations; timeout cleanup can invoke `taskkill`. The plugin does not run a background service. A broker execution deadline defaults to five minutes; process-tree cleanup can add time. See [broker architecture](broker/ARCHITECTURE.md).
- **Login boundaries.** Brokered writes do not fall back to a PAT, OAuth login, `gh` or `GH_TOKEN`/`GITHUB_TOKEN`. Read-token redirection is only for local Hermes subprocesses with session context and applies to `github.com`; it does not cover other hosts, detached processes or Hermes' Kanban PR acceptance gate. Those paths may use the login they normally find. For supported commands with read-token mode enabled, an unusable token normally makes `gh` refuse to load its configuration rather than use the operator's login. This is protection against accidental login reuse, not sandboxing.

## Requirements

- Hermes Agent `1.0.4` or newer (the compatibility floor is the tested release, not a guarantee for all future versions). Read-token mode needs Hermes' `ctx.register_session_env` on the local session backend.
- Node.js `^22.18.0` or `>=23.6.0`; the shipped TypeScript runs directly with Node. No plugin Python packages or production npm install are required.
- For branch operations, system Git at an accepted fixed path: `/usr/bin/git` or `/usr/local/bin/git` on POSIX, or Git for Windows at the standard system install location. For optional read access, install GitHub CLI separately.
- A separately provisioned GitHub App and installation for each distinct bot identity, a protected local filesystem, and outbound HTTPS to GitHub. Use separate OS accounts for different trust levels.

## Set up a profile

1. **Create and install the App.** Install it on selected repositories only. Private repositories also require the policy opt-in. Grant what the enabled operations need: the full tool set uses Contents, Issues, Pull requests and Actions read/write; Checks and Commit statuses read-only; and GitHub's default Metadata read. Do not grant Workflows. Check the [operation permission table](broker/README.md) before enabling a subset. Record the App ID, client ID, bot login and numeric bot user ID, installation ID and numeric repository IDs. Generate an RSA PEM.
2. **Create the broker tree.** In the OS account home (not the Hermes profile), create `.hermes/github-broker/keys/` and `.hermes/github-broker/receipts/`; put the key in `keys/` under a flat filename such as `codex.pem`. On POSIX use `0700` for private directories and `0600` for the key and policy, with current-user ownership for the private tree, single-link files, and protected ancestors. On Windows use local, non-reparse paths. The OS account running the broker must be the owner of the private tree, `policy.json`, and the PEM. Use protected DACLs that grant access only to that account, SYSTEM and Administrators; the receipt directory must already exist. Protect the ancestor chain as well. The broker refuses unsafe permissions rather than repairing them.
3. **Write `policy.json` in the broker tree.** Start with the smallest allowlist you need. This is a field template: replace `<…>` values with your own; ID fields must be positive JSON integers (without quotes). `example-org/example-repo` is a placeholder, not a repository to test against.

   ```json
   {
     "version": 2,
     "enabled": true,
     "runtimes": {
       "codex": {
         "appId": "<app-id>",
         "clientId": "<app-client-id>",
         "botId": "<bot-user-id>",
         "botLogin": "<app-slug>[bot]",
         "installationId": "<installation-id>",
         "keyRef": "codex.pem",
         "operations": ["issue.comment"],
         "repositories": [{"slug": "example-org/example-repo", "id": "<repository-id>"}]
       }
     }
   }
   ```

4. **Install a reviewed revision and configure the intended profile.** Replace `<reviewed-commit-sha>` before running the install command. This is a repository install, not a catalog install.

   ```sh
   hermes plugins install CFcon-CH/hermes-github-broker --ref '<reviewed-commit-sha>' --enable
   hermes plugins config github-broker
   ```

   For the `issue.comment`-only policy above, set `read_token` to `false` (YAML boolean `read_token: false`) before selecting `identity: codex`, and set `node_path` to your absolute Node executable path. This keeps your usual `gh` behavior: the example policy does not permit minting a read token. The settings live under `plugins.entries.github-broker.settings` in the chosen profile:

   | Setting | Meaning |
   | --- | --- |
   | `identity` | `none` by default (tools refuse); select `claude`, `codex` or `qwen` to match a policy slot. Profiles sharing a slot act as the same bot. |
   | `node_path` | Required absolute local Node executable path. No `PATH` lookup. |
   | `broker_dir` | Optional trusted absolute directory holding the broker entrypoints. Leave empty to use the shipped broker. |
   | `timeout_seconds` | Broker execution deadline, 1–3600 seconds; defaults to 300. |
   | `checkout_roots` | Restrict branch-push checkouts to these absolute local roots; empty means no root restriction. Set this explicitly if the agent should only use selected checkouts. |
   | `read_token` | On by default with a configured identity. Set `false` to leave `gh` unchanged. See [Read access for gh](#read-access-for-gh) before enabling it. |

   `pr.merge` and `pr.ready` need both the corresponding operation and per-repository `merge.method` or `ready.workflowId`. Do not enable them by default. See the [policy and ACL reference](broker/README.md) for full details.
5. **Check the identity before any write.** Call `github_identity` on your configured repository to confirm the name and noreply email without reading the key or calling GitHub. If the profile will push, use that identity for both Git author and committer (or explicitly allow the relevant configured bot with `allowedAuthorBotIds`). Test any write only against a repository and target you control, with explicit authorization.

## Read access for gh

To enable App-backed `gh` reads for the example, first change the identity's version 2 policy to `"operations": ["issue.comment", "token.read"]`. Keep the Hermes profile home on a protected local path, then set `read_token: true` in the profile. The token covers all repositories in that identity's policy, including any opted-in private repositories, with Contents, Issues, Pull requests, Actions, Checks and Commit statuses read-only, plus Metadata. `token.read` is not a Hermes tool and no tool returns the token.

If policy denies minting, or the resolver cannot supply a usable token, it fails closed for supported session subprocesses: it points `GH_CONFIG_DIR` at a configuration that `gh` refuses to load, rather than falling back to your usual login. A transient transport failure can reuse a still-valid token from the same policy instead. Use `gh auth status` within the supported session without requesting token output; then check a read, such as `gh pr list`, on your own allowlisted repository. Setting `read_token: false` leaves the ordinary `gh` login unchanged. Don't remove a published generation while a child might still use it: a missing `GH_CONFIG_DIR` directory may let `gh` fall back to the operator's keyring.

## Troubleshooting

| What you see | What to check |
| --- | --- |
| Tools missing | Check that the plugin is enabled in the active profile and Hermes meets the version floor. Restart the relevant session after setup. |
| `identity-not-configured`, `invalid-settings`, `broker-unavailable` | Select the policy's slot and check `node_path` and any `broker_dir` override. Ensure Node meets the version requirement. |
| `policy-disabled`, `policy-invalid`, `auth-refused` | Check the enabled policy, exact public slug and repository ID, installed App/operation permissions, and filesystem ownership/ACLs. Don't share the PEM or raw policy in a support report. |
| `target-refused` for push, delete, Ready or merge | Check the exact commit SHA and target, the relevant per-repository opt-in, and operation preconditions in the broker reference. GitHub rules still govern remote writes. |
| `outcome-unknown`, `broker-timeout`, `verification-failed` | Keep the operation ID and check it with `github_verify`. Do not repeat an unresolved write or delete the receipt or lock to make it retry. |
| `http-422-refs-unreadable` on `pr.create` | Check access to both branch refs. On private repositories the broker requests `Contents: read` in addition to `Pull requests: write` for creation. Other recognized GitHub validation codes appear as fixed `http-422-*` causes; an unrecognized response stays `http-422`. No provider text is returned. |
| Private `pr.merge` or `branch.delete` refuses before mutation | Check that the GitHub App installation grants `Pull requests: read` as well as `Contents: write`. Claude also needs `Checks: read` and `Actions: read` for merge admission. No added scope goes to the Git credential helper. See the [endpoint permission audit](broker/PERMISSIONS.md). |
| `invalid-request` with `reason: checkout-not-allowed` and no `operationId` | The plugin did not start the broker. Check the existing local checkout path and the profile's configured `checkout_roots`. Do not relax the roots or retry a write without authorization. |
| `gh` cannot load configuration | If App reads are intended, check that `token.read` is allowed, the profile path is protected, and the process was started in a supported session. Do not copy the token out of `hosts.yml` or point a long-lived process at one generation. If you intentionally want normal `gh` behavior, disable `read_token`. |

## Development and license

For local tests, install Git and GitHub CLI (`gh`) and make both available on `PATH`, in addition to the Node and Python prerequisites in [CI](.github/workflows/ci.yml). Run `npm ci`, `npm run typecheck`, `npm run test:node` and `python -m pytest`. `npm test` applies the Node coverage gate on Linux. The suite uses synthetic credentials and fixture transports; it does not establish a live App binding.

Apache License 2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE) for attribution.
