#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ACTION_APP_ORIGIN = "https://trysemantic.dev";
export const SEMANTIC_REVIEW_CHECK_NAME = "Semantic";
export const DEFAULT_ACTION_RETENTION_DAYS = 14;
export const MIN_ACTION_RETENTION_DAYS = 1;
export const MAX_ACTION_RETENTION_DAYS = 90;
export const ACTION_SESSION_ENVELOPE_AAD = "semantic-action-session:v1";

const CHECKBOX_PATTERN = /^ {0,3}[-*+] +\[([ xX])\] +Enable Semantic reviews? for this PR[ \t]*$/i;
const FENCE_OPEN_PATTERN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE_PATTERN = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * Parse the per-PR review checkbox while ignoring fenced code, indented code,
 * block quotes, and HTML comments. Missing checkbox means enabled.
 */
export function parseSemanticReviewEnabled(body) {
  if (!body) return true;
  const lines = String(body).replace(/\r\n?/g, "\n").split("\n");
  let fence = null;
  let inComment = false;
  for (const line of lines) {
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    const fenceOpen = FENCE_OPEN_PATTERN.exec(line)?.[1];
    const fenceClose = FENCE_CLOSE_PATTERN.exec(line)?.[1];
    if (fence) {
      const closingChar = fenceClose?.[0];
      if (fenceClose && closingChar === fence.char && fenceClose.length >= fence.length) {
        fence = null;
      }
      continue;
    }
    const openingChar = fenceOpen?.[0];
    if (fenceOpen && openingChar) {
      fence = { char: openingChar, length: fenceOpen.length };
      continue;
    }
    if (line.includes("<!--")) {
      if (!line.includes("-->")) inComment = true;
      continue;
    }
    const match = CHECKBOX_PATTERN.exec(line);
    if (match) return match[1].toLowerCase() === "x";
  }
  return true;
}

export function parseWorkflowDispatchInputs(event) {
  const inputs = event?.inputs;
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) return null;
  const prRaw = inputs.pr_number ?? inputs["pr-number"] ?? "";
  const prText = String(prRaw).trim();
  if (!/^\d+$/.test(prText)) return null;
  const prNumber = Number.parseInt(prText, 10);
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return null;
  const headRepoRaw = inputs.head_repo ?? inputs["head-repo"] ?? "";
  return { prNumber, headRepo: String(headRepoRaw).trim() };
}

export function decideActionReviewFromEvent(event) {
  const pr = event?.pull_request;
  const repositoryFullName = event?.repository?.full_name;
  const dispatch = parseWorkflowDispatchInputs(event);
  if (!pr && dispatch) {
    if (typeof repositoryFullName !== "string" || !repositoryFullName.includes("/")) {
      return { shouldRun: false, reason: "fork_or_unsupported" };
    }
    if (dispatch.headRepo && dispatch.headRepo.toLowerCase() !== repositoryFullName.toLowerCase()) {
      return { shouldRun: false, reason: "fork_or_unsupported" };
    }
    return { shouldRun: true, reason: "manual_dispatch" };
  }
  const headRepository = pr?.head?.repo?.full_name;
  if (!pr || !repositoryFullName || headRepository !== repositoryFullName) {
    return { shouldRun: false, reason: "fork_or_unsupported" };
  }
  if (!parseSemanticReviewEnabled(pr.body ?? "")) {
    return { shouldRun: false, reason: "disabled" };
  }
  if (event.action === "edited") {
    const previousBody = event.changes?.body?.from;
    if (previousBody === undefined) {
      return { shouldRun: false, reason: "edited_without_body_change" };
    }
    if (parseSemanticReviewEnabled(previousBody)) {
      return { shouldRun: false, reason: "edited_already_enabled" };
    }
  }
  return { shouldRun: true, reason: "enabled" };
}

export async function findExistingSemanticReviewCheckRun({
  owner,
  repo,
  headSha,
  githubToken,
  fetchImpl = fetch,
}) {
  if (!githubToken) return null;
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(headSha)}/check-runs?check_name=${encodeURIComponent(SEMANTIC_REVIEW_CHECK_NAME)}&per_page=100`;
  try {
    const res = await fetchImpl(url, {
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "semantic-review-action",
      },
    });
    if (!res.ok) return null;
    const payload = await res.json();
    const existing = (payload.check_runs ?? []).find(
      (run) =>
        run.name === SEMANTIC_REVIEW_CHECK_NAME && (!run.head_sha || run.head_sha === headSha),
    );
    return existing ? { id: existing.id } : null;
  } catch {
    return null;
  }
}

export function parseInputs(env) {
  const tier = String(env.INPUT_TIER ?? env.SEMANTIC_TIER ?? "fast")
    .trim()
    .toLowerCase();
  if (!["fast", "balanced", "deep"].includes(tier)) {
    throw new Error(`Invalid tier: ${env.INPUT_TIER ?? env.SEMANTIC_TIER ?? ""}`);
  }
  const failOnRaw = String(env.INPUT_FAIL_ON ?? env.SEMANTIC_FAIL_ON ?? "")
    .trim()
    .toLowerCase();
  if (failOnRaw && failOnRaw !== "high" && failOnRaw !== "medium") {
    throw new Error(`Invalid fail-on value: ${env.INPUT_FAIL_ON}. Expected high or medium.`);
  }
  const retentionRaw = String(
    env.INPUT_RETENTION_DAYS ?? env.SEMANTIC_RETENTION_DAYS ?? DEFAULT_ACTION_RETENTION_DAYS,
  ).trim();
  if (!/^\d+$/.test(retentionRaw)) {
    throw new Error(`Invalid retention-days: ${retentionRaw}. Expected an integer from 1 to 90.`);
  }
  const retentionDays = Number.parseInt(retentionRaw, 10);
  if (retentionDays < MIN_ACTION_RETENTION_DAYS || retentionDays > MAX_ACTION_RETENTION_DAYS) {
    throw new Error(`Invalid retention-days: ${retentionRaw}. Expected an integer from 1 to 90.`);
  }
  return { tier, failOn: failOnRaw || undefined, retentionDays };
}

function appendFileLines(filePath, lines) {
  if (!filePath || lines.length === 0) return;
  fs.appendFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
}

function writeOutputs(env, outputs) {
  appendFileLines(
    env.GITHUB_OUTPUT,
    Object.entries(outputs).map(([key, value]) => `${key}=${String(value).replace(/\r?\n/g, " ")}`),
  );
}

function maskSecret(env, value) {
  if (env.GITHUB_ACTIONS === "true") {
    process.stdout.write(`::add-mask::${value}\n`);
  }
}

export async function fetchOidcJwt({ env = process.env, fetchImpl = fetch } = {}) {
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim();
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim();
  if (!requestUrl || !requestToken) {
    throw new Error("Semantic setup requires GitHub OIDC permissions: id-token: write.");
  }
  const url = new URL(requestUrl);
  url.searchParams.set("audience", ACTION_APP_ORIGIN);
  const res = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${requestToken}`,
      Accept: "application/json",
      "User-Agent": "semantic-review-action",
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Failed to request GitHub OIDC token (${res.status}): ${text.slice(0, 300)}`);
  }
  const payload = await res.json();
  if (typeof payload.value !== "string" || payload.value.length === 0) {
    throw new Error("GitHub OIDC response did not contain a token");
  }
  return payload.value;
}

export async function mintActionToken({
  tier,
  changedLines,
  changedFiles,
  env = process.env,
  fetchImpl = fetch,
}) {
  const oidcJwt = await fetchOidcJwt({ env, fetchImpl });
  const res = await fetchImpl(`${ACTION_APP_ORIGIN}/api/v1/action/token`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${oidcJwt}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "semantic-review-action",
    },
    body: JSON.stringify({
      tier,
      transport: "tunnel",
      ...(changedLines !== undefined ? { changedLines } : {}),
      ...(changedFiles !== undefined ? { changedFiles } : {}),
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    if (res.status === 409) {
      try {
        const body = JSON.parse(text);
        if (body?.reason === "auto_review_disabled" || body?.error === "AUTO_REVIEW_DISABLED") {
          const error = new Error("auto_review_disabled");
          error.code = "AUTO_REVIEW_DISABLED";
          throw error;
        }
      } catch (error) {
        if (error?.code === "AUTO_REVIEW_DISABLED") throw error;
      }
    }
    throw new Error(`Semantic token exchange failed (${res.status}): ${text.slice(0, 300)}`);
  }
  const payload = await res.json();
  const tunnelRaw = payload.tunnel;
  let tunnel;
  if (tunnelRaw && typeof tunnelRaw === "object") {
    if (
      typeof tunnelRaw.url !== "string" ||
      !/^wss?:\/\//.test(tunnelRaw.url) ||
      typeof tunnelRaw.token !== "string" ||
      tunnelRaw.token.length < 20 ||
      typeof tunnelRaw.sessionId !== "string" ||
      typeof tunnelRaw.traceId !== "string" ||
      typeof tunnelRaw.runId !== "string" ||
      typeof tunnelRaw.expiresAt !== "string"
    ) {
      throw new Error("Semantic token exchange returned an invalid tunnel session");
    }
    tunnel = {
      url: tunnelRaw.url,
      token: tunnelRaw.token,
      sessionId: tunnelRaw.sessionId,
      traceId: tunnelRaw.traceId,
      runId: tunnelRaw.runId,
      expiresAt: tunnelRaw.expiresAt,
    };
  }
  if (!tunnel && (typeof payload.key !== "string" || payload.key.length === 0)) {
    throw new Error("Semantic token exchange did not return a tunnel session");
  }
  const runtime = payload.runtime;
  if (
    !runtime ||
    typeof runtime !== "object" ||
    typeof runtime.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/i.test(runtime.sha256) ||
    typeof runtime.lease !== "string" ||
    runtime.lease.length < 20 ||
    typeof runtime.expiresAt !== "string"
  ) {
    throw new Error("Semantic token exchange did not return a runtime lease");
  }
  return {
    ...(tunnel ? { tunnel } : { key: payload.key }),
    runtime: {
      sha256: runtime.sha256.toLowerCase(),
      lease: runtime.lease,
      expiresAt: runtime.expiresAt,
    },
    creditsCharged: typeof payload.creditsCharged === "number" ? payload.creditsCharged : undefined,
    creditBalance: typeof payload.creditBalance === "number" ? payload.creditBalance : undefined,
    sizeTier:
      typeof payload.sizeTier === "string" &&
      ["S", "M", "L", "XL", "XXL", "XXXL", "4XL", "5XL", "6XL", "7XL", "8XL"].includes(
        payload.sizeTier,
      )
        ? payload.sizeTier
        : undefined,
    multiplier: typeof payload.multiplier === "number" ? payload.multiplier : undefined,
    changedLines: typeof payload.changedLines === "number" ? payload.changedLines : undefined,
    changedFiles: typeof payload.changedFiles === "number" ? payload.changedFiles : undefined,
  };
}

function pullRequestSizeFromEvent(event) {
  const pr = event?.pull_request;
  const changedLines =
    typeof pr?.additions === "number" && typeof pr?.deletions === "number"
      ? Math.max(0, pr.additions + pr.deletions)
      : undefined;
  const changedFiles =
    typeof pr?.changed_files === "number" ? Math.max(0, pr.changed_files) : undefined;
  return { changedLines, changedFiles };
}

export async function runSetup(env = process.env, fetchImpl = fetch) {
  const { tier, failOn, retentionDays } = parseInputs(env);
  const eventPath = env.GITHUB_EVENT_PATH?.trim();
  if (!eventPath || !fs.existsSync(eventPath)) {
    throw new Error("Semantic setup requires a GitHub pull_request event payload.");
  }
  const event = JSON.parse(fs.readFileSync(eventPath, "utf8"));
  const decision = decideActionReviewFromEvent(event);
  if (!decision.shouldRun) {
    writeOutputs(env, {
      review_enabled: "false",
      retention_days: String(retentionDays),
    });
    process.stdout.write(`Semantic review skipped: ${decision.reason}\n`);
    return { enabled: false, reason: decision.reason };
  }

  const { changedLines, changedFiles } = pullRequestSizeFromEvent(event);
  let minted;
  try {
    minted = await mintActionToken({
      tier,
      changedLines,
      changedFiles,
      env,
      fetchImpl,
    });
  } catch (error) {
    if (error?.code === "AUTO_REVIEW_DISABLED") {
      if (env.GITHUB_ENV) {
        fs.appendFileSync(env.GITHUB_ENV, "SEMANTIC_REVIEW_SKIPPED=true\n", "utf8");
      }
      writeOutputs(env, {
        review_enabled: "false",
        retention_days: String(retentionDays),
      });
      process.stdout.write("Semantic review skipped: auto_review_disabled\n");
      return { enabled: false, reason: "auto_review_disabled" };
    }
    throw error;
  }
  if (minted.key) {
    maskSecret(env, minted.key);
  } else if (minted.tunnel?.token) {
    maskSecret(env, minted.tunnel.token);
  }
  const runnerTemp = env.RUNNER_TEMP?.trim();
  if (!runnerTemp) {
    throw new Error("Semantic setup requires RUNNER_TEMP.");
  }
  const effectiveChangedLines = minted.changedLines ?? changedLines;
  const effectiveChangedFiles = minted.changedFiles ?? changedFiles;
  const session = {
    version: 1,
    appOrigin: ACTION_APP_ORIGIN,
    ...(minted.tunnel ? { tunnel: minted.tunnel } : { openrouterApiKey: minted.key }),
    tier,
    ...(failOn ? { failOn } : {}),
    retentionDays,
    runtime: minted.runtime,
    ...(minted.sizeTier ? { sizeTier: minted.sizeTier } : {}),
    ...(minted.multiplier !== undefined ? { multiplier: minted.multiplier } : {}),
    ...(effectiveChangedLines !== undefined ? { changedLines: effectiveChangedLines } : {}),
    ...(effectiveChangedFiles !== undefined ? { changedFiles: effectiveChangedFiles } : {}),
  };
  const sessionDir = path.join(runnerTemp, "semantic");
  const sessionFile = path.join(sessionDir, "session.json.enc");
  const sessionKey = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", sessionKey, iv);
  cipher.setAAD(Buffer.from(ACTION_SESSION_ENVELOPE_AAD, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(session), "utf8"),
    cipher.final(),
  ]);
  const envelope = {
    v: 1,
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(sessionDir, 0o700);
  fs.writeFileSync(sessionFile, JSON.stringify(envelope), { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(sessionFile, 0o600);
  const encodedSessionKey = sessionKey.toString("base64url");
  maskSecret(env, encodedSessionKey);
  writeOutputs(env, {
    review_enabled: "true",
    retention_days: String(retentionDays),
    session_key: encodedSessionKey,
    session_path: sessionFile,
  });
  const creditSummary =
    minted.creditsCharged !== undefined
      ? `, credits charged: ${minted.creditsCharged}${minted.creditBalance !== undefined ? `, remaining: ${minted.creditBalance}` : ""}`
      : "";
  process.stdout.write(`Semantic setup complete (tier: ${tier}${creditSummary})\n`);
  return {
    enabled: true,
    tier,
    sessionFile,
    creditsCharged: minted.creditsCharged,
  };
}

const invokedPath = process.argv[1]
  ? fileURLToPath(new URL(`file://${path.resolve(process.argv[1])}`))
  : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  runSetup().catch((error) => {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
