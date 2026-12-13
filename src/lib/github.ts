/**
 * The one thing the bot does on GitHub: flip a Cloud Agent's PR from draft to
 * ready once the verifier says the work is done.
 *
 * Cloud Agents always open PRs as drafts; the SDK has no switch for it. Most
 * repos' auto-merge (and this kit's target-repo-kit workflow) ignore drafts,
 * so without this step every unattended run parks on "someone click Ready".
 * Doing it here, after verify, means a failed verify leaves the PR a draft
 * and a passed one becomes merge-eligible. That is the policy; the repo's
 * own gate (required checks, protected paths) still decides whether it lands.
 *
 * Token requirement: markPullRequestReadyForReview only accepts user-level
 * OAuth tokens (classic PAT with `repo` scope). Fine-grained PATs and App /
 * Actions installation tokens get FORBIDDEN "Resource not accessible" even with
 * Pull requests: write + Contents: read, and there is no REST equivalent.
 * Verified 2026-09-05 against YOLOVibeCode/scholaracle#17.
 */

export interface PullRequestRef {
  owner: string;
  repo: string;
  number: number;
}

export function parsePullRequestUrl(url: string): PullRequestRef | undefined {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:[/?#].*)?$/.exec(url.trim());
  if (!m) return undefined;
  return { owner: m[1] ?? "", repo: m[2] ?? "", number: Number(m[3]) };
}

type GraphQlResponse<T> = { data?: T; errors?: Array<{ message: string }> };

async function graphql<T>(
  token: string,
  query: string,
  variables: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<T> {
  const res = await fetchImpl("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "user-agent": "cloud-agents-slack-bot",
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = (await res.json()) as GraphQlResponse<T>;
  if (json.errors?.length) throw new Error(json.errors.map((e) => e.message).join("; "));
  if (!res.ok || !json.data) throw new Error(`GitHub GraphQL HTTP ${res.status}`);
  return json.data;
}

export type MarkReadyResult = "marked" | "already-ready";

export async function markPullRequestReady(
  prUrl: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<MarkReadyResult> {
  const ref = parsePullRequestUrl(prUrl);
  if (!ref) throw new Error(`Not a github.com pull request URL: ${prUrl}`);

  const lookup = await graphql<{ repository: { pullRequest: { id: string; isDraft: boolean } | null } | null }>(
    token,
    `query($owner: String!, $repo: String!, $number: Int!) {
       repository(owner: $owner, name: $repo) { pullRequest(number: $number) { id isDraft } }
     }`,
    { owner: ref.owner, repo: ref.repo, number: ref.number },
    fetchImpl,
  );
  const pr = lookup.repository?.pullRequest;
  if (!pr) throw new Error(`PR not found: ${prUrl}`);
  if (!pr.isDraft) return "already-ready";

  await graphql(
    token,
    `mutation($id: ID!) {
       markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } }
     }`,
    { id: pr.id },
    fetchImpl,
  );
  return "marked";
}

export type ArmAutoMergeResult =
  | "armed"
  | "already-armed"
  /** The repo has its own workflow that arms auto-merge; its gate decides. */
  | "repo-managed"
  /** "Allow auto-merge" is off in the repo settings. */
  | "not-allowed"
  /** No required checks on the base branch, so there is nothing to wait for; a person merges. */
  | "no-required-checks"
  /** The PR targets a production branch (main/master by default); a person always merges. */
  | "production-branch"
  /** The PR changes a path the repo keeps for its owner (.github/owner-review); the owner merges. */
  | "owner-review";

/** Where a target repo lists what only its owner decides. */
export const OWNER_REVIEW_FILE = ".github/owner-review";

export interface OwnerReviewRule {
  pattern: string;
  re: RegExp;
  /** A markdown heading prefix such as "## 9.": only lines under it count. */
  heading?: string;
}

/**
 * A gitignore-style path pattern as a RegExp over repo-relative paths. A
 * leading "/" or an inner "/" anchors it at the root; otherwise it matches a
 * file name at any depth. A trailing "/" means everything under a directory.
 * "*" and "?" stay within one path segment; "**" crosses segments.
 */
export function globToRegExp(pattern: string): RegExp {
  let p = pattern.trim();
  const dirOnly = p.endsWith("/");
  if (dirOnly) p = p.slice(0, -1);
  const anchored = p.startsWith("/") || p.includes("/");
  if (p.startsWith("/")) p = p.slice(1);
  let out = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === "*" && p[i + 1] === "*") {
      if (p[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${anchored ? "" : "(?:.*/)?"}${out}${dirOnly ? "/.*" : "(?:/.*)?"}$`);
}

/**
 * One rule per line: a path pattern, then optionally a markdown heading
 * prefix (`/SPEC.md ## 9.`). A line that starts with "#" is a comment.
 */
export function parseOwnerReview(text: string): OwnerReviewRule[] {
  const rules: OwnerReviewRule[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [pattern = "", ...rest] = line.split(/\s+/);
    const tail = rest.join(" ");
    // Anything after the path that is not a heading widens the rule to the whole file.
    rules.push({ pattern, re: globToRegExp(pattern), heading: tail.startsWith("#") ? tail : undefined });
  }
  return rules;
}

/**
 * Line numbers a unified-diff patch touches, in the new file. A removed line
 * is placed at the new-file line just before it (0 at the top of the file),
 * and its text is kept so a removed heading can be recognised.
 */
export function patchLines(patch: string): { added: number[]; removedAt: number[]; removedText: string[] } {
  const added: number[] = [];
  const removedAt: number[] = [];
  const removedText: string[] = [];
  let next = 0;
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (line.startsWith("+")) added.push(next++);
    else if (line.startsWith("-")) {
      removedAt.push(next - 1);
      removedText.push(line.slice(1));
    } else if (!line.startsWith("\\")) next++;
  }
  return { added, removedAt, removedText };
}

/** True when 1-based line `lineNo` sits under a heading that starts with `prefix`. */
export function underHeading(lines: string[], lineNo: number, prefix: string): boolean {
  const level = /^#+/.exec(prefix)?.[0].length ?? 0;
  if (!level) return false;
  for (let i = Math.min(lineNo, lines.length) - 1; i >= 0; i--) {
    const m = /^(#{1,6})\s/.exec(lines[i] ?? "");
    if (m && m[1]!.length <= level) return lines[i]!.startsWith(prefix);
  }
  return false;
}

interface PullFile {
  filename: string;
  previous_filename?: string;
  status?: string;
  patch?: string;
}

function restHeaders(token: string, accept = "application/vnd.github+json"): Record<string, string> {
  return { authorization: `Bearer ${token}`, accept, "user-agent": "cloud-agents-slack-bot" };
}

/**
 * What a PR changes that the repo keeps for its owner: "path" or
 * "path ## heading" for each rule it hits. Empty when the repo has no
 * .github/owner-review on the base branch. Read from the base branch, so a
 * PR cannot edit its own way out. When in doubt (no patch, no head commit)
 * it counts as a hit; a failed GitHub call throws, and the caller then
 * leaves the merge to a person.
 */
export async function ownerReviewHits(
  ref: PullRequestRef,
  pr: { baseRefName?: string; headRefOid?: string },
  token: string,
  fetchImpl: typeof fetch,
): Promise<string[]> {
  const repoApi = `https://api.github.com/repos/${ref.owner}/${ref.repo}`;
  const baseRef = pr.baseRefName ? `?ref=${encodeURIComponent(pr.baseRefName)}` : "";
  const guard = await fetchImpl(`${repoApi}/contents/${OWNER_REVIEW_FILE}${baseRef}`, {
    headers: restHeaders(token, "application/vnd.github.raw+json"),
  });
  if (guard.status === 404) return [];
  if (!guard.ok) throw new Error(`reading ${OWNER_REVIEW_FILE}: HTTP ${guard.status}`);
  const rules = parseOwnerReview(await guard.text());
  if (!rules.length) return [];

  const files: PullFile[] = [];
  for (let page = 1; page <= 30; page++) {
    const res = await fetchImpl(`${repoApi}/pulls/${ref.number}/files?per_page=100&page=${page}`, { headers: restHeaders(token) });
    if (!res.ok) throw new Error(`listing PR files: HTTP ${res.status}`);
    const batch = (await res.json()) as PullFile[];
    files.push(...batch);
    if (batch.length < 100) break;
  }

  const hits: string[] = [];
  for (const file of files) {
    const paths = [file.filename, file.previous_filename].filter((p): p is string => Boolean(p));
    for (const rule of rules) {
      if (!paths.some((p) => rule.re.test(p))) continue;
      if (!rule.heading) {
        hits.push(file.filename);
        continue;
      }
      if (!file.patch || !pr.headRefOid) {
        hits.push(`${file.filename} ${rule.heading}`);
        continue;
      }
      const { added, removedAt, removedText } = patchLines(file.patch);
      let head: string[] = [];
      if (file.status !== "removed") {
        const res = await fetchImpl(`${repoApi}/contents/${encodeURI(file.filename)}?ref=${pr.headRefOid}`, {
          headers: restHeaders(token, "application/vnd.github.raw+json"),
        });
        if (!res.ok) throw new Error(`reading ${file.filename} at the PR head: HTTP ${res.status}`);
        head = (await res.text()).split("\n");
      }
      const heading = rule.heading;
      const hit =
        added.some((n) => underHeading(head, n, heading)) ||
        removedAt.some((n) => underHeading(head, n, heading)) ||
        removedText.some((t) => t.startsWith(heading));
      if (hit) hits.push(`${file.filename} ${heading}`);
    }
  }
  return [...new Set(hits)];
}

/**
 * Branches whose merge ships to production. A job PR against one of these is
 * never auto-merged by the bot, whatever the repo's settings say.
 * Override with SLACK_NO_AUTOMERGE_BRANCHES (comma list; "none" disables).
 */
export function productionBranches(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.SLACK_NO_AUTOMERGE_BRANCHES?.trim();
  if (raw?.toLowerCase() === "none") return [];
  return (raw ? raw.split(/[,\s]+/) : ["main", "master"]).map((b) => b.trim()).filter(Boolean);
}

const ARMS_AUTO_MERGE_RE = /merge\s+--auto|enablePullRequestAutoMerge/;

async function repoArmsItsOwnAutoMerge(ref: PullRequestRef, token: string, fetchImpl: typeof fetch): Promise<boolean> {
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "cloud-agents-slack-bot" };
  const base = `https://api.github.com/repos/${ref.owner}/${ref.repo}/contents/.github/workflows`;
  const list = await fetchImpl(base, { headers });
  if (!list.ok) return false;
  const files = (await list.json()) as Array<{ name: string; path: string }>;
  for (const f of Array.isArray(files) ? files : []) {
    if (!/\.ya?ml$/.test(f.name)) continue;
    const res = await fetchImpl(`https://api.github.com/repos/${ref.owner}/${ref.repo}/contents/${f.path}`, {
      headers: { ...headers, accept: "application/vnd.github.raw+json" },
    });
    if (res.ok && ARMS_AUTO_MERGE_RE.test(await res.text())) return true;
  }
  return false;
}

/**
 * Arm GitHub auto-merge on a ready PR so it lands when the base branch's
 * required checks pass. Armed with a user token, the merge is a normal push,
 * so CI and deploys run on the merge commit (an Actions GITHUB_TOKEN would not).
 * Never merges directly: no required checks means a person merges.
 */
export async function armAutoMerge(
  prUrl: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ArmAutoMergeResult> {
  const ref = parsePullRequestUrl(prUrl);
  if (!ref) throw new Error(`Not a github.com pull request URL: ${prUrl}`);

  const lookup = await graphql<{
    repository: {
      autoMergeAllowed: boolean;
      squashMergeAllowed: boolean;
      mergeCommitAllowed: boolean;
      pullRequest: {
        id: string;
        baseRefName?: string;
        headRefOid?: string;
        autoMergeRequest: { enabledAt: string } | null;
      } | null;
    } | null;
  }>(
    token,
    `query($owner: String!, $repo: String!, $number: Int!) {
       repository(owner: $owner, name: $repo) {
         autoMergeAllowed squashMergeAllowed mergeCommitAllowed
         pullRequest(number: $number) { id baseRefName headRefOid autoMergeRequest { enabledAt } }
       }
     }`,
    { owner: ref.owner, repo: ref.repo, number: ref.number },
    fetchImpl,
  );
  const repo = lookup.repository;
  const pr = repo?.pullRequest;
  if (!repo || !pr) throw new Error(`PR not found: ${prUrl}`);
  if (pr.autoMergeRequest) return "already-armed";
  if (pr.baseRefName && productionBranches().includes(pr.baseRefName)) return "production-branch";
  if (await repoArmsItsOwnAutoMerge(ref, token, fetchImpl)) return "repo-managed";
  if (!repo.autoMergeAllowed) return "not-allowed";
  const hits = await ownerReviewHits(ref, pr, token, fetchImpl);
  if (hits.length) {
    console.log(`owner-review ${prUrl}: ${hits.join(", ")}`);
    return "owner-review";
  }

  const mergeMethod = repo.squashMergeAllowed ? "SQUASH" : repo.mergeCommitAllowed ? "MERGE" : "REBASE";
  try {
    await graphql(
      token,
      `mutation($id: ID!, $method: PullRequestMergeMethod!) {
         enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method }) { clientMutationId }
       }`,
      { id: pr.id, method: mergeMethod },
      fetchImpl,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/clean status|protected branch rules not configured/i.test(msg)) return "no-required-checks";
    if (/auto.?merge is not allowed|not enabled for this repository/i.test(msg)) return "not-allowed";
    throw err;
  }
  return "armed";
}

export interface GithubRepoRef {
  owner: string;
  repo: string;
}

/** https://github.com/owner/repo or …/repo.git — not a PR URL. */
export function parseGithubRepoUrl(url: string): GithubRepoRef | undefined {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  if (!m) return undefined;
  if (m[2] === "pull") return undefined;
  return { owner: m[1]!, repo: m[2]! };
}

export function cursorAppSlugs(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.CURSOR_GITHUB_APP_SLUG?.trim();
  if (raw) return raw.split(/[,\s]+/).map((s) => s.toLowerCase()).filter(Boolean);
  return ["cursor"];
}

export function installationIsCursor(appSlug: string | undefined, slugs: string[]): boolean {
  const s = (appSlug ?? "").toLowerCase();
  if (!s) return false;
  return slugs.some((want) => s === want || s.includes(want));
}

export type GhExec = (file: string, args: string[], opts?: { encoding?: BufferEncoding }) => string;

export function resolveGithubToken(
  env: NodeJS.ProcessEnv = process.env,
  exec: GhExec | undefined = undefined,
): string | undefined {
  const fromEnv = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  if (!exec) return undefined;
  try {
    const t = exec("gh", ["auth", "token"], { encoding: "utf8" }).trim();
    return t || undefined;
  } catch {
    return undefined;
  }
}

export type CursorAppGrant =
  | { status: "inherited"; installationId: number }
  | { status: "added"; installationId: number }
  | { status: "already"; installationId: number }
  | { status: "missing-app" }
  | { status: "forbidden"; detail: string }
  | { status: "unknown"; detail: string }
  | { status: "no-token" }
  | { status: "not-a-github-repo"; detail: string };

interface InstallationList {
  installations?: Array<{
    id: number;
    app_slug?: string;
    repository_selection?: string;
  }>;
}

function ghHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "cloud-agents-farm",
  };
}

/**
 * After `gh repo create`, new repos are invisible to Cursor unless the GitHub App
 * is installed with "All repositories" or this repo is added to a selected-repo
 * install. Call this before Agent.create so a farm wave does not pay for a VM
 * that cannot clone.
 */
export async function grantCursorGithubApp(
  repoUrl: string,
  opts: {
    token?: string;
    fetchImpl?: typeof fetch;
    slugs?: string[];
  } = {},
): Promise<CursorAppGrant> {
  const token = opts.token?.trim();
  if (!token) return { status: "no-token" };
  const ref = parseGithubRepoUrl(repoUrl);
  if (!ref) return { status: "not-a-github-repo", detail: repoUrl };
  const fetchImpl = opts.fetchImpl ?? fetch;
  const slugs = opts.slugs ?? cursorAppSlugs();

  const listRes = await fetchImpl("https://api.github.com/user/installations?per_page=100", {
    headers: ghHeaders(token),
  });
  if (listRes.status === 401 || listRes.status === 403) {
    const body = await listRes.text();
    return {
      status: "unknown",
      detail: `list installations HTTP ${listRes.status}${body ? `: ${body.slice(0, 180)}` : ""}`,
    };
  }
  if (!listRes.ok) {
    return { status: "unknown", detail: `list installations HTTP ${listRes.status}` };
  }
  const list = (await listRes.json()) as InstallationList;
  const inst = (list.installations ?? []).find((i) => installationIsCursor(i.app_slug, slugs));
  if (!inst) return { status: "missing-app" };
  if (inst.repository_selection === "all") {
    return { status: "inherited", installationId: inst.id };
  }

  const repoRes = await fetchImpl(`https://api.github.com/repos/${ref.owner}/${ref.repo}`, {
    headers: ghHeaders(token),
  });
  if (!repoRes.ok) {
    return { status: "forbidden", detail: `repo lookup HTTP ${repoRes.status}` };
  }
  const repo = (await repoRes.json()) as { id?: number };
  if (!repo.id) return { status: "forbidden", detail: "repo lookup had no id" };

  const addRes = await fetchImpl(
    `https://api.github.com/user/installations/${inst.id}/repositories/${repo.id}`,
    { method: "PUT", headers: ghHeaders(token) },
  );
  if (addRes.status === 204 || addRes.status === 200) {
    return { status: "added", installationId: inst.id };
  }
  if (addRes.status === 422) {
    return { status: "already", installationId: inst.id };
  }
  const body = await addRes.text();
  return { status: "forbidden", detail: `add repo HTTP ${addRes.status}${body ? `: ${body.slice(0, 200)}` : ""}` };
}

/** True when we *know* Cursor cannot clone this new repo. Unknown/no-token still boot the VM. */
export function cursorAppGrantBlocksCreate(grant: CursorAppGrant): boolean {
  return grant.status === "missing-app" || grant.status === "forbidden" || grant.status === "not-a-github-repo";
}

export function formatCursorAppGrant(grant: CursorAppGrant): string {
  switch (grant.status) {
    case "inherited":
      return "Cursor GitHub App covers this repo (installation is All repositories).";
    case "added":
      return "Added this repo to the Cursor GitHub App installation.";
    case "already":
      return "Repo was already on the Cursor GitHub App installation.";
    case "missing-app":
      return "No Cursor GitHub App installation on this account. Connect GitHub at cursor.com/agents and prefer All repositories so new farm repos inherit access.";
    case "no-token":
      return "No GitHub token; cannot grant the Cursor GitHub App. Set GITHUB_TOKEN or `gh auth login`, then grant the repo at cursor.com/agents.";
    case "unknown":
      return `Could not list GitHub App installations (${grant.detail}). A classic gh token cannot do this. Install the Cursor GitHub App with All repositories so new farm repos inherit access, or grant each repo at cursor.com/agents.`;
    case "not-a-github-repo":
      return `Not a github.com repo URL (${grant.detail}).`;
    case "forbidden":
      return `Could not add this repo to the Cursor GitHub App (${grant.detail}). Grant it at cursor.com/agents or install the app with All repositories.`;
  }
}
