# Semantic GitHub Actions

Semantic reviews pull requests on your GitHub-hosted runner. The workflow runs review and publishing in separate jobs so a compromised review update cannot write to the repository, publish GitHub checks, or edit the pull request on its own:

- `TrySemantic/setup@42daca3eb231fb881fc9b187d7b01eed9c998ff0` runs as the first step of the review job, before checkout. It checks the fork guard and PR checkbox, looks for an existing review on the head commit, authenticates with GitHub OIDC, charges the workspace credit cost for the requested tier, and writes the short-lived OpenRouter session to a `0600` file under `$RUNNER_TEMP/semantic` on the same ephemeral runner.
- `TrySemantic/review@v1` runs later in that job, after checkout and Fence. The job has `contents: read`, `checks: read`, and `id-token: write` only. It downloads the checksum-verified runtime inside Fence, runs the review, and uploads the encrypted bundle plus review metadata as artifacts. It receives no GitHub write permission.
- `TrySemantic/setup/publish@42daca3eb231fb881fc9b187d7b01eed9c998ff0` runs in a separate publish job with only `actions: read`, `checks: write`, and `pull-requests: write`. It downloads the metadata artifact, checks it against the pull request event and commit SHAs, and publishes the Semantic check run and `Review with Semantic` link.

The setup and publisher actions are pinned static commits. `TrySemantic/review@v1` and its runtime release are updated by Semantic releases so review behavior and models can improve without editing your workflow.

Setup and review share the review job because GitHub suppresses job outputs that contain masked secrets. The job still uses least privilege: setup runs before checkout, the mutable review step runs only after Fence is active, and a separate job with write access handles publishing.

## Quick start

Copy `examples/semantic.yml` to `.github/workflows/semantic.yml`:

```yaml
name: Semantic

on:
  pull_request:
    types: [opened, synchronize, reopened, edited]

permissions: {}

concurrency:
  group: semantic-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

jobs:
  review:
    if: "${{ github.event.pull_request.head.repo.full_name == github.repository }}"
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      contents: read
      checks: read
      id-token: write
    outputs:
      artifact_id: ${{ steps.semantic_review.outputs.artifact_id }}
      metadata_artifact_id: ${{ steps.semantic_review.outputs.metadata_artifact_id }}
    steps:
      - id: semantic_setup
        uses: TrySemantic/setup@42daca3eb231fb881fc9b187d7b01eed9c998ff0
        with:
          tier: balanced

      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4
        if: "${{ steps.semantic_setup.outputs.review_enabled == 'true' }}"
        with:
          fetch-depth: 0
          persist-credentials: false

      - uses: openai/fence@5535fc9f7c81384d308ffe32b83501f1d3d29b5c # v0.17.0
        if: "${{ steps.semantic_setup.outputs.review_enabled == 'true' }}"
        with:
          mode: block
          allow_github_artifacts: true
          allowlist: |
            openrouter.ai
            github.com
            objects.githubusercontent.com
            release-assets.githubusercontent.com

      - id: semantic_review
        if: "${{ steps.semantic_setup.outputs.review_enabled == 'true' }}"
        uses: TrySemantic/review@v1

  publish:
    needs: review
    if: "${{ needs.review.result == 'success' && needs.review.outputs.artifact_id != '' && needs.review.outputs.metadata_artifact_id != '' }}"
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      actions: read
      checks: write
      pull-requests: write
    steps:
      - name: Download unpublished review metadata
        uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4
        with:
          artifact-ids: ${{ needs.review.outputs.metadata_artifact_id }}
          path: ${{ runner.temp }}/semantic-metadata
          merge-multiple: true
          github-token: ${{ github.token }}

      - name: Publish Semantic check run and PR link
        uses: TrySemantic/setup/publish@42daca3eb231fb881fc9b187d7b01eed9c998ff0
        with:
          metadata-path: ${{ runner.temp }}/semantic-metadata/check-run-meta.json
          artifact-id: ${{ needs.review.outputs.artifact_id }}
```

The jobs use separate least-privilege tokens. Only the review job receives `id-token: write`, and only the publish job receives `checks: write` and `pull-requests: write`.

Update existing installations to this two-job workflow. The previous single-job workflow let `TrySemantic/review@v1` publish with the repository token and is no longer compatible with the split review and publish actions.

## Choosing which pull requests get reviewed

Add this line to your pull request template:

```markdown
- [x] Enable Semantic reviews for this PR
```

An unchecked box (`- [ ] Enable Semantic reviews for this PR`) disables Semantic for that PR. Setup exits before minting a session, so no credits are charged and the checkout, Fence, and review steps are skipped. If the line is missing, reviews stay enabled for existing repositories. Editing a PR description to move the checkbox from unchecked to checked starts a review for the current snapshot if that snapshot has not been reviewed yet. Editing the description while reviews stay enabled does not start another review.

The checkbox parser only reads real list lines at the start of a line with up to three leading spaces. It ignores matching text inside fenced code blocks, indented code, block quotes, and HTML comments. Pull requests whose head repository differs from the base repository are skipped by both the workflow job guard and the pinned setup action. Set `GITHUB_EVENT_PATH` only from GitHub's event payload; do not pass a custom body to the workflow.

## Inputs and behavior

`TrySemantic/setup@<pinned commit>` accepts only:

- `tier`: `fast`, `balanced`, or `deep` (default `balanced`). This is the only place tier is configured.
- `fail-on`: optional `high` or `medium` severity that should fail the workflow.
- `retention-days`: artifact retention from 1 to 90 days (default 14).

Setup always talks to `https://trysemantic.dev`, so there is no app-origin input to configure or misconfigure. It exchanges the GitHub OIDC token for a capped OpenRouter key that expires after one hour, records the workspace credit charge, and writes the session JSON to `$RUNNER_TEMP/semantic/session.json` with directory mode `0700` and file mode `0600`. Only `review_enabled` and `retention_days` are exposed as step outputs. The session is not printed, returned as a job output, or uploaded as an artifact.

`TrySemantic/review@v1` takes no inputs. It reads the session file from `SEMANTIC_SESSION_FILE`, runs the review in the checked-out repository, and uploads the encrypted bundle and metadata artifacts. It does not receive a GitHub token with write permissions.

The publish action accepts the metadata path and bundle artifact ID from the workflow. It validates the metadata schema, repository, pull request number, head and base commit SHAs, workflow run, artifact name, and artifact expiry before publishing. A compromised review release cannot direct a check run or PR link to another repository, pull request, or commit.

Every review charges a flat workspace credit amount at setup time: `fast` costs 1 credit, `balanced` costs 3 credits, and `deep` costs 12 credits.

Anthropic BYOK is configured per organization in Semantic control panel organization settings, never in repository workflow files. When an organization has a connected key, the control plane registers it during each run's OIDC exchange as a workspace-scoped OpenRouter BYOK credential restricted to that run key, so all model traffic still runs through OpenRouter and flat Semantic credits are still charged. OpenRouter applies its standard BYOK platform fee (5% of model list cost) to BYOK traffic.

## How the controls work

The workflow owns the security boundary:

1. The review job runs only when the pull request head repository matches the base repository. Its first step is the pinned `TrySemantic/setup` action, before checkout. Setup parses the PR checkbox, checks for an existing Semantic check run on the head commit, exchanges GitHub OIDC for the capped OpenRouter key, and writes the session file. No repository code runs before setup completes, and setup exposes only non-secret gate values.
2. Checkout and the remaining review steps run only when setup outputs `review_enabled == 'true'`. The job has `contents: read`, `checks: read`, and `id-token: write` only. Checkout fetches the PR head with `fetch-depth: 0` and `persist-credentials: false`.
3. `openai/fence` locks down the runner before Semantic review code executes. In block mode Fence disables outbound traffic, sudo, and Docker, and allows only OpenRouter, the GitHub runtime release hosts, GitHub's default compatibility hosts, and GitHub artifact endpoints through `allow_github_artifacts: true`. The OIDC token endpoint and `trysemantic.dev` are not allowlisted while Fence is active, so the mutable review step cannot mint another key or call the control plane.
4. `TrySemantic/review@v1` downloads the runtime release asset, verifies its SHA-256, runs directly on the ephemeral runner, and uploads the encrypted bundle and review metadata artifacts. The job token is read-only, so it cannot push commits, create checks, or edit the PR description. Fence is applied before any review-controlled code runs.
5. The publish job starts only after review succeeds with non-empty artifact IDs. The pinned publisher validates the downloaded metadata and artifact against the workflow run and PR event, then uses its narrow write token to create the Semantic check run and append or update the `Review with Semantic` link at the bottom of the PR description.

Because there is no Docker dependency, review code executes as the runner user and can write to the ephemeral workspace. It does not use a privileged Docker socket. The runner is discarded after the job.

Fence v0.17.0 supports GitHub-hosted Ubuntu 24.04/26.04/`ubuntu-latest` x64 runners on Azure and AWS. It verifies its firewall is active and fails closed on unsupported runners. If you use self-hosted runners or another platform, replace Fence with your own network-isolation control while keeping the pinned setup first, running review only after isolation is active, and keeping publishing in a separate write job.

The residual access a compromised review release still has is the access a review needs: it can read the checked-out source, read the session file it needs to run, call OpenRouter with the one-hour capped key, write to the ephemeral runner, and upload artifacts (the deliberate egress channel). It cannot publish checks or PR description updates, push repository commits, mint new keys, or call `trysemantic.dev` because Fence blocks those hosts before review code runs. The setup and publisher actions are pinned to immutable commits, so a review release update cannot change their behavior.

For stronger supply-chain control, pin `TrySemantic/review`, `actions/checkout`, `actions/download-artifact`, `openai/fence`, and the `TrySemantic/setup` commit to full commit SHAs you have reviewed. `TrySemantic/review@v1` is a mutable tag by design for review updates; the runtime is published as an immutable release asset and its SHA-256 is embedded in the published review action. The setup and publisher commits already pin every other Semantic-owned action used by the workflow.
