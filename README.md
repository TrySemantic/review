# Semantic GitHub Actions

Semantic reviews pull requests directly on your GitHub-hosted runner. Two small actions split setup from review:

- `TrySemantic/setup@v1` authenticates with GitHub OIDC, charges the workspace credit cost for the requested tier, downloads a checksum-verified Semantic runtime, and writes a private session file for the rest of the job.
- `TrySemantic/review@v1` runs the review, uploads the encrypted artifact, publishes the Semantic check run, and appends or updates the `Review with Semantic` link at the bottom of the PR description.

Both actions are controlled by your workflow. Setup runs before checkout, Fence blocks network egress before any review code runs, and the review action takes no inputs.

## Quick start

Copy `examples/semantic.yml` to `.github/workflows/semantic.yml`:

```yaml
name: Semantic

on:
  pull_request:
    types: [opened, synchronize, reopened, edited]

permissions:
  contents: read
  checks: write
  pull-requests: write
  id-token: write

concurrency:
  group: semantic-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

jobs:
  review:
    if: "${{ !contains(github.event.pull_request.body || '', '- [ ] Enable Semantic reviews for this PR') }}"
    runs-on: ubuntu-latest
    steps:
      - id: semantic_setup
        uses: TrySemantic/setup@v1
        with:
          tier: balanced

      - if: steps.semantic_setup.outputs.review_enabled != 'false'
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4
        with:
          fetch-depth: 0
          persist-credentials: false

      - if: steps.semantic_setup.outputs.review_enabled != 'false'
        uses: openai/fence@5535fc9f7c81384d308ffe32b83501f1d3d29b5c # v0.17.0
        with:
          mode: block
          allow_github_artifacts: true
          allowlist: |
            openrouter.ai

      - if: steps.semantic_setup.outputs.review_enabled != 'false'
        uses: TrySemantic/review@v1
```

The workflow needs `id-token: write` for OIDC, `contents: read` for checkout, `checks: write` to publish the check run, and `pull-requests: write` to add the review link to the PR description.

## Choosing which pull requests get reviewed

Add this line to your pull request template:

```markdown
- [x] Enable Semantic reviews for this PR
```

An unchecked box (`- [ ] Enable Semantic reviews for this PR`) disables Semantic for that PR, and the workflow job is skipped before setup charges credits. If the line is missing, reviews stay enabled for existing repositories. Editing a PR description to move the checkbox from unchecked to checked starts a review for the current snapshot if that snapshot has not been reviewed yet. Editing the description while reviews stay enabled does not start another review.

## Inputs and behavior

`TrySemantic/setup@v1` accepts only:

- `tier`: `fast`, `balanced`, or `deep` (default `balanced`). This is the only place tier is configured.
- `fail-on`: optional `high` or `medium` severity that should fail the workflow.
- `retention-days`: artifact retention from 1 to 90 days (default 14).

Setup always talks to `https://trysemantic.dev`, so there is no app-origin input to configure or misconfigure. It exchanges the GitHub OIDC token for a capped OpenRouter key that expires after one hour, records the workspace credit charge, and exposes the session to later steps through the runner environment and a `0600` session file under `$RUNNER_TEMP/semantic`.

`TrySemantic/review@v1` takes no inputs. It reads the session created by setup, runs the review in the checked-out repository, uploads the encrypted bundle with `actions/upload-artifact`, and publishes the check run and PR link with the repository-scoped `github.token`.

Every review charges a flat workspace credit amount at setup time: `fast` costs 1 credit, `balanced` costs 3 credits, and `deep` costs 12 credits.

Anthropic BYOK is configured per organization in Semantic control panel organization settings, never in repository workflow files. When an organization has a connected key, the control plane registers it during each run's OIDC exchange as a workspace-scoped OpenRouter BYOK credential restricted to that run key, so all model traffic still runs through OpenRouter and flat Semantic credits are still charged. OpenRouter applies its standard BYOK platform fee (5% of model list cost) to BYOK traffic.

## How the controls work

The workflow owns the security boundary:

1. `TrySemantic/setup@v1` runs first. It downloads the runtime release asset and validates its SHA-256, authenticates with GitHub OIDC, obtains the capped one-hour OpenRouter key, and prepares the session before any repository code is checked out.
2. `actions/checkout` checks out the PR head with `fetch-depth: 0` and `persist-credentials: false`.
3. `openai/fence` locks down the runner before Semantic review code executes. Fence blocks outbound traffic by default, disables sudo and Docker, and only permits the built-in GitHub endpoints plus the allowlisted OpenRouter API. `allow_github_artifacts: true` permits artifact upload through GitHub's artifact channel.
4. `TrySemantic/review@v1` has no inputs and no ability to change setup or Fence. It runs directly on the ephemeral runner (no container image pull), can read the workspace, writes only temporary review artifacts, and receives only the short-lived OpenRouter key from the session file. The publish step uses the repository's `github.token` to create the check run and update the PR description.

Because there is no Docker dependency, review code executes as the runner user and can write to the ephemeral workspace. It does not use a privileged Docker socket. The runner is discarded after the job.

Fence v0.17.0 supports GitHub-hosted Ubuntu 24.04/26.04/`ubuntu-latest` x64 runners on Azure and AWS. It verifies its firewall is active and fails closed on unsupported runners. If you use self-hosted runners or another platform, replace Fence with your own network-isolation control while keeping setup first and review last.

The residual access a compromised review release still has is the access a review needs: it can read the checked-out source, call OpenRouter with the one-hour capped key, write to the ephemeral runner, and publish checks/PR description updates with the workflow token. It cannot reach arbitrary hosts, call `trysemantic.dev`, mint new keys, or push repository commits because the workflow grants `contents: read`.

For stronger supply-chain control, pin `TrySemantic/setup`, `TrySemantic/review`, `actions/checkout`, and `openai/fence` to full commit SHAs you have reviewed instead of tags. Tags such as `v1` are updated by Semantic's release workflow; the runtime itself is published as an immutable release asset and its SHA-256 is embedded in the published setup action.
