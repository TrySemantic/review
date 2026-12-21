#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ACTION_APP_ORIGIN = "https://trysemantic.dev";
export const ACTION_RUNTIME_PATH = "/api/v1/action/runtime";
export const ACTION_SESSION_ENVELOPE_AAD = "semantic-action-session:v1";

const RUNTIME_BIN_DIRS = [
  "bin",
  "node_modules/.bin",
  "packages/shared/node_modules/.bin",
  "packages/indexer/node_modules/.bin",
  "packages/review-engine/node_modules/.bin",
  "packages/control-plane/node_modules/.bin",
];

export function decryptSessionEnvelope(rawEnvelope, keyBase64Url) {
  if (
    !rawEnvelope ||
    rawEnvelope.v !== 1 ||
    typeof rawEnvelope.iv !== "string" ||
    typeof rawEnvelope.authTag !== "string" ||
    typeof rawEnvelope.ciphertext !== "string"
  ) {
    throw new Error("Invalid Semantic session encryption envelope.");
  }
  const key = Buffer.from(String(keyBase64Url ?? ""), "base64url");
  if (key.length !== 32) {
    throw new Error("Invalid Semantic session key.");
  }
  const iv = Buffer.from(rawEnvelope.iv, "base64");
  const authTag = Buffer.from(rawEnvelope.authTag, "base64");
  if (iv.length !== 12 || authTag.length !== 16) {
    throw new Error("Invalid Semantic session encryption parameters.");
  }
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(ACTION_SESSION_ENVELOPE_AAD, "utf8"));
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(rawEnvelope.ciphertext, "base64")),
      decipher.final(),
    ]);
    const session = JSON.parse(plaintext.toString("utf8"));
    if (!session || session.version !== 1 || !session.runtime) {
      throw new Error("Session is missing runtime grant.");
    }
    return session;
  } catch (error) {
    throw new Error("Failed to decrypt Semantic session envelope.", { cause: error });
  }
}

export async function fetchRuntimeBundle({ session, fetchImpl = fetch, nowMs = Date.now() }) {
  const grant = session.runtime;
  const expiresAtMs = Date.parse(grant.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    throw new Error("Semantic runtime lease has expired. Re-run the setup job.");
  }
  const appOrigin = String(session.appOrigin || ACTION_APP_ORIGIN).replace(/\/+$/, "");
  const res = await fetchImpl(`${appOrigin}${ACTION_RUNTIME_PATH}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${grant.lease}`,
      Accept: "application/gzip",
      "User-Agent": "semantic-review-action",
    },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Semantic runtime (${res.status}).`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  const actualSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  if (actualSha256 !== String(grant.sha256).toLowerCase()) {
    throw new Error("Semantic runtime checksum mismatch.");
  }
  return bytes;
}

function appendLines(filePath, lines) {
  if (!filePath || lines.length === 0) return;
  fs.appendFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
}

export async function runFetchRuntime(env = process.env, fetchImpl = fetch) {
  const sessionKey = env.SEMANTIC_SESSION_KEY?.trim();
  if (!sessionKey) {
    throw new Error("Semantic session key is not configured.");
  }
  const runnerTemp = env.RUNNER_TEMP?.trim();
  if (!runnerTemp) {
    throw new Error("Semantic runtime fetch requires RUNNER_TEMP.");
  }
  const sameJobSessionPath = path.join(runnerTemp, "semantic", "session.json.enc");
  const legacySessionPath = path.join(runnerTemp, "semantic-session", "session.json.enc");
  const sessionPath = fs.existsSync(sameJobSessionPath) ? sameJobSessionPath : legacySessionPath;
  if (!fs.existsSync(sessionPath)) {
    throw new Error("Encrypted Semantic session was not created.");
  }
  const envelope = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
  const session = decryptSessionEnvelope(envelope, sessionKey);
  const bytes = await fetchRuntimeBundle({ session, fetchImpl });
  const downloadDir = path.join(runnerTemp, "semantic-runtime-download");
  const runtimeDir = path.join(runnerTemp, "semantic-runtime");
  fs.rmSync(downloadDir, { recursive: true, force: true });
  fs.rmSync(runtimeDir, { recursive: true, force: true });
  fs.mkdirSync(downloadDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const bundlePath = path.join(downloadDir, "runtime.tar.gz");
  fs.writeFileSync(bundlePath, bytes, { mode: 0o600 });
  const extracted = spawnSync("tar", ["-xzf", bundlePath, "-C", runtimeDir], {
    stdio: "inherit",
  });
  if (extracted.status !== 0) {
    throw new Error("Failed to extract Semantic runtime bundle.");
  }
  fs.rmSync(downloadDir, { recursive: true, force: true });
  appendLines(env.GITHUB_ENV, [`SEMANTIC_RUNTIME_DIR=${runtimeDir}`]);
  appendLines(
    env.GITHUB_PATH,
    RUNTIME_BIN_DIRS.map((dir) => path.join(runtimeDir, dir)),
  );
  return { runtimeDir, session };
}

const invokedPath = process.argv[1]
  ? fileURLToPath(new URL(`file://${path.resolve(process.argv[1])}`))
  : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  runFetchRuntime().catch((error) => {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
