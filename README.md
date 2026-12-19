# Semantic GitHub Actions

Semantic reviews pull requests on your GitHub-hosted runner. The workflow runs setup, review, and publishing in separate jobs so a compromised review update cannot write to the repository, publish GitHub checks, or edit the pull request on its own:

- `TrySemantic/setup@a7b605970288be74021a5872c302ce350dd4c47e` runs in an isolated setup job with only `id-token: write` and no repository permissions or repository token. It checks the fork guard and PR checkbox, authenticates with GitHub OIDC, charges the workspace credit cost for the requested tier, and encrypts the short-lived OpenRouter session as an artifact with a fresh per-run AES-256-GCM key. The setup job cannot check out or read repository contents while unfenced, and the OpenRouter key is never exposed in job outputs or logs.
- `TrySemantic/review@v1` runs in the read-only review job after setup. The job has `contents: read`, `checks: read`, and `actions: read` only, with no `id-token` and no write token. It downloads the encrypted session artifact and the ephemeral decrypt key from setup, checks out the PR, runs Fence, then the mutable review step decrypts the session inside Fence, downloads the checksum-verified runtime inside Fence, runs the review, and uploads the encrypted bundle plus review metadata as artifacts.
- `TrySemantic/setup/publish@a7b605970288be74021a5872c302ce350dd4c47e` runs in a separate publish job with only `actions: read`, `checks: write`, and `pull-requests: write`. It downloads the metadata artifact, checks it against the pull request event and commit SHAs, and publishes the Semantic check run and `Review with Semantic` link.

The setup and publisher actions are pinned static commits. `TrySemantic/review@v1` and its runtime release are updated by Semantic releases so review behavior and models can improve without editing your workflow.

Setup has no repository token or checkout; the review job receives an ephemeral decrypt key for the encrypted setup artifact only after setup succeeds. The OpenRouter key stays encrypted at rest in the setup artifact and is only decrypted by the review action inside Fence.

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
  setup:
    if: "${{ github.event.pull_request.head.repo.full_name == github.repository }}"
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      id-token: write
    outputs:
      review_enabled: ${{ steps.semantic_setup.outputs.review_enabled }}
      retention_days: ${{ steps.semantic_setup.outputs.retention_days }}
      session_key: ${{ steps.semantic_setup.outputs.session_key }}
      session_artifact_id: ${{ steps.semantic_setup.outputs.session_artifact_id }}
    steps:
      - id: semantic_setup
        uses: TrySemantic/setup@a7b605970288be74021a5872c302ce350dd4c47e
        with:
          tier: balanced

  review:
    needs: setup
    if: "${{ needs.setup.result == 'success' && needs.setup.outputs.review_enabled == 'true' }}"
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      contents: read
      checks: read
      actions: read
    env:
      SEMANTIC_ARTIFACT_RETENTION_DAYS: ${{ needs.setup.outputs.retention_days }}
      SEMANTIC_SESSION_KEY: ${{ needs.setup.outputs.session_key }}
    outputs:
      artifact_id: ${{ steps.semantic_review.outputs.artifact_id }}
      metadata_artifact_id: ${{ steps.semantic_review.outputs.metadata_artifact_id }}
    steps:
      - name: Download encrypted Semantic session
        uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4
        with:
          artifact-ids: ${{ needs.setup.outputs.session_artifact_id }}
          path: ${{ runner.temp }}/semantic-session
          merge-multiple: true
          github-token: ${{ github.token }}

      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4
        with:
          fetch-depth: 0
          persist-credentials: false

      - uses: openai/fence@5535fc9f7c81384d308ffe32b83501f1d3d29b5c # v0.17.0
        with:
          mode: block
          allow_github_artifacts: true
          allowlist: |
            openrouter.ai
            github.com
            objects.githubusercontent.com
            release-assets.githubusercontent.com

      - id: semantic_review
        uses: TrySemantic/review@v1

  publish:
    needs: [setup, review]
    if: "${{ needs.setup.outputs.review_enabled == 'true' && needs.review.result == 'success' && needs.review.outputs.artifact_id != '' && needs.review.outputs.metadata_artifact_id != '' }}"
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
        uses: TrySemantic/setup/publish@a7b605970288be74021a5872c302ce350dd4c47e
        with:
          metadata-path: ${{ runner.temp }}/semantic-metadata/check-run-meta.json
          artifact-id: ${{ needs.review.outputs.artifact_id }}
```

The jobs use separate least-privilege tokens. Only the isolated setup job receives `id-token: write`; the review job has read-only repository/check/actions access with no `id-token`; only the publish job receives `checks: write` and `pull-requests: write`.

Update existing installations to this three-job workflow. The two-job workflow ran setup inside the review job and is no longer compatible with the isolated setup action, review action, and publish action contract.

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

Setup runs in its own job with `id-token: write` only, no `GITHUB_TOKEN`, and no checkout. It always talks to `https://trysemantic.dev`, so there is no app-origin input to configure or misconfigure. It exchanges the GitHub OIDC token for a capped OpenRouter key that expires after one hour, records the workspace credit charge, and writes the encrypted session envelope to `$RUNNER_TEMP/semantic/session.json.enc` with directory mode `0700` and file mode `0600`. The job outputs `review_enabled`, `retention_days`, the ephemeral `session_key` decrypting that artifact, and `session_artifact_id`; the OpenRouter key is not exposed in job outputs or logs. The encrypted session artifact is retained for one day so the review job can download it.

`TrySemantic/review@v1` takes no inputs. It downloads the encrypted session artifact and reads `SEMANTIC_SESSION_KEY`, decrypts the session to a private `0600` file `$RUNNER_TEMP/semantic/session.json` inside its review step after Fence is active, runs the review in the checked-out repository, and uploads the encrypted bundle and metadata artifacts. It does not receive `id-token` or a GitHub token with write permissions.

The publish action accepts the metadata path and bundle artifact ID from the workflow. It validates the metadata schema, repository, pull request number, head and base commit SHAs, workflow run, artifact name, and artifact expiry before publishing. A compromised review release cannot direct a check run or PR link to another repository, pull request, or commit.

Every review charges a flat workspace credit amount at setup time: `fast` costs 1 credit, `balanced` costs 3 credits, and `deep` costs 12 credits.

Anthropic BYOK is configured per organization in Semantic control panel organization settings, never in repository workflow files. When an organization has a connected key, the control plane registers it during each run's OIDC exchange as a workspace-scoped OpenRouter BYOK credential restricted to that run key, so all model traffic still runs through OpenRouter and flat Semantic credits are still charged. OpenRouter applies its standard BYOK platform fee (5% of model list cost) to BYOK traffic.

## How the controls work

The workflow owns the security boundary:

1. The isolated setup job runs only when the pull request head repository matches the base repository. It has only `id-token: write`, no repository permissions, no repository token, and no checkout, so the pinned `TrySemantic/setup` action cannot read repository contents while unfenced. Setup parses the PR checkbox, exchanges GitHub OIDC for the capped OpenRouter key, encrypts the session with a fresh per-run AES-256-GCM key, uploads the encrypted session artifact, and outputs only gate metadata plus the ephemeral decrypt key and artifact ID. No repository code runs before setup completes.
2. The review job starts only when setup succeeds and outputs `review_enabled == 'true'`. It has `contents: read`, `checks: read`, and `actions: read` only, with no `id-token`, no write token, and no `GITHUB_TOKEN` environment variable. It downloads the encrypted session artifact using pinned `actions/download-artifact`, then runs pinned checkout with `fetch-depth: 0` and `persist-credentials: false`.
3. `openai/fence` locks down the review runner before mutable Semantic review code executes. In block mode Fence disables outbound traffic, sudo, and Docker, and allows only OpenRouter, the GitHub runtime release hosts, GitHub's default compatibility hosts, and GitHub artifact endpoints through `allow_github_artifacts: true`. The OIDC token endpoint, `trysemantic.dev`, and the GitHub API are not reachable by review code while Fence is active, so the mutable review step cannot mint another key, call the control plane, or use the read-only GitHub token to contact GitHub.
4. `TrySemantic/review@v1` checks the encrypted session artifact, downloads the runtime release asset, verifies its SHA-256, then decrypts the session inside the review step (after Fence is active), runs directly on the ephemeral runner, and uploads the encrypted bundle and review metadata artifacts. The job token is read-only, so it cannot push commits, create checks, or edit the PR description. Fence is applied before any mutable review-controlled code runs.
5. The publish job starts only after setup enabled review and review succeeds with non-empty artifact IDs. The pinned publisher validates the downloaded metadata and artifact against the workflow run and PR event, then uses its narrow write token to create the Semantic check run and append or update the `Review with Semantic` link at the bottom of the PR description.

Because there is no Docker dependency, review code executes as the runner user and can write to the ephemeral workspace. It does not use a privileged Docker socket. The runner is discarded after the job.

Fence v0.17.0 supports GitHub-hosted Ubuntu 24.04/26.04/`ubuntu-latest` x64 runners on Azure and AWS. It verifies its firewall is active and fails closed on unsupported runners. If you use self-hosted runners or another platform, replace Fence with your own network-isolation control while keeping setup isolated with only `id-token: write` and no repository access, running review only after isolation is active, and keeping publishing in a separate write job.

The residual access a compromised review release still has is the access a review needs: it can read the checked-out source, read the decrypted session file and decrypt key on its runner, call OpenRouter with the one-hour capped key, write to the ephemeral runner, and upload artifacts (the deliberate egress channel). It cannot publish checks or PR description updates, push repository commits, mint new keys, call `trysemantic.dev`, or reach the GitHub API because Fence blocks those hosts before review code runs. The setup and publisher actions are pinned to immutable commits, and setup runs in a separate job without repository access before review starts.

For stronger supply-chain control, pin `TrySemantic/review`, `actions/checkout`, `actions/download-artifact`, `openai/fence`, and the `TrySemantic/setup` commit to full commit SHAs you have reviewed. `TrySemantic/review@v1` is a mutable tag by design for review updates; the runtime is published as an immutable release asset and its SHA-256 is embedded in the published review action. The setup and publisher commits already pin every other Semantic-owned action used by the workflow.
