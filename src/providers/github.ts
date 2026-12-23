import type {
  CheckState,
  CheckSummary,
  Comment,
  IssueDetail,
  IssueFilter,
  IssueList,
  IssueSummary,
  MergeMethod,
  PullRequestDetail,
  PullRequestDiff,
  PullRequestFilter,
  PullRequestList,
  PullRequestSummary,
  RepoInfo,
} from "../types.js"
import { run } from "./exec.js"

const REPO_TTL_MS = 60_000
const repoCache = new Map<string, { repo: RepoInfo; expires: number }>()

const PULL_REQUESTS_QUERY = `
query($owner: String!, $name: String!, $states: [PullRequestState!]) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 20, states: $states, orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage }
      nodes {
        number title state isDraft url author { login } headRefName baseRefName reviewDecision
        additions deletions changedFiles createdAt updatedAt
        comments { totalCount }
        labels(first: 20) { nodes { name } }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
  }
}`

const ISSUES_QUERY = `
query($owner: String!, $name: String!, $states: [IssueState!]) {
  repository(owner: $owner, name: $name) {
    issues(first: 20, states: $states, orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage }
      nodes {
        number title state url author { login } createdAt updatedAt
        comments { totalCount }
        labels(first: 20) { nodes { name } }
      }
    }
  }
}`

const ISSUE_FIELDS = "number,title,state,url,author,createdAt,updatedAt,labels,body,assignees,comments"

const PULL_REQUEST_FIELDS =
  "number,title,state,isDraft,url,author,headRefName,baseRefName,labels,reviewDecision,additions,deletions,changedFiles,createdAt,updatedAt,body,mergeable,mergeStateStatus,headRefOid,statusCheckRollup,files,comments,reviews"

const REPO_FIELDS =
  "nameWithOwner,url,defaultBranchRef,isPrivate,hasIssuesEnabled,viewerPermission,viewerDefaultMergeMethod,mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed"

// Desktop's `Diff.FromPatch` throws above 64 files, 10,000 lines in a file, or 2 MiB.
const MAX_DIFF_FILES = 64
const MAX_DIFF_FILE_LINES = 10_000
const MAX_DIFF_BYTES = 1_500_000

function mergeMethods(repo: any): MergeMethod[] {
  if (!["ADMIN", "MAINTAIN", "WRITE"].includes(repo.viewerPermission)) return []
  const methods: MergeMethod[] = []
  if (repo.mergeCommitAllowed) methods.push("merge")
  if (repo.squashMergeAllowed) methods.push("squash")
  if (repo.rebaseMergeAllowed) methods.push("rebase")
  const isDefault = (method: MergeMethod) => method.toUpperCase() === repo.viewerDefaultMergeMethod
  return methods.sort((a, b) => Number(isDefault(b)) - Number(isDefault(a)))
}

export function parseRepoView(json: string, currentBranch: string): RepoInfo {
  const data = JSON.parse(json)
  return {
    host: new URL(data.url).host,
    nameWithOwner: data.nameWithOwner,
    url: data.url,
    defaultBranch: data.defaultBranchRef?.name ?? "",
    ...(currentBranch ? { currentBranch } : {}),
    isPrivate: data.isPrivate,
    issuesEnabled: data.hasIssuesEnabled,
    mergeMethods: mergeMethods(data),
  }
}

/** Deleted accounts have no user. GitHub shows them as "ghost". */
function login(user: any): string {
  return user?.login || "ghost"
}

/** The fields that GraphQL and `gh pr view` return in the same shape. */
function parseBase(data: any) {
  return {
    number: data.number,
    title: data.title,
    state: data.state,
    isDraft: data.isDraft,
    url: data.url,
    author: login(data.author),
    headRefName: data.headRefName,
    baseRefName: data.baseRefName,
    reviewDecision: data.reviewDecision ?? "",
    additions: data.additions,
    deletions: data.deletions,
    changedFiles: data.changedFiles,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  }
}

function checkState(state: string | undefined): CheckState {
  if (!state) return "none"
  if (state === "SUCCESS") return "success"
  if (state === "PENDING" || state === "EXPECTED") return "pending"
  return "failure"
}

export function parsePullRequestList(json: string): Omit<PullRequestList, "repo"> {
  const { nodes, pageInfo } = JSON.parse(json).data.repository.pullRequests
  const items = nodes.map((node: any): PullRequestSummary => ({
    ...parseBase(node),
    labels: node.labels.nodes.map((label: any) => label.name),
    checkState: checkState(node.commits.nodes[0]?.commit.statusCheckRollup?.state),
    commentCount: node.comments.totalCount,
  }))
  return { items, hasMore: pageInfo.hasNextPage }
}

/** Counts both kinds of check: `CheckRun` (status and conclusion) and `StatusContext` (state). */
export function summarizeChecks(checks: any[]): CheckSummary {
  const summary = { passed: 0, failed: 0, pending: 0 }
  for (const check of checks) {
    const result = check.__typename === "CheckRun" && check.status !== "COMPLETED" ? "PENDING" : check.conclusion || check.state
    if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(result)) summary.passed++
    else if (["PENDING", "EXPECTED"].includes(result)) summary.pending++
    else summary.failed++
  }
  const state = summary.failed ? "failure" : summary.pending ? "pending" : summary.passed ? "success" : "none"
  return { state, ...summary }
}

/** `gh` gives a comment's REST ID only as the end of its URL: `…#issuecomment-123`. */
function ownCommentId(comment: any): number | undefined {
  const id = /#issuecomment-(\d+)$/.exec(comment.url ?? "")?.[1]
  return comment.viewerDidAuthor && id ? Number(id) : undefined
}

/** Merges conversation comments, reviews and inline comments, oldest first. */
function parseComments(comments: any[], reviews: any[], inline: any[]): Comment[] {
  return [
    ...comments
      .filter((comment) => !comment.isMinimized)
      .map((comment): Comment => {
        const ownId = ownCommentId(comment)
        return {
          kind: "comment",
          author: login(comment.author),
          body: comment.body,
          createdAt: comment.createdAt,
          ...(ownId ? { ownId } : {}),
        }
      }),
    ...reviews
      // Skip unsubmitted reviews, and empty ones that only group inline comments.
      .filter((review) => review.state !== "PENDING" && (review.body || review.state !== "COMMENTED"))
      .map((review): Comment => ({
        kind: "review",
        author: login(review.author),
        body: review.body,
        createdAt: review.submittedAt,
        reviewState: review.state,
      })),
    ...inline.map((comment): Comment => ({
      kind: "inline",
      author: login(comment.user),
      body: comment.body,
      createdAt: comment.created_at,
      path: comment.path,
      ...(comment.line ? { line: comment.line } : {}),
    })),
  ].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
}

/** Keeps the files that Desktop can show, always cutting between files. */
export function limitDiff(diff: string): PullRequestDiff {
  // Lines of code start with a space, "+" or "-", so this only matches file headers.
  const files = diff.split(/^(?=diff --git )/m).filter((file) => file.startsWith("diff --git "))
  const kept: string[] = []
  let bytes = 0
  for (const file of files) {
    const size = Buffer.byteLength(file)
    if (kept.length === MAX_DIFF_FILES || bytes + size > MAX_DIFF_BYTES) continue
    if (file.split("\n").length > MAX_DIFF_FILE_LINES) continue
    kept.push(file)
    bytes += size
  }
  return { patch: kept.join(""), omittedFiles: files.length - kept.length }
}

export function parsePullRequest(json: string, inlineJson: string): PullRequestDetail {
  const data = JSON.parse(json)
  return {
    ...parseBase(data),
    labels: data.labels.map((label: any) => label.name),
    body: data.body ?? "",
    mergeable: data.mergeable,
    mergeState: data.mergeStateStatus,
    headSha: data.headRefOid,
    checks: summarizeChecks(data.statusCheckRollup ?? []),
    files: data.files.map((file: any) => ({ path: file.path, additions: file.additions, deletions: file.deletions })),
    comments: parseComments(data.comments, data.reviews, JSON.parse(inlineJson)),
  }
}

function parseIssueBase(data: any) {
  return {
    number: data.number,
    title: data.title,
    state: data.state,
    url: data.url,
    author: login(data.author),
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  }
}

export function parseIssueList(json: string): Omit<IssueList, "repo"> {
  const { nodes, pageInfo } = JSON.parse(json).data.repository.issues
  const items = nodes.map((node: any): IssueSummary => ({
    ...parseIssueBase(node),
    labels: node.labels.nodes.map((label: any) => label.name),
    commentCount: node.comments.totalCount,
  }))
  return { items, hasMore: pageInfo.hasNextPage }
}

export function parseIssue(json: string): IssueDetail {
  const data = JSON.parse(json)
  return {
    ...parseIssueBase(data),
    labels: data.labels.map((label: any) => label.name),
    body: data.body ?? "",
    assignees: data.assignees.map(login),
    comments: parseComments(data.comments, [], []),
  }
}

/** `gh repo view` picks the repo: `gh repo set-default` if set, otherwise `upstream` before `origin`. */
export async function getRepoInfo(cwd: string, force = false): Promise<RepoInfo> {
  const cached = repoCache.get(cwd)
  if (cached && !force && cached.expires > Date.now()) return cached.repo
  await run("git", ["rev-parse", "--show-toplevel"], cwd)
  const [json, branch] = await Promise.all([
    run("gh", ["repo", "view", "--json", REPO_FIELDS], cwd),
    run("git", ["branch", "--show-current"], cwd),
  ])
  const repo = parseRepoView(json, branch.trim())
  repoCache.set(cwd, { repo, expires: Date.now() + REPO_TTL_MS })
  return repo
}

/** Runs one of the list queries. "all" leaves out the state filter. */
function queryList(cwd: string, repo: RepoInfo, query: string, state: string): Promise<string> {
  const [owner, name] = repo.nameWithOwner.split("/")
  const args = ["api", "graphql", "--hostname", repo.host, "-f", `owner=${owner}`, "-f", `name=${name}`]
  if (state !== "all") args.push("-f", `states[]=${state.toUpperCase()}`)
  return run("gh", [...args, "-f", `query=${query}`], cwd)
}

export async function listPullRequests(cwd: string, state: PullRequestFilter, force?: boolean): Promise<PullRequestList> {
  const repo = await getRepoInfo(cwd, force)
  return { repo, ...parsePullRequestList(await queryList(cwd, repo, PULL_REQUESTS_QUERY, state)) }
}

export async function listIssues(cwd: string, state: IssueFilter, force?: boolean): Promise<IssueList> {
  const repo = await getRepoInfo(cwd, force)
  // GitHub keeps old issues when Issues are turned off, so don't list them.
  if (!repo.issuesEnabled) return { repo, items: [], hasMore: false }
  return { repo, ...parseIssueList(await queryList(cwd, repo, ISSUES_QUERY, state)) }
}

export async function getIssue(cwd: string, number: number): Promise<IssueDetail> {
  const repo = await getRepoInfo(cwd)
  const repoFlag = `${repo.host}/${repo.nameWithOwner}`
  return parseIssue(await run("gh", ["issue", "view", String(number), "-R", repoFlag, "--json", ISSUE_FIELDS], cwd))
}

/** Comments on a pull request or an issue. GitHub numbers them together and uses one endpoint for both. */
export async function addComment(cwd: string, number: number, body: string): Promise<void> {
  const repo = await getRepoInfo(cwd)
  const path = `repos/${repo.nameWithOwner}/issues/${number}/comments`
  await run("gh", ["api", "--method", "POST", "--hostname", repo.host, path, "-F", "body=@-"], cwd, body)
}

export async function updateComment(cwd: string, id: number, body: string): Promise<void> {
  const repo = await getRepoInfo(cwd)
  const path = `repos/${repo.nameWithOwner}/issues/comments/${id}`
  await run("gh", ["api", "--method", "PATCH", "--hostname", repo.host, path, "-F", "body=@-"], cwd, body)
}

export async function deleteComment(cwd: string, id: number): Promise<void> {
  const repo = await getRepoInfo(cwd)
  const path = `repos/${repo.nameWithOwner}/issues/comments/${id}`
  await run("gh", ["api", "--method", "DELETE", "--hostname", repo.host, path], cwd)
}

export async function getPullRequest(cwd: string, number: number): Promise<PullRequestDetail> {
  const repo = await getRepoInfo(cwd)
  const inlinePath = `repos/${repo.nameWithOwner}/pulls/${number}/comments?per_page=100`
  const [json, inlineJson] = await Promise.all([
    run("gh", ["pr", "view", String(number), "-R", `${repo.host}/${repo.nameWithOwner}`, "--json", PULL_REQUEST_FIELDS], cwd),
    run("gh", ["api", "--hostname", repo.host, inlinePath, "--paginate"], cwd),
  ])
  return parsePullRequest(json, inlineJson)
}

/** The repository's own setting decides whether the branch is deleted afterwards. */
export async function mergePullRequest(cwd: string, number: number, method: MergeMethod, headSha: string): Promise<void> {
  const repo = await getRepoInfo(cwd)
  const repoFlag = `${repo.host}/${repo.nameWithOwner}`
  await run("gh", ["pr", "merge", String(number), "-R", repoFlag, `--${method}`, "--match-head-commit", headSha], cwd)
}

export async function getPullRequestDiff(cwd: string, number: number): Promise<PullRequestDiff> {
  const repo = await getRepoInfo(cwd)
  const repoFlag = `${repo.host}/${repo.nameWithOwner}`
  return limitDiff(await run("gh", ["pr", "diff", String(number), "-R", repoFlag, "--color", "never"], cwd))
}
