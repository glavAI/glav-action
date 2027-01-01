import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  commentBody,
  commitShaFromEvent,
  findExistingLiteScan,
  findPullRequestNumber,
  hostnameFromUrl,
  isOpenCriticalOrHigh,
  listFindings,
  resolvePreviewUrl,
  scanDidFinish,
  startLiteScan,
  upsertPullRequestComment,
  waitForScan,
  wantsPreview,
} from "./lib.mjs";

function input(name) {
  const key = `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
  return (process.env[key] ?? "").trim();
}

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

async function githubRequest(path, { method = "GET", body } = {}) {
  const token = process.env.GITHUB_TOKEN || process.env.INPUT_GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is required to read a preview URL or post a comment.");
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    throw new Error(`GitHub returned HTTP ${response.status}`);
  }
  return parsed;
}

function readEvent() {
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

async function main() {
  const token = input("API-TOKEN") || input("API_TOKEN");
  const apiUrl = input("API-URL") || input("API_URL") || "https://api.glav.ai";
  const targetUrl = input("TARGET-URL") || input("TARGET_URL");
  const usePreview = input("USE-PREVIEW-URL") || input("USE_PREVIEW_URL");
  if (!token) {
    fail("A GLAV API token is required.");
    return;
  }

  const event = readEvent();
  const repoFull = process.env.GITHUB_REPOSITORY ?? "";
  const [owner, repo] = repoFull.split("/");
  const sha = commitShaFromEvent(event, process.env.GITHUB_SHA);
  const pullNumber =
    owner && repo
      ? await findPullRequestNumber({
          github: githubRequest,
          owner,
          repo,
          sha,
          event,
        })
      : null;
  let url = targetUrl;
  if (wantsPreview(targetUrl, usePreview)) {
    url = await resolvePreviewUrl({
      github: githubRequest,
      owner,
      repo,
      sha,
      event,
    });
  }
  const hostname = hostnameFromUrl(url);
  if (!hostname) {
    fail("No target URL or preview URL was found.");
    return;
  }

  const existing = await findExistingLiteScan({
    apiUrl,
    token,
    hostname,
    sha,
    fetchImpl: fetch,
  });
  const started =
    existing ??
    (await startLiteScan({
      apiUrl,
      token,
      hostname,
      fetchImpl: fetch,
      idempotencyKey: randomUUID(),
      sha,
      pullNumber,
    }));
  const assessmentId = started?.id;
  if (!assessmentId) {
    fail("GLAV did not return an assessment id.");
    return;
  }

  const snapshot = await waitForScan({
    apiUrl,
    token,
    assessmentId,
    fetchImpl: fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  const finished = scanDidFinish(snapshot.status);
  const findings = finished
    ? await listFindings({
        apiUrl,
        token,
        assessmentId,
        fetchImpl: fetch,
      })
    : [];
  const blocking = findings.filter(isOpenCriticalOrHigh);
  const body = commentBody({
    hostname,
    assessmentId,
    findings,
    failed: blocking.length > 0,
    finished,
  });

  if (owner && repo && pullNumber) {
    await upsertPullRequestComment({
      github: githubRequest,
      owner,
      repo,
      number: pullNumber,
      body,
    });
  } else {
    console.log(body);
  }

  if (!finished) {
    fail("The scan didn't finish.");
    return;
  }
  if (blocking.length > 0) {
    fail("Open Critical or High issues remain.");
  }
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : "The GLAV Action failed.");
});
