import assert from "node:assert/strict";
import { test } from "node:test";
import {
  armAutoMerge,
  productionBranches,
  cursorAppGrantBlocksCreate,
  cursorAppSlugs,
  formatCursorAppGrant,
  globToRegExp,
  grantCursorGithubApp,
  installationIsCursor,
  markPullRequestReady,
  parseGithubRepoUrl,
  parseOwnerReview,
  parsePullRequestUrl,
  patchLines,
  resolveGithubToken,
  underHeading,
} from "./github.js";

test("parsePullRequestUrl: github.com PR URLs", () => {
  assert.deepEqual(parsePullRequestUrl("https://github.com/acme/web/pull/14"), {
    owner: "acme",
    repo: "web",
    number: 14,
  });
  assert.deepEqual(parsePullRequestUrl("https://github.com/acme/web/pull/14/files"), {
    owner: "acme",
    repo: "web",
    number: 14,
  });
  assert.equal(parsePullRequestUrl("https://github.com/acme/web"), undefined);
  assert.equal(parsePullRequestUrl("https://gitlab.com/acme/web/-/merge_requests/3"), undefined);
});

test("markPullRequestReady: looks up the node id, then runs the mutation", async () => {
  const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
    calls.push(body);
    if (body.query.includes("pullRequest(number")) {
      return new Response(JSON.stringify({ data: { repository: { pullRequest: { id: "PR_1", isDraft: true } } } }));
    }
    return new Response(JSON.stringify({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } }));
  };

  const result = await markPullRequestReady("https://github.com/acme/web/pull/14", "ghp_x", fetchImpl);
  assert.equal(result, "marked");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]?.variables, { owner: "acme", repo: "web", number: 14 });
  assert.deepEqual(calls[1]?.variables, { id: "PR_1" });
});

function armFetch(opts: {
  base?: string;
  allowed?: boolean;
  armed?: boolean;
  workflow?: string;
  mutationError?: string;
  /** Body of .github/owner-review on the base branch; absent = 404. */
  ownerReview?: string;
  ownerReviewStatus?: number;
  files?: Array<{ filename: string; previous_filename?: string; status?: string; patch?: string }>;
  /** File contents at the PR head, by path. */
  head?: Record<string, string>;
}) {
  const mutations: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/contents/.github/owner-review")) {
      if (opts.ownerReviewStatus) return new Response("", { status: opts.ownerReviewStatus });
      return opts.ownerReview === undefined ? new Response("Not Found", { status: 404 }) : new Response(opts.ownerReview);
    }
    if (/\/pulls\/14\/files\?/.test(u)) return new Response(JSON.stringify(opts.files ?? []));
    const atHead = /\/contents\/(.+)\?ref=HEAD_SHA$/.exec(u);
    if (atHead) {
      const body = opts.head?.[decodeURI(atHead[1] ?? "")];
      return body === undefined ? new Response("Not Found", { status: 404 }) : new Response(body);
    }
    if (u.endsWith("/contents/.github/workflows")) {
      return opts.workflow === undefined
        ? new Response("[]")
        : new Response(JSON.stringify([{ name: "auto.yml", path: ".github/workflows/auto.yml" }]));
    }
    if (u.includes("/contents/.github/workflows/")) return new Response(opts.workflow ?? "");
    const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
    if (body.query.includes("enablePullRequestAutoMerge")) {
      mutations.push(body.variables);
      return new Response(
        JSON.stringify(opts.mutationError ? { errors: [{ message: opts.mutationError }] } : { data: { enablePullRequestAutoMerge: {} } }),
      );
    }
    return new Response(
      JSON.stringify({
        data: {
          repository: {
            autoMergeAllowed: opts.allowed ?? true,
            squashMergeAllowed: true,
            mergeCommitAllowed: true,
            pullRequest: {
              id: "PR_1",
              baseRefName: opts.base ?? "develop",
              headRefOid: "HEAD_SHA",
              autoMergeRequest: opts.armed ? { enabledAt: "2026-10-03" } : null,
            },
          },
        },
      }),
    );
  };
  return { fetchImpl, mutations };
}

const PR = "https://github.com/acme/web/pull/14";

test("armAutoMerge: arms squash auto-merge when the repo allows it", async () => {
  const { fetchImpl, mutations } = armFetch({});
  assert.equal(await armAutoMerge(PR, "ghp_x", fetchImpl), "armed");
  assert.deepEqual(mutations, [{ id: "PR_1", method: "SQUASH" }]);
});

test("armAutoMerge: leaves a repo's own auto-merge gate in charge", async () => {
  const { fetchImpl, mutations } = armFetch({ workflow: "run: gh pr merge --auto --squash \"$PR\"" });
  assert.equal(await armAutoMerge(PR, "ghp_x", fetchImpl), "repo-managed");
  assert.equal(mutations.length, 0);
});

test("armAutoMerge: never merges a PR with nothing to wait for", async () => {
  assert.equal(await armAutoMerge(PR, "ghp_x", armFetch({ allowed: false }).fetchImpl), "not-allowed");
  assert.equal(await armAutoMerge(PR, "ghp_x", armFetch({ armed: true }).fetchImpl), "already-armed");
  const clean = armFetch({ mutationError: "Pull request Pull request is in clean status" });
  assert.equal(await armAutoMerge(PR, "ghp_x", clean.fetchImpl), "no-required-checks");
});

test("armAutoMerge: a PR against main is never armed, even with checks and auto-merge on", async () => {
  const { fetchImpl, mutations } = armFetch({ base: "main" });
  assert.equal(await armAutoMerge(PR, "ghp_x", fetchImpl), "production-branch");
  assert.equal(mutations.length, 0);
});

test("globToRegExp: anchored files, directories, names at any depth, and stars", () => {
  const config = globToRegExp("/src/config.ts");
  assert.ok(config.test("src/config.ts"));
  assert.ok(!config.test("src/config.tsx"));
  assert.ok(!config.test("lib/src/config.ts"));
  const legal = globToRegExp("/docs/legal/");
  assert.ok(legal.test("docs/legal/terms.md"));
  assert.ok(legal.test("docs/legal/old/terms.md"));
  assert.ok(!legal.test("docs/legalese.md"));
  assert.ok(!legal.test("docs/legal"));
  const spec = globToRegExp("SPEC.md");
  assert.ok(spec.test("SPEC.md") && spec.test("pkg/SPEC.md"));
  assert.ok(!spec.test("SPECxmd"));
  const sql = globToRegExp("src/**/*.sql");
  assert.ok(sql.test("src/db/migrations/0051.sql") && sql.test("src/x.sql"));
  assert.ok(!sql.test("src/db/x.sqlite"));
  assert.ok(globToRegExp("*.md").test("docs/a.md"));
});

test("parseOwnerReview: comments, a heading prefix, and a tail that is not a heading", () => {
  const rules = parseOwnerReview("# owner decides\n\n/src/config.ts\n/SPEC.md ## 9.\n/README.md fees\n");
  assert.deepEqual(
    rules.map((r) => [r.pattern, r.heading]),
    [
      ["/src/config.ts", undefined],
      ["/SPEC.md", "## 9."],
      ["/README.md", undefined],
    ],
  );
});

test("patchLines: added lines in the new file, removed lines placed before their spot", () => {
  const patch = "@@ -1,3 +1,4 @@\n a\n-b\n+B\n+C\n c\n\\ No newline at end of file";
  assert.deepEqual(patchLines(patch), { added: [2, 3], removedAt: [1], removedText: ["b"] });
});

const SPEC = ["# Spec", "## 8. Scope", "line a", "line b", "## 9. Payments", "intro", "### 9.3 Fees", "fee line", "## 10. Messaging", "msg line"];

test("underHeading: a subsection belongs to its section; the next section ends it", () => {
  assert.equal(underHeading(SPEC, 8, "## 9."), true);
  assert.equal(underHeading(SPEC, 5, "## 9."), true);
  assert.equal(underHeading(SPEC, 3, "## 9."), false);
  assert.equal(underHeading(SPEC, 10, "## 9."), false);
  assert.equal(underHeading(SPEC, 0, "## 9."), false);
});

const GUARD = "# owner decides\n/src/config.ts\n/docs/legal/\n/SPEC.md ## 9.\n";

test("armAutoMerge: a PR that changes an owner path is left for the owner", async () => {
  const { fetchImpl, mutations } = armFetch({ ownerReview: GUARD, files: [{ filename: "src/config.ts", patch: "@@ -1 +1 @@\n-a\n+b" }] });
  assert.equal(await armAutoMerge(PR, "ghp_x", fetchImpl), "owner-review");
  assert.equal(mutations.length, 0);
});

test("armAutoMerge: a PR outside the owner paths still arms", async () => {
  const { fetchImpl, mutations } = armFetch({ ownerReview: GUARD, files: [{ filename: "src/routes/coach.ts", patch: "@@ -1 +1 @@\n-a\n+b" }] });
  assert.equal(await armAutoMerge(PR, "ghp_x", fetchImpl), "armed");
  assert.equal(mutations.length, 1);
});

test("armAutoMerge: SPEC.md counts only inside section 9, including a removed section heading", async () => {
  const head = { "SPEC.md": SPEC.join("\n") };
  const outside = armFetch({ ownerReview: GUARD, head, files: [{ filename: "SPEC.md", patch: "@@ -3,1 +3,1 @@\n-line A\n+line a" }] });
  assert.equal(await armAutoMerge(PR, "ghp_x", outside.fetchImpl), "armed");

  const inside = armFetch({ ownerReview: GUARD, head, files: [{ filename: "SPEC.md", patch: "@@ -8,1 +8,1 @@\n-fee 15%\n+fee line" }] });
  assert.equal(await armAutoMerge(PR, "ghp_x", inside.fetchImpl), "owner-review");
  assert.equal(inside.mutations.length, 0);

  const withoutNine = ["# Spec", "## 8. Scope", "line a", "line b", "## 10. Messaging", "msg line"].join("\n");
  const dropped = armFetch({
    ownerReview: GUARD,
    head: { "SPEC.md": withoutNine },
    files: [{ filename: "SPEC.md", patch: "@@ -4,6 +4,2 @@\n line b\n-## 9. Payments\n-intro\n-### 9.3 Fees\n-fee line\n ## 10. Messaging" }],
  });
  assert.equal(await armAutoMerge(PR, "ghp_x", dropped.fetchImpl), "owner-review");
});

test("armAutoMerge: a file moved out of an owner path, or a section rule with no patch, is left for the owner", async () => {
  const moved = armFetch({ ownerReview: GUARD, files: [{ filename: "docs/terms.md", previous_filename: "docs/legal/terms.md", status: "renamed" }] });
  assert.equal(await armAutoMerge(PR, "ghp_x", moved.fetchImpl), "owner-review");
  const big = armFetch({ ownerReview: GUARD, files: [{ filename: "SPEC.md" }] });
  assert.equal(await armAutoMerge(PR, "ghp_x", big.fetchImpl), "owner-review");
});

test("armAutoMerge: when the owner list cannot be read, it throws and arms nothing", async () => {
  const { fetchImpl, mutations } = armFetch({ ownerReviewStatus: 500 });
  await assert.rejects(armAutoMerge(PR, "ghp_x", fetchImpl), /owner-review: HTTP 500/);
  assert.equal(mutations.length, 0);
});

test("productionBranches: defaults, override, and none", () => {
  assert.deepEqual(productionBranches({}), ["main", "master"]);
  assert.deepEqual(productionBranches({ SLACK_NO_AUTOMERGE_BRANCHES: "main, release" }), ["main", "release"]);
  assert.deepEqual(productionBranches({ SLACK_NO_AUTOMERGE_BRANCHES: "none" }), []);
});

test("markPullRequestReady: already-ready PR is a no-op", async () => {
  const fetchImpl: typeof fetch = async () =>
    new Response(JSON.stringify({ data: { repository: { pullRequest: { id: "PR_1", isDraft: false } } } }));
  assert.equal(await markPullRequestReady("https://github.com/acme/web/pull/14", "ghp_x", fetchImpl), "already-ready");
});

test("markPullRequestReady: GraphQL errors surface as thrown errors", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ errors: [{ message: "Resource not accessible" }] }));
  await assert.rejects(
    () => markPullRequestReady("https://github.com/acme/web/pull/14", "ghp_x", fetchImpl),
    /Resource not accessible/,
  );
});

test("parseGithubRepoUrl: owner/repo, not PRs", () => {
  assert.deepEqual(parseGithubRepoUrl("https://github.com/acme/web"), { owner: "acme", repo: "web" });
  assert.deepEqual(parseGithubRepoUrl("https://github.com/acme/web.git"), { owner: "acme", repo: "web" });
  assert.equal(parseGithubRepoUrl("https://github.com/acme/web/pull/14"), undefined);
  assert.equal(parseGithubRepoUrl("https://gitlab.com/acme/web"), undefined);
});

test("cursor app slug matching", () => {
  assert.deepEqual(cursorAppSlugs({}), ["cursor"]);
  assert.deepEqual(cursorAppSlugs({ CURSOR_GITHUB_APP_SLUG: "cursor-ai, anysphere" }), ["cursor-ai", "anysphere"]);
  assert.equal(installationIsCursor("cursor", ["cursor"]), true);
  assert.equal(installationIsCursor("cursor-ai", ["cursor"]), true);
  assert.equal(installationIsCursor("anysphere", ["cursor"]), false);
});

test("resolveGithubToken: env wins, then gh auth token", () => {
  assert.equal(resolveGithubToken({ GITHUB_TOKEN: "ghp_a" }), "ghp_a");
  assert.equal(resolveGithubToken({ GH_TOKEN: "ghp_b" }), "ghp_b");
  assert.equal(
    resolveGithubToken({}, (file, args) => {
      assert.equal(file, "gh");
      assert.deepEqual(args, ["auth", "token"]);
      return "ghp_cli\n";
    }),
    "ghp_cli",
  );
  assert.equal(resolveGithubToken({}), undefined);
});

test("grantCursorGithubApp: All repositories means inherited", async () => {
  const fetchImpl: typeof fetch = async (url) => {
    assert.match(String(url), /user\/installations/);
    return new Response(
      JSON.stringify({ installations: [{ id: 9, app_slug: "cursor", repository_selection: "all" }] }),
    );
  };
  const g = await grantCursorGithubApp("https://github.com/acme/web", { token: "ghp_x", fetchImpl });
  assert.deepEqual(g, { status: "inherited", installationId: 9 });
  assert.match(formatCursorAppGrant(g), /All repositories/);
});

test("grantCursorGithubApp: selected install adds the repo", async () => {
  const urls: string[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    urls.push(`${init?.method ?? "GET"} ${url}`);
    const u = String(url);
    if (u.includes("/user/installations?") || u.endsWith("/user/installations")) {
      return new Response(
        JSON.stringify({ installations: [{ id: 9, app_slug: "cursor", repository_selection: "selected" }] }),
      );
    }
    if (u.includes("/repos/acme/web")) return new Response(JSON.stringify({ id: 42 }));
    if (u.includes("/user/installations/9/repositories/42")) return new Response(null, { status: 204 });
    return new Response("nope", { status: 404 });
  };
  const g = await grantCursorGithubApp("https://github.com/acme/web", { token: "ghp_x", fetchImpl });
  assert.deepEqual(g, { status: "added", installationId: 9 });
  assert.equal(urls.at(-1), "PUT https://api.github.com/user/installations/9/repositories/42");
});

test("grantCursorGithubApp: no Cursor install", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ installations: [] }));
  assert.equal((await grantCursorGithubApp("https://github.com/acme/web", { token: "ghp_x", fetchImpl })).status, "missing-app");
});

test("grantCursorGithubApp: no token", async () => {
  assert.equal((await grantCursorGithubApp("https://github.com/acme/web")).status, "no-token");
});

test("grantCursorGithubApp: classic gh token cannot list installations", async () => {
  const fetchImpl: typeof fetch = async () =>
    new Response(JSON.stringify({ message: "You must authenticate with an access token authorized to a GitHub App" }), {
      status: 403,
    });
  const g = await grantCursorGithubApp("https://github.com/acme/web", { token: "gho_x", fetchImpl });
  assert.equal(g.status, "unknown");
  assert.equal(cursorAppGrantBlocksCreate(g), false);
  assert.equal(cursorAppGrantBlocksCreate({ status: "missing-app" }), true);
  assert.equal(cursorAppGrantBlocksCreate({ status: "inherited", installationId: 1 }), false);
});
