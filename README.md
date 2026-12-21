# Semantic GitHub Actions

Semantic reviews pull requests on your GitHub-hosted runner. Your repository needs one workflow file with three visible steps: check out the pull request, enable Fence, and run the single `TrySemantic/review@v1` action. Review behavior and model updates ship in a private, server-gated runtime bundle, so the workflow file stays small.

- `.github/workflows/semantic.yml` starts with a `semantic-review-workflow-version` marker and runs on pull requests or manual dispatch. The Semantic UI dispatches the workflow with `pr_number` when you want to review a PR manually, including repositories with automatic reviews disabled.
- `actions/checkout` fetches the pull request with full history and no persisted credentials. For manual dispatches it checks out `refs/pull/<pr_number>/merge`.
- `openai/fence` locks outbound network access before the review action runs. Its allowlist includes the Semantic origin, GitHub API and artifact hosts, GitHub OIDC, and Node.js downloads for the action's Node setup step.
- `TrySemantic/review@v1` performs the whole review workflow in one composite action. It checks the fork guard and PR checkbox, exchanges GitHub OIDC for a short-lived tunnel session and runtime lease, charges workspace credits, decrypts and fetches the checksum-verified runtime, runs the review, uploads the encrypted bundle and metadata, and publishes the check run and PR link. When automatic reviews are disabled for the repository, setup exits without charging credits or fetching the runtime.

Inside the action, the review CLI connects back to Semantic over an authenticated WebSocket and serves the checked-out pull request as a data plane. The backend runs Semantic's existing review harness, model loop, `repo_context` MCP server, and subagents, with the Pi model client using the workspace Anthropic key directly or Semantic's managed provider. A Pi extension overrides the built-in model tools (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`) without changing their names, descriptions, or schemas and forwards each call over the tunnel. The action executes the original tool definition on the runner and returns the scrubbed result. Repository and index SQLite queries, phase 0, and git/worktree operations also run on the action. The full repository and SQLite index are not uploaded as a bundle, and the model provider key never reaches the runner.

The backend runs the review model using the workspace Anthropic key directly when one is connected, or Semantic's managed provider otherwise. Flat workspace credits are still charged per review. Model input and output traces keep only file and line references in ClickHouse, not source blocks or finding prose.

The setup session file contains a short-lived tunnel grant, not a provider API key. The review step decrypts it inside Fence and writes a private plaintext session file for the publish step. The action never receives a provider key.

## Quick start

Copy this to `.github/workflows/semantic.yml` (the same file as `examples/semantic.yml`):

```yaml
# semantic-review-workflow-version: 3
name: Semantic
run-name: "Semantic PR #${{ github.event.inputs.pr_number || github.event.pull_request.number || github.ref }}"

on:
  pull_request:
    types: [opened, synchronize, reopened, edited]
  workflow_dispatch:
    inputs:
      pr_number:
        description: Pull request number to review.
        required: true
        type: string
      head_repo:
        description: Internal head repository full name for fork checks.
        required: false
        type: string
        default: ""

permissions: {}

concurrency:
  group: semantic-${{ github.event.pull_request.number || github.event.inputs.pr_number || github.ref }}
  cancel-in-progress: true

jobs:
  semantic:
    if: "${{ github.event_name == 'workflow_dispatch' || github.event.pull_request.head.repo.full_name == github.repository }}"
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      actions: read
      checks: write
      contents: read
      id-token: write
      pull-requests: write
    steps:
      - name: Check out pull request
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4
        with:
          ref: ${{ github.event.inputs.pr_number != '' && format('refs/pull/{0}/merge', github.event.inputs.pr_number) || '' }}
          fetch-depth: 0
          persist-credentials: false

      - name: Fence outbound network access
        uses: openai/fence@5535fc9f7c81384d308ffe32b83501f1d3d29b5c # v0.17.0
        with:
          mode: block
          allow_github_artifacts: true
          allowlist: |
            trysemantic.dev
            api.github.com
            github.com
            codeload.github.com
            pipelines.actions.githubusercontent.com
            objects.githubusercontent.com
            release-assets.githubusercontent.com
            nodejs.org
            *.nodejs.org

      - name: Run Semantic review
        uses: TrySemantic/review@v1
        with:
          tier: fast
```

Existing installations that copied an older setup/review/publish or reusable-workflow file should replace it with this workflow. The first-line version marker lets Semantic detect an out-of-date workflow and open a pull request with the current template.

## Choosing which pull requests get reviewed

Add this line to your pull request template:

```markdown
- [x] Enable Semantic reviews for this PR
```

An unchecked box (`- [ ] Enable Semantic reviews for this PR`) disables Semantic for that PR. The action skips setup, runtime fetch, review, upload, and publish without charging credits. If the line is missing, reviews stay enabled.

Editing a PR description to move the checkbox from unchecked to checked starts a review for the current snapshot if that snapshot has not been reviewed yet. Editing the description while reviews stay enabled does not start another review. The checkbox parser ignores matching text inside fenced code blocks, indented code, block quotes, and HTML comments.

Fork pull requests are skipped by the workflow job guard and by the action's own fork check. Manual `workflow_dispatch` reviews bypass the PR checkbox because a person starts them from the Semantic UI, but they still require the same-repository check and charge workspace credits when the run starts. Automatic `pull_request` runs are skipped without charging credits when the repository's Auto-review setting is off; manual dispatch remains available.

## Inputs and behavior

`TrySemantic/review` accepts:

- `tier`: `fast`, `balanced`, or `deep` (default `fast`). The workflow sets the tier for the run.
- `fail-on`: optional `high` or `medium` severity that should fail the workflow.
- `retention-days`: artifact retention from 1 to 90 days (default 14).

The action returns outputs for `review_enabled`, `retention_days`, `metadata-path`, `bundle-path`, `artifact_id`, `metadata_artifact_id`, `check_run_id`, and `review_url`.

Inside the action:

1. Node.js 26 is set up before the remaining steps.
2. Setup parses the PR checkbox or manual dispatch inputs, exchanges GitHub OIDC for a tunnel session that expires after one hour, records the workspace credit charge, and encrypts the session to `$RUNNER_TEMP/semantic/session.json.enc` (`0700` directory, `0600` file) with a fresh per-run AES-256-GCM key. The envelope contains the tunnel URL, token, session and trace identifiers, and a 30-minute runtime lease. Setup outputs only gate metadata, the ephemeral decrypt key, and the session path; neither the tunnel token nor the runtime lease is written to logs.
3. The runtime fetcher decrypts the envelope in memory, fetches `https://trysemantic.dev/api/v1/action/runtime` using the lease, verifies the SHA-256 of the runtime bundle, and extracts it to `$RUNNER_TEMP/semantic-runtime`.
4. The review CLI decrypts the session, opens the tunnel, and serves repository/index operations plus the original Pi built-in tool calls to the backend review harness. The service writes the encrypted review bundle and metadata. Repository SQLite/LSP state, git/worktrees, phase 0, and files stay on the action. The model provider key and the full repository or SQLite index never leave the runner as a bundle or archive.
5. The action uploads the encrypted bundle and metadata, then the publisher validates the metadata against the PR event and artifact, creates the Semantic check run, and adds the `Review with Semantic` link using the job token.

Every review charges workspace credits at setup time based on the pull request size. Each band covers 2x the changed lines and costs 2x the credits: S under 1,000 changed lines costs 1x, M under 2,000 costs 2x, L under 4,000 costs 4x, XL under 8,000 costs 8x, XXL under 16,000 costs 16x, XXXL under 32,000 costs 32x, 4XL under 64,000 costs 64x, 5XL under 128,000 costs 128x, 6XL under 256,000 costs 256x, 7XL under 512,000 costs 512x, and 8XL under 1,024,000 costs 1,024x. Base credits are `fast` 1, `balanced` 3, and `deep` 12, multiplied by the size multiplier. Pull requests at or above 1,024,000 changed lines are rejected.

The backend enforces a model-cost budget scaled by the same size multiplier (base limits `fast` $1, `balanced` $3, and `deep` $6) and token and turn caps during the review. Connecting a workspace Anthropic key sends model traffic directly to Anthropic from the backend, without an OpenRouter platform fee; size-scaled Semantic credits still apply. Without a workspace key, Semantic uses its managed provider configuration.

## How the controls work

1. The workflow job is skipped for fork pull requests unless explicitly dispatched. Checkout runs before Fence so GitHub can deliver the PR contents. Fence then starts in block mode before the review action runs.
2. The control plane mints sessions and runtime leases only for GitHub-hosted `pull_request` or `workflow_dispatch` runs. It verifies that the OIDC token's `workflow_ref` is the repository's `.github/workflows/semantic.yml` with a valid commit `workflow_sha`, and it rejects workflows outside that path. Existing pinned reusable-workflow callers are still accepted during migration. The backend records the tunnel run in `action_tunnel_runs`, charges credits, and returns an HMAC-SHA256 runtime lease plus a random tunnel grant.
3. The runtime fetcher verifies the bundle checksum before extraction. `openai/fence` blocks unauthorised outbound traffic while the action runs. Its allowlist covers `trysemantic.dev` for OIDC-minted setup and runtime access, `pipelines.actions.githubusercontent.com` for OIDC, `nodejs.org` for Node setup, `api.github.com`, `github.com`, and `codeload.github.com` for action downloads and publication, and GitHub artifact and compatibility hosts.
4. The review action connects over an authenticated WebSocket and serves the checked-out pull request as a data plane. The backend Worker runs the existing review harness, model loop, `repo_context` MCP server, and subagents. Its Pi model client overrides built-in tools with an extension that keeps every tool's original name, description, and schema, forwarding each call back to the action for execution. The action bridge runs the original SDK tool definitions concurrently, uses a sanitized environment for `bash`, and scrubs outputs and errors for workspace secret values and API-key, private-key, bearer, and database-URL patterns before replying. Repository/index SQLite queries, phase 0, and git/worktree operations use the same tunnel data RPC.
5. Workspace Anthropic keys stay in the control plane. The action finalizes the encrypted review bundle and metadata from the backend snapshot. ClickHouse traces store file paths and line ranges plus token and cost metrics; source text, prompts, and finding prose are redacted from stored input and output.
6. The publisher validates metadata against the PR event and artifact, then uses the job token to create the Semantic check run and append or update the `Review with Semantic` link. The review and publish steps share one action, so the job token is passed only to the review and publish steps. Keep the fence allowlist narrow if you change the workflow.

## Workflow updates

Semantic stores the installed workflow version for each linked repository. Repositories with older or unversioned workflows show a "Workflow update available" badge in Semantic, with an "Open a PR" button that opens a pull request updating `.github/workflows/semantic.yml` to the latest version. Existing installations without a version marker are treated as version 0 and reported as out of date until the update pull request is opened.

## Runtime updates, pinning, and risks

Third-party actions in the generated workflow (`actions/checkout`, `openai/fence`) are pinned by full commit SHA. `TrySemantic/review@v1` is the single Semantic action and follows the reviewed `v1` release line; `publish-actions` verifies the tag and files in `TrySemantic/review` before a production deploy. Review behavior and model updates continue to ship in the runtime bundle served by `https://trysemantic.dev/api/v1/action/runtime` after OIDC workflow verification.

The runtime bundle is executable code on the runner. A compromised runtime can read checked-out source, read tunnel grants for its short-lived session, drive the review tool bridge, and upload artifacts. Backend spend caps, provider keys, and the ZDR trace store stay outside the runner. Review code executes as the runner user and can write to the ephemeral workspace. The runner is discarded after the job. Fence v0.17.0 supports GitHub-hosted Ubuntu 24.04/26.04/`ubuntu-latest` x64 runners on Azure and AWS, and the token endpoint rejects non-GitHub-hosted runners with `runner_environment` checks. If you use self-hosted runners or another platform, use your own network isolation and keep the runtime fetcher and tunnel limited to the endpoints they need.
