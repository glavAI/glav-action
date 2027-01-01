const OPEN_STATUSES = new Set(["new", "confirmed"]);
const BLOCKING = new Set(["critical", "high"]);
const TERMINAL = new Set([
  "completed",
  "stopped",
  "budget_exceeded",
  "budget_capped",
  "failed",
]);
const PAID_PLAN_URL = "https://glav.ai/pricing?utm_source=github-action";
const PREVIEW_BOTS = new Set(["vercel[bot]", "netlify[bot]", "railway-app[bot]"]);
const REUSABLE_SCAN_STATUSES = new Set(["queued", "running", "completed"]);
export const COMMENT_MARKER = "<!-- glav-github-action -->";

export function hostnameFromUrl(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  try {
    const url = new URL(text.includes("://") ? text : `https://${text}`);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    return url.hostname.toLowerCase().replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

export function wantsPreview(targetUrl, usePreviewUrl) {
  if (String(usePreviewUrl).toLowerCase() === "true") return true;
  const value = String(targetUrl ?? "").trim().toLowerCase();
  return value === "" || value === "preview";
}

export function commitShaFromEvent(event, fallbackSha) {
  const pullHead = event?.pull_request?.head?.sha;
  if (typeof pullHead === "string" && pullHead.trim()) return pullHead.trim();
  const deployed =
    event?.deployment?.sha ||
    event?.deployment_status?.deployment?.sha ||
    event?.deployment_status?.sha;
  if (typeof deployed === "string" && deployed.trim()) return deployed.trim();
  return String(fallbackSha ?? "").trim();
}

export function scanMarker({ sha, pullNumber }) {
  const parts = ["GitHub Action Lite check"];
  if (sha) parts.push(`sha=${sha}`);
  if (pullNumber) parts.push(`pr=${pullNumber}`);
  return parts.join(" ");
}

export function liteLaunchBody(hostname, { sha, pullNumber } = {}) {
  return {
    type: "quick_scan",
    targets: [hostname],
    sources: [],
    context: {
      scopeNotes: scanMarker({ sha, pullNumber }),
      credentialsNote: "",
    },
    budgetCapMinor: 100,
    scanMode: "quick",
    lightTestConsent: { confirmed: true },
    scopeAttestation: { confirmed: true },
  };
}

export function scanDidFinish(status) {
  return status === "completed";
}

export function isOpenCriticalOrHigh(finding) {
  if (!finding || finding.locked === true) return false;
  return OPEN_STATUSES.has(finding.status) && BLOCKING.has(finding.severity);
}

export function commentBody({ hostname, assessmentId, findings, failed, finished }) {
  const lines = [COMMENT_MARKER, "## GLAV Lite check", "", `Tested \`${hostname}\`.`, ""];
  if (!finished) {
    lines.push("The scan didn't finish.");
  } else if (findings.length === 0) {
    lines.push("No issues were reported.");
  } else {
    lines.push("Issues found:");
    for (const finding of findings) {
      const title = plain(finding.title ?? "Untitled");
      const severity = plain(finding.severity ?? "unknown");
      const status = plain(finding.status ?? "unknown");
      lines.push(`- **${severity}** · ${status} · ${title}`);
    }
  }
  lines.push("");
  if (!finished) {
    lines.push("This check did not pass because the scan didn't finish.");
  } else {
    lines.push(
      failed
        ? "This check failed because open Critical or High issues remain."
        : "No open Critical or High issues remain.",
    );
  }
  lines.push("");
  lines.push(`[Upgrade to the paid plan](${PAID_PLAN_URL})`);
  if (assessmentId) {
    lines.push("");
    lines.push(`Assessment: \`${assessmentId}\``);
  }
  return lines.join("\n");
}

export function plain(value) {
  return String(value).replace(/[`*_#[\]()]/g, "").slice(0, 200);
}

export async function glavRequest({ apiUrl, token, method, path, body, fetchImpl, idempotencyKey }) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const response = await fetchImpl(`${apiUrl.replace(/\/$/, "")}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { message: text };
    }
  }
  if (!response.ok) {
    const message =
      parsed && typeof parsed.message === "string" ? parsed.message : `HTTP ${response.status}`;
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return parsed;
}

export async function startLiteScan({
  apiUrl,
  token,
  hostname,
  fetchImpl,
  idempotencyKey,
  sha,
  pullNumber,
}) {
  return glavRequest({
    apiUrl,
    token,
    method: "POST",
    path: "/assessments",
    body: liteLaunchBody(hostname, { sha, pullNumber }),
    fetchImpl,
    idempotencyKey,
  });
}

export function isReusableScan(status) {
  return REUSABLE_SCAN_STATUSES.has(status);
}

export async function findExistingLiteScan({ apiUrl, token, hostname, sha, fetchImpl }) {
  if (!sha) return null;
  let page = 1;
  for (;;) {
    const params = new URLSearchParams({
      target: hostname,
      scanMode: "quick",
      page: String(page),
      pageSize: "100",
    });
    const body = await glavRequest({
      apiUrl,
      token,
      method: "GET",
      path: `/assessments?${params.toString()}`,
      fetchImpl,
    });
    const items = Array.isArray(body?.items) ? body.items : [];
    for (const item of items) {
      if (!matchesLiteScan(item, hostname, sha)) continue;
      if (!isReusableScan(item.status)) continue;
      return item;
    }
    const total = typeof body?.total === "number" ? body.total : items.length;
    if (items.length === 0 || items.length < 100 || page * 100 >= total) return null;
    page += 1;
  }
}

function matchesLiteScan(item, hostname, sha) {
  if (!item?.id) return false;
  if (item.type !== "quick_scan") return false;
  const targets = Array.isArray(item.targets) ? item.targets : [];
  if (!targets.includes(hostname)) return false;
  const notes = item?.context?.scopeNotes;
  return typeof notes === "string" && notes.includes(`sha=${sha}`);
}

export async function waitForScan({ apiUrl, token, assessmentId, fetchImpl, sleep }) {
  for (;;) {
    const snapshot = await glavRequest({
      apiUrl,
      token,
      method: "GET",
      path: `/assessments/${assessmentId}/status`,
      fetchImpl,
    });
    if (snapshot && TERMINAL.has(snapshot.status)) return snapshot;
    await sleep(15_000);
  }
}

export async function listFindings({ apiUrl, token, assessmentId, fetchImpl }) {
  const items = [];
  let page = 1;
  for (;;) {
    const body = await glavRequest({
      apiUrl,
      token,
      method: "GET",
      path: `/assessments/${assessmentId}/findings?page=${page}&pageSize=100`,
      fetchImpl,
    });
    const batch = Array.isArray(body?.items) ? body.items : [];
    items.push(...batch);
    const total = typeof body?.total === "number" ? body.total : items.length;
    if (items.length >= total || batch.length === 0) return items;
    page += 1;
  }
}

export function isPreviewDeployment(deployment, status) {
  if (deployment?.production_environment === true) return false;
  const deploymentName = String(deployment?.environment || "")
    .trim()
    .toLowerCase();
  const statusName = String(status?.environment || "")
    .trim()
    .toLowerCase();
  if (deploymentName === "production" || deploymentName === "prod") return false;
  if (statusName === "production" || statusName === "prod") return false;
  const name = statusName || deploymentName;
  return Boolean(name) && name.includes("preview");
}

export async function resolvePreviewUrl({ github, owner, repo, sha, event }) {
  if (isPreviewDeployment(event?.deployment, event?.deployment_status)) {
    const fromEvent =
      event?.deployment_status?.environment_url ||
      event?.deployment_status?.target_url ||
      event?.deployment?.payload?.web_url;
    if (typeof fromEvent === "string" && usablePreviewUrl(fromEvent)) return fromEvent;
  }

  const deployments = await github(`/repos/${owner}/${repo}/deployments?sha=${sha}&per_page=100`);
  const urls = [];
  for (const deployment of Array.isArray(deployments) ? deployments : []) {
    const login = deployment?.creator?.login;
    if (!PREVIEW_BOTS.has(login) || deployment?.creator?.type !== "Bot") continue;
    if (deployment?.sha !== sha) continue;
    const statuses = await github(
      `/repos/${owner}/${repo}/deployments/${deployment.id}/statuses?per_page=100`,
    );
    const newest = newestStatus(statuses);
    if (!newest || newest.state !== "success") continue;
    if (!isPreviewDeployment(deployment, newest)) continue;
    const url = newest.environment_url || newest.target_url;
    if (typeof url === "string" && usablePreviewUrl(url)) urls.push(url);
  }
  if (urls.length === 0) {
    const combined = await github(`/repos/${owner}/${repo}/commits/${sha}/status`);
    for (const status of combined?.statuses ?? []) {
      const context = String(status?.context ?? "").toLowerCase();
      if (!context.startsWith("netlify/") || !context.includes("deploy-preview")) continue;
      if (status.state !== "success") continue;
      if (typeof status.target_url === "string" && usablePreviewUrl(status.target_url)) {
        urls.push(status.target_url);
      }
    }
  }
  const unique = [...new Set(urls)];
  if (unique.length !== 1) return null;
  return unique[0];
}

export function usablePreviewUrl(url) {
  const host = hostnameFromUrl(url);
  if (!host) return false;
  if (host === "railway.com" || host === "www.railway.com") return false;
  if (host === "railway.app" || host === "www.railway.app") return false;
  if (host.endsWith(".railway.app") && !host.endsWith(".up.railway.app")) return false;
  return true;
}

function newestStatus(statuses) {
  let newest = null;
  for (const status of Array.isArray(statuses) ? statuses : []) {
    if (!newest) {
      newest = status;
      continue;
    }
    const left = `${status.created_at ?? ""}:${status.id ?? 0}`;
    const right = `${newest.created_at ?? ""}:${newest.id ?? 0}`;
    if (left > right) newest = status;
  }
  return newest;
}

export async function findPullRequestNumber({ github, owner, repo, sha, event }) {
  const fromEvent = event?.pull_request?.number ?? event?.issue?.number;
  if (typeof fromEvent === "number") return fromEvent;
  if (!sha) return null;
  const pulls = await github(`/repos/${owner}/${repo}/commits/${sha}/pulls`);
  const open = (Array.isArray(pulls) ? pulls : []).filter(
    (pull) => pull?.state === "open" && typeof pull?.number === "number",
  );
  const matchingHead = open.find((pull) => pull?.head?.sha === sha);
  return matchingHead?.number ?? open[0]?.number ?? null;
}

export async function upsertPullRequestComment({ github, owner, repo, number, body }) {
  let page = 1;
  const seenPages = new Set();
  for (;;) {
    const comments = await github(
      `/repos/${owner}/${repo}/issues/${number}/comments?per_page=100&page=${page}`,
    );
    const batch = Array.isArray(comments) ? comments : [];
    const existing = batch.find(
      (comment) => typeof comment?.body === "string" && comment.body.includes(COMMENT_MARKER),
    );
    if (existing?.id) {
      return github(`/repos/${owner}/${repo}/issues/comments/${existing.id}`, {
        method: "PATCH",
        body: { body },
      });
    }
    const pageKey = batch.map((comment) => comment?.id ?? "").join(",");
    if (batch.length < 100 || seenPages.has(pageKey)) break;
    seenPages.add(pageKey);
    page += 1;
  }
  return github(`/repos/${owner}/${repo}/issues/${number}/comments`, {
    method: "POST",
    body: { body },
  });
}
