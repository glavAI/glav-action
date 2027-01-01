import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  COMMENT_MARKER,
  commentBody,
  commitShaFromEvent,
  findExistingLiteScan,
  findPullRequestNumber,
  hostnameFromUrl,
  isOpenCriticalOrHigh,
  listFindings,
  liteLaunchBody,
  resolvePreviewUrl,
  scanDidFinish,
  startLiteScan,
  upsertPullRequestComment,
  waitForScan,
  wantsPreview,
} from "./lib.mjs";

const LIST_ASSESSMENT_PARAMS = new Set([
  "page",
  "pageSize",
  "targetId",
  "target",
  "status",
  "type",
  "scanMode",
  "search",
  "startedAfter",
  "startedBefore",
  "sort",
  "order",
]);
const LIST_ASSESSMENT_TYPES = new Set(["web_app", "code_review"]);
const LIST_SCAN_MODES = new Set(["quick", "standard", "deep"]);
const LIST_PAGE_SIZES = new Set(["25", "50", "100"]);

function assertAcceptedListQuery(url) {
  const parsed = new URL(url);
  assert.equal(parsed.pathname, "/assessments");
  for (const key of parsed.searchParams.keys()) {
    assert.ok(LIST_ASSESSMENT_PARAMS.has(key), `list API does not accept ${key}`);
  }
  const type = parsed.searchParams.get("type");
  if (type !== null) {
    assert.ok(LIST_ASSESSMENT_TYPES.has(type), `list API rejects type=${type}`);
  }
  const scanMode = parsed.searchParams.get("scanMode");
  if (scanMode !== null) {
    assert.ok(LIST_SCAN_MODES.has(scanMode), `list API rejects scanMode=${scanMode}`);
  }
  const pageSize = parsed.searchParams.get("pageSize");
  if (pageSize !== null) {
    assert.ok(LIST_PAGE_SIZES.has(pageSize), `list API rejects pageSize=${pageSize}`);
  }
}

function liteScan({ id, sha, status, hostname = "preview.example" }) {
  return {
    id,
    type: "quick_scan",
    scanMode: "quick",
    status,
    targets: [hostname],
    context: {
      scopeNotes: `GitHub Action Lite check sha=${sha} pr=7`,
      credentialsNote: "",
    },
  };
}

describe("GLAV Action API calls", () => {
  it("starts a Lite scan with the body POST /assessments accepts", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 201,
        text: async () => JSON.stringify({ id: "assess-1", status: "queued" }),
      };
    };
    const started = await startLiteScan({
      apiUrl: "https://api.glav.ai",
      token: "tok_test",
      hostname: "preview.example",
      fetchImpl,
      idempotencyKey: "11111111-1111-4111-8111-111111111111",
      sha: "a".repeat(40),
      pullNumber: 7,
    });
    assert.equal(started.id, "assess-1");
    assert.equal(calls[0].url, "https://api.glav.ai/assessments");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.headers.Authorization, "Bearer tok_test");
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      type: "quick_scan",
      targets: ["preview.example"],
      sources: [],
      context: {
        scopeNotes: `GitHub Action Lite check sha=${"a".repeat(40)} pr=7`,
        credentialsNote: "",
      },
      budgetCapMinor: 100,
      scanMode: "quick",
      lightTestConsent: { confirmed: true },
      scopeAttestation: { confirmed: true },
    });
    assert.deepEqual(
      JSON.parse(calls[0].init.body),
      liteLaunchBody("preview.example", { sha: "a".repeat(40), pullNumber: 7 }),
    );
  });

  it("reuses an existing Lite scan for the same pull request and SHA", async () => {
    const sha = "c".repeat(40);
    const fetchImpl = async (url) => {
      assertAcceptedListQuery(url);
      const params = new URL(url).searchParams;
      assert.equal(params.get("type"), null);
      assert.equal(params.get("target"), "preview.example");
      assert.equal(params.get("scanMode"), "quick");
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            items: [liteScan({ id: "assess-existing", sha, status: "completed" })],
            total: 1,
            page: 1,
            pageSize: 100,
          }),
      };
    };
    const existing = await findExistingLiteScan({
      apiUrl: "https://api.glav.ai",
      token: "tok_test",
      hostname: "preview.example",
      sha,
      fetchImpl,
    });
    assert.equal(existing.id, "assess-existing");
  });

  it("starts a new scan when the matching SHA scan failed or was cancelled", async () => {
    const sha = "c".repeat(40);
    for (const status of ["failed", "stopped"]) {
      const fetchImpl = async (url) => {
        assertAcceptedListQuery(url);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              items: [liteScan({ id: `assess-${status}`, sha, status })],
              total: 1,
              page: 1,
              pageSize: 100,
            }),
        };
      };
      const existing = await findExistingLiteScan({
        apiUrl: "https://api.glav.ai",
        token: "tok_test",
        hostname: "preview.example",
        sha,
        fetchImpl,
      });
      assert.equal(existing, null);
    }
  });

  it("reuses a queued or running Lite scan for the same SHA", async () => {
    const sha = "c".repeat(40);
    for (const status of ["queued", "running"]) {
      const fetchImpl = async (url) => {
        assertAcceptedListQuery(url);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              items: [liteScan({ id: `assess-${status}`, sha, status })],
              total: 1,
              page: 1,
              pageSize: 100,
            }),
        };
      };
      const existing = await findExistingLiteScan({
        apiUrl: "https://api.glav.ai",
        token: "tok_test",
        hostname: "preview.example",
        sha,
        fetchImpl,
      });
      assert.equal(existing.id, `assess-${status}`);
    }
  });

  it("polls assessment status until the scan finishes", async () => {
    const statuses = ["running", "completed"];
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ status: statuses.shift() }),
    });
    const snapshot = await waitForScan({
      apiUrl: "https://api.glav.ai",
      token: "tok_test",
      assessmentId: "assess-1",
      fetchImpl,
      sleep: async () => {},
    });
    assert.equal(snapshot.status, "completed");
  });

  it("pages through findings and flags open Critical or High issues", async () => {
    const fetchImpl = async (url) => {
      const page = new URL(url).searchParams.get("page");
      const items =
        page === "1"
          ? [{ title: "A", severity: "low", status: "new", locked: false }]
          : [{ title: "B", severity: "critical", status: "new", locked: false }];
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ items, total: 2, page: Number(page), pageSize: 100 }),
      };
    };
    const findings = await listFindings({
      apiUrl: "https://api.glav.ai",
      token: "tok_test",
      assessmentId: "assess-1",
      fetchImpl,
    });
    assert.equal(findings.length, 2);
    assert.equal(findings.filter(isOpenCriticalOrHigh).length, 1);
  });

  it("builds one comment with the paid-plan UTM link", () => {
    const body = commentBody({
      hostname: "preview.example",
      assessmentId: "assess-1",
      findings: [{ title: "XSS", severity: "high", status: "new" }],
      failed: true,
      finished: true,
    });
    assert.match(body, /utm_source=github-action/);
    assert.match(body, /XSS/);
    assert.match(body, new RegExp(COMMENT_MARKER));
  });

  it("never reports a clean result when the scan did not finish", () => {
    assert.equal(scanDidFinish("completed"), true);
    assert.equal(scanDidFinish("budget_capped"), false);
    assert.equal(scanDidFinish("budget_exceeded"), false);
    assert.equal(scanDidFinish("failed"), false);
    const body = commentBody({
      hostname: "preview.example",
      assessmentId: "assess-1",
      findings: [],
      failed: false,
      finished: false,
    });
    assert.match(body, /scan didn't finish/);
    assert.doesNotMatch(body, /No open Critical or High issues remain/);
  });
});

describe("preview URL helpers", () => {
  it("treats preview as a request to use the preview URL", () => {
    assert.equal(wantsPreview("preview", "false"), true);
    assert.equal(wantsPreview("https://app.example", "true"), true);
    assert.equal(
      hostnameFromUrl("https://deploy-preview-3--shop.netlify.app/"),
      "deploy-preview-3--shop.netlify.app",
    );
  });

  it("uses the pull request head SHA instead of the merge commit", () => {
    const sha = commitShaFromEvent(
      {
        pull_request: { head: { sha: "d".repeat(40) }, number: 4 },
      },
      "e".repeat(40),
    );
    assert.equal(sha, "d".repeat(40));
  });

  it("uses the deployed SHA on a deployment_status event", () => {
    const sha = commitShaFromEvent(
      { deployment: { sha: "f".repeat(40) }, deployment_status: { state: "success" } },
      "0".repeat(40),
    );
    assert.equal(sha, "f".repeat(40));
  });

  it("finds the open pull request for a deployed SHA", async () => {
    const github = async (path) => {
      assert.equal(path, `/repos/acme/shop/commits/${"f".repeat(40)}/pulls`);
      return [{ number: 12, state: "open", head: { sha: "f".repeat(40) } }];
    };
    const number = await findPullRequestNumber({
      github,
      owner: "acme",
      repo: "shop",
      sha: "f".repeat(40),
      event: { deployment: { sha: "f".repeat(40) } },
    });
    assert.equal(number, 12);
  });

  it("updates the existing GLAV pull request comment", async () => {
    const calls = [];
    const github = async (path, init) => {
      calls.push({ path, init });
      if (path.includes("/comments?")) {
        return [{ id: 99, body: `${COMMENT_MARKER}\nold` }];
      }
      return { id: 99 };
    };
    await upsertPullRequestComment({
      github,
      owner: "acme",
      repo: "shop",
      number: 12,
      body: `${COMMENT_MARKER}\nnew`,
    });
    assert.equal(calls[1].path, "/repos/acme/shop/issues/comments/99");
    assert.equal(calls[1].init.method, "PATCH");
  });

  it("reads a Netlify deploy-preview commit status", async () => {
    const github = async (path) => {
      if (path.includes("/deployments?")) return [];
      if (path.includes("/status")) {
        return {
          statuses: [
            {
              context: "netlify/shop/deploy-preview",
              state: "success",
              target_url: "https://deploy-preview-7--shop.netlify.app",
            },
          ],
        };
      }
      return [];
    };
    const url = await resolvePreviewUrl({
      github,
      owner: "acme",
      repo: "shop",
      sha: "a".repeat(40),
      event: {},
    });
    assert.equal(url, "https://deploy-preview-7--shop.netlify.app");
  });

  it("reads a Railway preview deployment and skips the dashboard URL", async () => {
    const github = async (path) => {
      if (path.includes("/deployments?")) {
        return [
          {
            id: 3,
            sha: "b".repeat(40),
            environment: "Preview",
            creator: { login: "railway-app[bot]", type: "Bot" },
          },
        ];
      }
      if (path.includes("/deployments/3/statuses")) {
        return [
          {
            id: 1,
            created_at: "2026-01-01T00:00:00Z",
            state: "success",
            environment_url: "https://web-shop-pr-3.up.railway.app",
            creator: { login: "railway-app[bot]", type: "Bot" },
          },
        ];
      }
      return [];
    };
    const url = await resolvePreviewUrl({
      github,
      owner: "acme",
      repo: "shop",
      sha: "b".repeat(40),
      event: {},
    });
    assert.equal(url, "https://web-shop-pr-3.up.railway.app");
  });

  it("never uses a production deployment as the preview", async () => {
    const github = async (path) => {
      if (path.includes("/deployments?")) {
        return [
          {
            id: 8,
            sha: "c".repeat(40),
            environment: "Production",
            production_environment: true,
            creator: { login: "vercel[bot]", type: "Bot" },
          },
        ];
      }
      if (path.includes("/deployments/8/statuses")) {
        return [
          {
            id: 1,
            created_at: "2026-01-01T00:00:00Z",
            state: "success",
            environment: "Production",
            environment_url: "https://shop.example.com",
            creator: { login: "vercel[bot]", type: "Bot" },
          },
        ];
      }
      if (path.includes("/status")) return { statuses: [] };
      return [];
    };
    const url = await resolvePreviewUrl({
      github,
      owner: "acme",
      repo: "shop",
      sha: "c".repeat(40),
      event: {
        deployment: {
          sha: "c".repeat(40),
          environment: "Production",
          production_environment: true,
        },
        deployment_status: {
          state: "success",
          environment: "Production",
          environment_url: "https://shop.example.com",
        },
      },
    });
    assert.equal(url, null);
  });

  it("uses a Vercel preview deployment for the commit", async () => {
    const github = async (path) => {
      if (path.includes("/deployments?")) {
        return [
          {
            id: 9,
            sha: "d".repeat(40),
            environment: "Preview",
            creator: { login: "vercel[bot]", type: "Bot" },
          },
        ];
      }
      if (path.includes("/deployments/9/statuses")) {
        return [
          {
            id: 1,
            created_at: "2026-01-01T00:00:00Z",
            state: "success",
            environment: "Preview",
            environment_url: "https://shop-git-pr-9.vercel.app",
            creator: { login: "vercel[bot]", type: "Bot" },
          },
        ];
      }
      return [];
    };
    const url = await resolvePreviewUrl({
      github,
      owner: "acme",
      repo: "shop",
      sha: "d".repeat(40),
      event: {},
    });
    assert.equal(url, "https://shop-git-pr-9.vercel.app");
  });
});
