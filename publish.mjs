#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ACTION_APP_ORIGIN = "https://trysemantic.dev";
export const SEMANTIC_REVIEW_CHECK_NAME = "Semantic";
export const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";

const TIERS = new Set(["fast", "balanced", "deep"]);
const CONCLUSIONS = new Set(["success", "neutral", "action_required"]);
const SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireString(value, field, { min = 0, max = Number.POSITIVE_INFINITY } = {}) {
  if (typeof value !== "string" || value.length < min || value.length > max) {
    throw new Error(`Invalid Semantic review metadata: ${field}`);
  }
  return value;
}

function requireMatching(value, field, pattern) {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new Error(`Invalid Semantic review metadata: ${field}`);
  }
  return value;
}

function requirePositiveInt(value, field) {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid Semantic review metadata: ${field}`);
  }
  return value;
}

export function validateMetadata(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid Semantic review metadata");
  }
  const metadata = {
    owner: requireString(raw.owner, "owner", { min: 1, max: 100 }),
    repo: requireString(raw.repo, "repo", { min: 1, max: 100 }),
    prNumber: requirePositiveInt(raw.prNumber, "prNumber"),
    headSha: requireMatching(raw.headSha, "headSha", SHA_PATTERN),
    baseSha: requireMatching(raw.baseSha, "baseSha", SHA_PATTERN),
    diffBaseSha: requireMatching(raw.diffBaseSha, "diffBaseSha", SHA_PATTERN),
    tier: requireString(raw.tier, "tier", { min: 1 }),
    snapshotId: requireMatching(raw.snapshotId, "snapshotId", UUID_PATTERN),
    artifactName: requireString(raw.artifactName, "artifactName", { min: 1, max: 256 }),
    bundlePath: requireString(raw.bundlePath, "bundlePath", { min: 1 }),
    workflowRunId:
      raw.workflowRunId === undefined
        ? undefined
        : requirePositiveInt(raw.workflowRunId, "workflowRunId"),
    sha256: requireMatching(raw.sha256, "sha256", SHA256_PATTERN),
    key: requireString(raw.key, "key", { min: 32, max: 128 }),
    iv: requireString(raw.iv, "iv", { min: 12, max: 64 }),
    createdAt: requireString(raw.createdAt, "createdAt", { min: 1 }),
    title: requireString(raw.title, "title", { min: 1 }),
    summary: requireString(raw.summary, "summary"),
    summaryMarkdown: requireString(raw.summaryMarkdown, "summaryMarkdown"),
    conclusion: requireString(raw.conclusion, "conclusion"),
  };
  if (!TIERS.has(metadata.tier)) {
    throw new Error("Invalid Semantic review metadata: tier");
  }
  if (!CONCLUSIONS.has(metadata.conclusion)) {
    throw new Error("Invalid Semantic review metadata: conclusion");
  }
  return metadata;
}

export function validatePullRequestEvent(raw) {
  const repository = raw?.repository?.full_name;
  const pr = raw?.pull_request;
  const dispatchInputs = raw?.inputs;
  if (
    !pr &&
    typeof repository === "string" &&
    dispatchInputs &&
    typeof dispatchInputs === "object" &&
    !Array.isArray(dispatchInputs)
  ) {
    const parts = repository.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new Error("Invalid repository full_name in workflow_dispatch event.");
    }
    const [owner, repo] = parts;
    const prRaw = dispatchInputs.pr_number ?? dispatchInputs["pr-number"] ?? "";
    const prText = String(prRaw).trim();
    if (!/^\d+$/.test(prText)) {
      throw new Error("Invalid pull request number in workflow_dispatch event.");
    }
    const prNumber = Number.parseInt(prText, 10);
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
      throw new Error("Invalid pull request number in workflow_dispatch event.");
    }
    const headRepoRaw = dispatchInputs.head_repo ?? dispatchInputs["head-repo"] ?? "";
    const headRepo = String(headRepoRaw).trim();
    if (headRepo && headRepo.toLowerCase() !== repository.toLowerCase()) {
      throw new Error("Semantic publish is disabled for fork pull requests.");
    }
    return { repository, owner, repo, prNumber, headSha: "", baseSha: "", workflowDispatch: true };
  }
  if (typeof repository !== "string" || !pr || typeof pr !== "object") {
    throw new Error(
      "Semantic publish requires a GitHub pull_request or workflow_dispatch event payload.",
    );
  }
  const parts = repository.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error("Invalid repository full_name in pull_request event.");
  }
  const [owner, repo] = parts;
  const headRepository = pr.head?.repo?.full_name;
  if (typeof headRepository !== "string" || headRepository !== repository) {
    throw new Error("Semantic publish is disabled for fork pull requests.");
  }
  const prNumber = pr.number;
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error("Invalid pull request number in event.");
  }
  const headSha = pr.head?.sha;
  const baseSha = pr.base?.sha;
  if (typeof headSha !== "string" || !SHA_PATTERN.test(headSha)) {
    throw new Error("Invalid head sha in pull_request event.");
  }
  if (typeof baseSha !== "string" || !SHA_PATTERN.test(baseSha)) {
    throw new Error("Invalid base sha in pull_request event.");
  }
  return { repository, owner, repo, prNumber, headSha, baseSha };
}

export function parseArtifactId(raw) {
  const value = String(raw ?? "").trim();
  if (!/^\d+$/.test(value)) {
    throw new Error("Semantic publish requires a numeric artifact-id input.");
  }
  const artifactId = Number(value);
  if (!Number.isSafeInteger(artifactId) || artifactId <= 0) {
    throw new Error("Semantic publish requires a positive artifact-id input.");
  }
  return artifactId;
}

export function appendSemanticReviewLinkToPullBody(body, reviewUrl) {
  const link = `[Review with Semantic](${reviewUrl})`;
  const original = body ?? "";
  let cleaned = original.replace(/^[ \t]*\[Review with Semantic\]\([^)\n]*\)[ \t]*$/gm, "");
  if (cleaned !== original) {
    cleaned = cleaned.replace(/\n{3,}/g, "\n\n");
  }
  cleaned = cleaned.replace(/\s+$/u, "");
  return cleaned ? `${cleaned}\n\n${link}` : link;
}

export function buildEnvelope(metadata, artifactId) {
  return {
    v: 1,
    mode: "github_artifact",
    artifactName: metadata.artifactName,
    artifactId,
    ...(metadata.workflowRunId ? { workflowRunId: metadata.workflowRunId } : {}),
    sha256: metadata.sha256,
    key: metadata.key,
    iv: metadata.iv,
    snapshotId: metadata.snapshotId,
    tier: metadata.tier,
    headSha: metadata.headSha,
    baseSha: metadata.baseSha,
    diffBaseSha: metadata.diffBaseSha,
    prNumber: metadata.prNumber,
    createdAt: metadata.createdAt,
  };
}

export function formatCheckRunText(metadata, envelope) {
  const encoded = Buffer.from(JSON.stringify(envelope), "utf8").toString("base64url");
  const marker = `<!-- semantic-review:v1 ${encoded} -->`;
  const body = metadata.summaryMarkdown.trim();
  return body ? `${body}\n\n${marker}` : marker;
}

function githubHeaders(githubToken, includeJson = false) {
  return {
    Authorization: `Bearer ${githubToken}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "semantic-review-action",
    ...(includeJson ? { "Content-Type": "application/json" } : {}),
  };
}

function getExpectedRunId(env) {
  const raw = String(env.GITHUB_RUN_ID ?? "").trim();
  if (!/^\d+$/.test(raw)) return undefined;
  const runId = Number(raw);
  return Number.isSafeInteger(runId) && runId > 0 ? runId : undefined;
}

function validateEventMatch({ metadata, event, env, expectedRunId }) {
  if (env.GITHUB_REPOSITORY && env.GITHUB_REPOSITORY !== event.repository) {
    throw new Error("Semantic publish repository context does not match the event.");
  }
  if (
    metadata.owner !== event.owner ||
    metadata.repo !== event.repo ||
    metadata.prNumber !== event.prNumber
  ) {
    throw new Error("Semantic review metadata does not match the pull request event.");
  }
  if (
    metadata.headSha.toLowerCase() !== event.headSha.toLowerCase() ||
    metadata.baseSha.toLowerCase() !== event.baseSha.toLowerCase()
  ) {
    throw new Error("Semantic review metadata does not match the pull request commits.");
  }
  if (
    metadata.workflowRunId !== undefined &&
    expectedRunId !== undefined &&
    metadata.workflowRunId !== expectedRunId
  ) {
    throw new Error("Semantic review metadata does not match the workflow run.");
  }
}

async function verifyArtifact({
  metadata,
  event,
  artifactId,
  githubToken,
  apiBase,
  expectedRunId,
  fetchImpl,
}) {
  const url = `${apiBase}/repos/${encodeURIComponent(event.owner)}/${encodeURIComponent(event.repo)}/actions/artifacts/${artifactId}`;
  const res = await fetchImpl(url, {
    method: "GET",
    headers: githubHeaders(githubToken),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Failed to load review artifact (${res.status}): ${text.slice(0, 300)}`);
  }
  const artifact = await res.json();
  if (typeof artifact?.id !== "number" || artifact.id !== artifactId) {
    throw new Error("Semantic review artifact ID does not match the requested artifact.");
  }
  if (artifact?.name !== metadata.artifactName) {
    throw new Error("Semantic review artifact name does not match the uploaded bundle.");
  }
  if (artifact?.expired === true) {
    throw new Error("Semantic review artifact has expired.");
  }
  if (artifact?.expired !== false) {
    throw new Error("GitHub did not return a valid artifact status.");
  }
  const expectedRun = metadata.workflowRunId ?? expectedRunId;
  const artifactRunId = artifact?.workflow_run?.id;
  if (typeof artifactRunId !== "number" || artifactRunId !== expectedRun) {
    throw new Error("Semantic review artifact belongs to a different workflow run.");
  }
}

export async function publishReview({
  rawMetadata,
  event,
  artifactId,
  githubToken,
  env = process.env,
  githubApiBaseUrl = DEFAULT_GITHUB_API_BASE_URL,
  fetchImpl = fetch,
}) {
  if (!githubToken) {
    throw new Error("Semantic publish requires GITHUB_TOKEN.");
  }
  const metadata = validateMetadata(rawMetadata);
  const expectedRunId = getExpectedRunId(env);
  if (expectedRunId === undefined) {
    throw new Error("Semantic publish requires GITHUB_RUN_ID.");
  }
  const apiBase = (githubApiBaseUrl || DEFAULT_GITHUB_API_BASE_URL).replace(/\/+$/, "");
  const repoPath = `${encodeURIComponent(metadata.owner)}/${encodeURIComponent(metadata.repo)}`;
  let pullData = null;
  if (event.workflowDispatch) {
    const dispatchPullRes = await fetchImpl(
      `${apiBase}/repos/${repoPath}/pulls/${event.prNumber}`,
      {
        method: "GET",
        headers: githubHeaders(githubToken),
      },
    );
    if (!dispatchPullRes.ok) {
      const textBody = await dispatchPullRes.text().catch(() => "");
      throw new Error(
        `Failed to load pull request for workflow_dispatch (${dispatchPullRes.status}): ${textBody.slice(0, 300)}`,
      );
    }
    pullData = await dispatchPullRes.json();
    const headRepository = pullData?.head?.repo?.full_name;
    if (typeof headRepository !== "string" || headRepository !== event.repository) {
      throw new Error("Semantic publish is disabled for fork pull requests.");
    }
    const headSha = pullData?.head?.sha;
    const baseSha = pullData?.base?.sha;
    if (typeof headSha !== "string" || !SHA_PATTERN.test(headSha)) {
      throw new Error("Invalid head sha in workflow_dispatch pull request.");
    }
    if (typeof baseSha !== "string" || !SHA_PATTERN.test(baseSha)) {
      throw new Error("Invalid base sha in workflow_dispatch pull request.");
    }
    event = { ...event, headSha, baseSha };
  }
  validateEventMatch({ metadata, event, env, expectedRunId });
  await verifyArtifact({
    metadata,
    event,
    artifactId,
    githubToken,
    apiBase,
    expectedRunId,
    fetchImpl,
  });

  const detailsUrl = `${ACTION_APP_ORIGIN}/${encodeURIComponent(metadata.owner)}/${encodeURIComponent(metadata.repo)}/pull/${metadata.prNumber}`;
  const envelope = buildEnvelope(metadata, artifactId);
  const summaryWithLink = `${metadata.summary}\n\n[Open interactive flow review](${detailsUrl})`;
  const text = formatCheckRunText(metadata, envelope);

  const checkRes = await fetchImpl(`${apiBase}/repos/${repoPath}/check-runs`, {
    method: "POST",
    headers: githubHeaders(githubToken, true),
    body: JSON.stringify({
      name: SEMANTIC_REVIEW_CHECK_NAME,
      head_sha: metadata.headSha,
      status: "completed",
      conclusion: metadata.conclusion,
      details_url: detailsUrl,
      output: {
        title: metadata.title,
        summary: summaryWithLink,
        text,
      },
    }),
  });
  if (!checkRes.ok) {
    const textBody = await checkRes.text().catch(() => "");
    throw new Error(`Failed to publish Check Run (${checkRes.status}): ${textBody.slice(0, 300)}`);
  }
  const created = await checkRes.json();
  if (typeof created?.id !== "number" || !Number.isInteger(created.id) || created.id <= 0) {
    throw new Error("GitHub did not return a check run ID.");
  }

  const pullUrl = `${apiBase}/repos/${repoPath}/pulls/${metadata.prNumber}`;
  let pull = pullData;
  if (!pull) {
    const pullRes = await fetchImpl(pullUrl, {
      method: "GET",
      headers: githubHeaders(githubToken),
    });
    if (!pullRes.ok) {
      const textBody = await pullRes.text().catch(() => "");
      throw new Error(
        `Failed to load pull request description (${pullRes.status}): ${textBody.slice(0, 300)}`,
      );
    }
    pull = await pullRes.json();
  }
  const currentBody = pull?.body ?? "";
  const nextBody = appendSemanticReviewLinkToPullBody(currentBody, detailsUrl);
  if (nextBody !== currentBody) {
    const patchRes = await fetchImpl(pullUrl, {
      method: "PATCH",
      headers: githubHeaders(githubToken, true),
      body: JSON.stringify({ body: nextBody }),
    });
    if (!patchRes.ok) {
      const textBody = await patchRes.text().catch(() => "");
      throw new Error(
        `Failed to update pull request description (${patchRes.status}): ${textBody.slice(0, 300)}`,
      );
    }
  }

  return {
    checkRunId: created.id,
    detailsUrl,
    htmlUrl: typeof created.html_url === "string" ? created.html_url : undefined,
  };
}

function appendOutputs(outputPath, outputs) {
  if (!outputPath) return;
  const lines = Object.entries(outputs).map(
    ([key, value]) => `${key}=${String(value).replace(/\r?\n/g, " ")}`,
  );
  fs.appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

export async function runPublish(env = process.env, fetchImpl = fetch) {
  const metadataPathRaw =
    env.INPUT_METADATA_PATH?.trim() || env.SEMANTIC_REVIEW_METADATA_PATH?.trim();
  if (!metadataPathRaw) {
    throw new Error("Semantic publish requires metadata-path input.");
  }
  const metadataPath = path.resolve(metadataPathRaw);
  if (!fs.existsSync(metadataPath)) {
    throw new Error(`Semantic review metadata not found at ${metadataPath}`);
  }
  const eventPathRaw = env.GITHUB_EVENT_PATH?.trim();
  if (!eventPathRaw || !fs.existsSync(eventPathRaw)) {
    throw new Error(
      "Semantic publish requires a GitHub pull_request or workflow_dispatch event payload.",
    );
  }
  const rawMetadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
  const rawEvent = JSON.parse(fs.readFileSync(eventPathRaw, "utf8"));
  const event = validatePullRequestEvent(rawEvent);
  const artifactId = parseArtifactId(env.INPUT_ARTIFACT_ID ?? env.ARTIFACT_ID);
  const githubToken = env.GITHUB_TOKEN?.trim();
  const result = await publishReview({
    rawMetadata,
    event,
    artifactId,
    githubToken,
    env,
    githubApiBaseUrl: env.GITHUB_API_URL?.trim() || DEFAULT_GITHUB_API_BASE_URL,
    fetchImpl,
  });
  appendOutputs(env.GITHUB_OUTPUT, {
    check_run_id: String(result.checkRunId),
    review_url: result.detailsUrl,
  });
  process.stdout.write(`Published Semantic Check Run #${result.checkRunId}\n`);
  return result;
}

const invokedPath = process.argv[1]
  ? fileURLToPath(new URL(`file://${path.resolve(process.argv[1])}`))
  : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  runPublish().catch((error) => {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
