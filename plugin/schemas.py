"""Tool schemas: one tool per broker operation, built from the broker contract fields."""

REPOSITORY = {
    'type': 'string',
    # The broker's slug(): neither part starts with a dot.
    'pattern': '^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$',
    'description': 'Allowlisted github.com repository as owner/name. Private repositories require policy opt-in.',
}
NUMBER = {'type': 'integer', 'minimum': 1}
SHA = {'type': 'string', 'pattern': '^(?:[0-9a-f]{40}|[0-9a-f]{64})$'}
# The broker's refName(): a letter or digit first; no HEAD, "..", "//", "/.", ".lock" component or
# trailing "/" or "."; at most 200 characters. Lookaheads only, no lookbehind, for any ECMA-262 validator.
BRANCH = {
    'type': 'string',
    'minLength': 1,
    'maxLength': 200,
    'pattern': r'^(?!HEAD$)(?!.*(?:\.\.|//|/\.|\.lock(?:/|$)))[A-Za-z0-9](?:[A-Za-z0-9._/-]*[A-Za-z0-9_-])?$',
    'description': 'Plain branch name of the same repository (no owner prefix, refs/ prefix or "..").',
}
# The broker limits a body to 32 KiB of UTF-8. JSON Schema's maxLength counts characters only, so it
# is the looser bound here; the runner enforces the byte limit before the broker starts.
MAX_BODY_BYTES = 32768
TEXT = {'type': 'string', 'maxLength': MAX_BODY_BYTES, 'description': 'Markdown body, at most 32 KiB of UTF-8.'}
CORE_NUMBER = r'(?:0|[1-9][0-9]*)'
PRERELEASE_ID = rf'(?:{CORE_NUMBER}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)'
TAG = {
    'type': 'string',
    'maxLength': 200,
    'pattern': rf'^v{CORE_NUMBER}\.{CORE_NUMBER}\.{CORE_NUMBER}(?:-{PRERELEASE_ID}(?:\.{PRERELEASE_ID})*)?(?![\s\S])',
    'description': 'Release tag: vMAJOR.MINOR.PATCH with optional SemVer pre-release and no build metadata.',
}

FIELDS = {
    'title': {'type': 'string', 'minLength': 1, 'maxLength': 256, 'description': 'Title, at most 256 characters.'},
    'body': TEXT,
    'labels': {
        'type': 'array',
        'minItems': 1,
        'maxItems': 20,
        'uniqueItems': True,
        'items': {'type': 'string', 'minLength': 1, 'maxLength': 50},
        'description': '1 to 20 unique label names without commas, matching the stored case.',
    },
    'issueNumber': {**NUMBER, 'description': 'Issue number in the repository.'},
    'prNumber': {**NUMBER, 'description': 'Pull request number in the repository.'},
    'runId': {**NUMBER, 'description': 'GitHub Actions workflow run ID.'},
    'state': {'type': 'string', 'enum': ['open', 'closed']},
    'stateReason': {'type': 'string', 'enum': ['completed', 'not_planned', 'reopened']},
    'branch': BRANCH,
    'tag': TAG,
    'head': {**BRANCH, 'description': 'Head branch of the pull request, in the same repository.'},
    'base': {**BRANCH, 'description': 'Base branch of the pull request.'},
    'sha': {**SHA, 'description': 'Full Git commit ID: 40 (SHA-1) or 64 (SHA-256) lowercase hex characters.'},
    'draft': {'type': 'boolean'},
    'failedOnly': {'type': 'boolean', 'description': 'Rerun only the failed jobs.'},
    'operationId': {
        'type': 'string',
        # The broker's UUID: RFC 4122 versions 1 to 5 and variant 10xx.
        'pattern': '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$',
        'description': 'operationId of the earlier write, as its receipt reported it.',
    },
    'checkout': {
        'type': 'string',
        'minLength': 1,
        'description': 'Absolute path of the local git checkout that holds the commit.',
    },
}

# tool name: (broker operation, required fields, optional fields, description)
TOOLS = {
    'github_identity': ('identity', (), (), 'Return the bot name and noreply email this profile commits as. '
                        'Use them with git -c user.name=<name> -c user.email=<email> commit.'),
    'github_verify': ('verify', ('operationId',), (), 'Read back the exact target of an earlier write by its '
                      'operationId. Use it after an outcome-unknown or verification-failed result.'),
    'github_issue_create': ('issue.create', ('title',), ('body', 'labels'), 'Create an issue as the bot.'),
    'github_issue_comment': ('issue.comment', ('issueNumber', 'body'), (), 'Comment on an issue as the bot.'),
    'github_issue_update': ('issue.update', ('issueNumber',), ('title', 'body', 'state', 'stateReason'),
                            'Change the title, body or state of an issue. Give at least one field.'),
    'github_branch_push': ('branch.push', ('checkout', 'branch', 'sha'), (),
                           'Fast-forward push one commit of a local checkout to a non-default branch. Every new '
                           'commit must be authored and committed by an allowed bot and must not touch '
                           '.github/workflows.'),
    'github_pr_create': ('pr.create', ('head', 'base', 'title'), ('body', 'draft', 'labels'),
                         'Open a pull request from a branch of the same repository.'),
    'github_pr_update': ('pr.update', ('prNumber',), ('title', 'body', 'state', 'base'),
                         'Change the title, body, state or base of a pull request. Give at least one field.'),
    'github_pr_comment': ('pr.comment', ('prNumber', 'body'), (), 'Comment on a pull request as the bot.'),
    'github_pr_ready': ('pr.ready', ('prNumber', 'sha'), (), 'Mark a draft pull request ready for review at the '
                        'given head SHA once its configured workflow and checks are green.'),
    'github_pr_merge': ('pr.merge', ('prNumber', 'sha'), (), 'Merge a pull request at the given head SHA with '
                        "the repository's configured merge method. Branch rules still apply."),
    'github_run_rerun': ('run.rerun', ('runId',), ('failedOnly',), 'Rerun a completed workflow run.'),
    'github_run_cancel': ('run.cancel', ('runId',), (), 'Cancel a workflow run that is still running.'),
    'github_branch_delete': ('branch.delete', ('branch', 'sha', 'prNumber'), (),
                             'Delete the head branch of a closed pull request, at its current head SHA.'),
    'github_tag_create': ('tag.create', ('tag', 'sha'), (),
                          'Create a lightweight release tag at a commit reachable from the default branch. '
                          'Requires explicit policy opt-in and can trigger a release workflow.'),
}

INTRO = 'GitHub App broker: acts as this profile\'s bot on one allowlisted repository. '


def schema(name: str) -> dict:
    """The function schema of one tool, in the shape ctx.register_tool expects."""
    _operation, required, optional, description = TOOLS[name]
    names = ('repository', *required, *optional)
    properties = {key: REPOSITORY if key == 'repository' else FIELDS[key] for key in names}
    return {
        'name': name,
        'description': INTRO + description,
        'parameters': {
            'type': 'object',
            'properties': properties,
            'required': ['repository', *required],
            'additionalProperties': False,
        },
    }
