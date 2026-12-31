import type {
  BranchPullRequest,
  CheckState,
  CheckSummary,
  Comment,
  FailedCheck,
  IssueAction,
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
  StatusAction,
} from "../types.js"
import { GitPanelError, run } from "./exec.js"

// The lookup takes longer than loading a list, and its result rarely changes. Refresh skips the cache.
const REPO_TTL_MS = 5 * 60_000
const repoCache = new Map<string, { repo: RepoInfo; expires: number }>()

const PULL_REQUEST_NODE = `
  number title state isDraft url author { login } headRefName baseRefName reviewDecision
  additions deletions changedFiles createdAt updatedAt
  comments { totalCount }
  labels(first: 20) { nodes { name } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`

const ISSUE_NODE = `
  number title state url author { login } createdAt updatedAt
  comments { totalCount }
  labels(first: 20) { nodes { name } }`

const SEARCH_QUERY = `
query($searchQuery: String!) {
  search(type: ISSUE, query: $searchQuery, first: 20) {
    pageInfo { hasNextPage }
    nodes {
      ... on PullRequest { ${PULL_REQUEST_NODE} }
      ... on Issue { ${ISSUE_NODE} }
    }
  }
}`

const PULL_REQUESTS_QUERY = `
query($owner: String!, $name: String!, $states: [PullRequestState!]) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 20, states: $states, orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage }
      nodes { ${PULL_REQUEST_NODE} }
    }
  }
}`

const ISSUES_QUERY = `
query($owner: String!, $name: String!, $states: [IssueState!]) {
  repository(owner: $owner, name: $name) {
    issues(first: 20, states: $states, orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage }
      nodes { ${ISSUE_NODE} }
    }
  }
}`

const ISSUE_FIELDS = "number,title,state,url,author,createdAt,updatedAt,labels,body,assignees,comments"

const PULL_REQUEST_FIELDS =
  "number,title,state,isDraft,url,author,headRefName,baseRefName,labels,reviewDecision,additions,deletions,changedFiles,createdAt,updatedAt,body,mergeable,mergeStateStatus,headRefOid,files,comments,reviews"

// `gh pr view` can't tell what the user is allowed to do.
const PERMISSIONS_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { viewerCanUpdate viewerCanClose viewerCanReopen }
  }
}`

// An issue link can have the number of a pull request. `issue` would fail then, and this returns an empty object.
const ISSUE_PERMISSIONS_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) { ... on Issue { viewerCanClose viewerCanReopen } }
  }
}`

const REPO_FIELDS =
  "nameWithOwner,url,defaultBranchRef,isPrivate,hasIssuesEnabled,viewerPermission,viewerDefaultMergeMethod,mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed"

// Desktop's `Diff.FromPatch` throws above 64 files, 10,000 lines in a file, or 2 MiB.
const MAX_DIFF_FILES = 64
const MAX_DIFF_FILE_LINES = 10_000
const MAX_DIFF_BYTES = 1_500_000

// Branch names in one query. Windows limits the length of a command.
const MERGED_LOOKUP_SIZE = 50

function mergeMethods(repo: any): MergeMethod[] {
  if (!["ADMIN", "MAINTAIN", "WRITE"].includes(repo.viewerPermission)) return []
  const methods: MergeMethod[] = []
  if (repo.mergeCommitAllowed) methods.push("merge")
  if (repo.squashMergeAllowed) methods.push("squash")
  if (repo.rebaseMergeAllowed) methods.push("rebase")
  const isDefault = (method: MergeMethod) => method.toUpperCase() === repo.viewerDefaultMergeMethod
  return methods.sort((a, b) => Number(isDefault(b)) - Number(isDefault(a)))
}

export function parseRepoView(json: string): RepoInfo {
  const data = JSON.parse(json)
  return {
    host: new URL(data.url).host,
    nameWithOwner: data.nameWithOwner,
    url: data.url,
    defaultBranch: data.defaultBranchRef?.name ?? "",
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
  const { search, repository } = JSON.parse(json).data
  const { nodes, pageInfo } = search ?? repository.pullRequests
  const items = nodes.map((node: any): PullRequestSummary => ({
    ...parseBase(node),
    labels: node.labels.nodes.map((label: any) => label.name),
    checkState: checkState(node.commits.nodes[0]?.commit.statusCheckRollup?.state),
    commentCount: node.comments.totalCount,
  }))
  return { items, hasMore: pageInfo.hasNextPage }
}

/** Sums up the output of `gh pr checks`, which sorts every check into a bucket. */
export function summarizeChecks(checks: { bucket: string; name: string; workflow: string; link: string }[]): CheckSummary {
  const failed: FailedCheck[] = []
  const summary = { passed: 0, failed, pending: 0 }
  for (const { bucket, name, workflow, link } of checks) {
    if (bucket === "pass" || bucket === "skipping") summary.passed++
    else if (bucket === "pending") summary.pending++
    else failed.push({ name: workflow ? `${workflow} / ${name}` : name, url: link })
  }
  const state = failed.length ? "failure" : summary.pending ? "pending" : summary.passed ? "success" : "none"
  return { state, ...summary }
}

/** `gh pr checks` fails when there are no checks. */
export function noChecks(error: unknown): string {
  if (error instanceof GitPanelError && /^no (checks reported|commit found) on the /.test(error.message)) return "[]"
  throw error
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

/** GitHub's own checks also cover authors without write access, and a branch that was deleted. */
function statusActions(pr: any, permissions: any): StatusAction[] {
  if (pr.state === "CLOSED") return permissions.viewerCanReopen ? ["reopen"] : []
  if (pr.state !== "OPEN") return []
  const actions: StatusAction[] = []
  if (permissions.viewerCanUpdate) actions.push(pr.isDraft ? "ready" : "draft")
  if (permissions.viewerCanClose) actions.push("close")
  return actions
}

export function parsePullRequest(json: string, inlineJson: string, checksJson: string, permissionsJson: string): PullRequestDetail {
  const data = JSON.parse(json)
  return {
    ...parseBase(data),
    labels: data.labels.map((label: any) => label.name),
    body: data.body ?? "",
    mergeable: data.mergeable,
    mergeState: data.mergeStateStatus,
    headSha: data.headRefOid,
    statusActions: statusActions(data, JSON.parse(permissionsJson).data.repository.pullRequest),
    checks: summarizeChecks(JSON.parse(checksJson)),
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
  const { search, repository } = JSON.parse(json).data
  const { nodes, pageInfo } = search ?? repository.issues
  const items = nodes.map((node: any): IssueSummary => ({
    ...parseIssueBase(node),
    labels: node.labels.nodes.map((label: any) => label.name),
    commentCount: node.comments.totalCount,
  }))
  return { items, hasMore: pageInfo.hasNextPage }
}

function issueActions(issue: any, permissions: any): IssueAction[] {
  if (issue.state === "CLOSED") return permissions?.viewerCanReopen ? ["reopen"] : []
  if (issue.state !== "OPEN") return []
  return permissions?.viewerCanClose ? ["close", "close-not-planned"] : []
}

export function parseIssue(json: string, permissionsJson: string): IssueDetail {
  const data = JSON.parse(json)
  return {
    ...parseIssueBase(data),
    labels: data.labels.map((label: any) => label.name),
    body: data.body ?? "",
    assignees: data.assignees.map(login),
    statusActions: issueActions(data, JSON.parse(permissionsJson).data.repository.issueOrPullRequest),
    comments: parseComments(data.comments, [], []),
  }
}

/** `gh repo view` picks the repo: `gh repo set-default` if set, otherwise `upstream` before `origin`. */
export async function getRepoInfo(cwd: string, force = false): Promise<RepoInfo> {
  const cached = repoCache.get(cwd)
  if (cached && !force && cached.expires > Date.now()) return cached.repo
  const repo = parseRepoView(await run("gh", ["repo", "view", "--json", REPO_FIELDS], cwd))
  repoCache.set(cwd, { repo, expires: Date.now() + REPO_TTL_MS })
  return repo
}

/**
 * Reads the `owner/name` of each remote from `git remote -v`, in lower case. It leaves out the host,
 * as an SSH alias can stand in for it.
 */
export function parseRemotes(output: string): string[] {
  const names = [...output.matchAll(/[/:]([^/:\s]+\/[^/:\s]+?)(?:\.git)?\/? \((?:fetch|push)\)/g)].map((match) => match[1].toLowerCase())
  return [...new Set(names)]
}

/** Needs no network, so it is much faster than `getRepoInfo`. */
export async function getRemotes(cwd: string): Promise<string[]> {
  return parseRemotes(await run("git", ["remote", "-v"], cwd))
}

/** The Git remote that fetches from a GitHub repository, given as `owner/name`. */
export async function findRemote(cwd: string, repository: string): Promise<string> {
  // A remote can push to another repository than it fetches from.
  const fetchLines = (await run("git", ["remote", "-v"], cwd)).split(/\r?\n/).filter((line) => line.includes(" (fetch)"))
  // A renamed repository can still have its old name here, but a single remote can only be that one.
  const line = fetchLines.length === 1 ? fetchLines[0] : fetchLines.find((line) => parseRemotes(line).includes(repository.toLowerCase()))
  if (!line) throw new GitPanelError("command_failed", `No Git remote of this folder points to ${repository}.`)
  return line.split("\t")[0]
}

/** Adds the current branch while a list loads, so it is never out of date and costs no extra time. */
async function withBranch(cwd: string, repo: RepoInfo, list: Promise<string>): Promise<{ repo: RepoInfo; json: string }> {
  const [json, branch] = await Promise.all([list, run("git", ["branch", "--show-current"], cwd)])
  return { repo: branch.trim() ? { ...repo, currentBranch: branch.trim() } : repo, json }
}

/** Runs one of the list queries. "all" leaves out the state filter. */
function queryList(cwd: string, repo: RepoInfo, query: string, state: string): Promise<string> {
  const [owner, name] = repo.nameWithOwner.split("/")
  const args = ["api", "graphql", "--hostname", repo.host, "-f", `owner=${owner}`, "-f", `name=${name}`]
  if (state !== "all") args.push("-f", `states[]=${state.toUpperCase()}`)
  return run("gh", [...args, "-f", `query=${query}`], cwd)
}

/** Asks what the user is allowed to do with one pull request or issue. */
function queryPermissions(cwd: string, repo: RepoInfo, query: string, number: number): Promise<string> {
  const [owner, name] = repo.nameWithOwner.split("/")
  const variables = ["-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`]
  return run("gh", ["api", "graphql", "--hostname", repo.host, ...variables, "-f", `query=${query}`], cwd)
}

/** Builds a GitHub search. In a search, "closed" includes merged pull requests, so leave those out. */
export function searchText(repo: string, type: "pr" | "issue", state: string, text: string): string {
  const filter = state === "all" ? "" : state === "closed" && type === "pr" ? "is:closed is:unmerged" : `is:${state}`
  return [`repo:${repo}`, `is:${type}`, filter, "sort:created-desc", text.trim()].filter(Boolean).join(" ")
}

/** The user can type any qualifier, such as `repo:` or `is:issue`, so keep only results of this repository and type. */
export function filterSearch(json: string, repo: string, type: "pr" | "issue"): string {
  const { pageInfo, nodes } = JSON.parse(json).data.search
  const path = `/${repo}/${type === "pr" ? "pull" : "issues"}/`.toLowerCase()
  const kept = nodes.filter((node: any) => node?.url && new URL(node.url).pathname.toLowerCase().startsWith(path))
  return JSON.stringify({ data: { search: { pageInfo, nodes: kept } } })
}

async function search(cwd: string, repo: RepoInfo, type: "pr" | "issue", state: string, text: string): Promise<string> {
  const searchQuery = searchText(repo.nameWithOwner, type, state, text)
  const args = ["api", "graphql", "--hostname", repo.host, "-f", `searchQuery=${searchQuery}`, "-f", `query=${SEARCH_QUERY}`]
  return filterSearch(await run("gh", args, cwd), repo.nameWithOwner, type)
}

export async function listPullRequests(
  cwd: string,
  state: PullRequestFilter,
  text = "",
  force?: boolean,
): Promise<PullRequestList> {
  const found = await getRepoInfo(cwd, force)
  const query = text.trim() ? search(cwd, found, "pr", state, text) : queryList(cwd, found, PULL_REQUESTS_QUERY, state)
  const { repo, json } = await withBranch(cwd, found, query)
  return { repo, ...parsePullRequestList(json) }
}

export async function listIssues(cwd: string, state: IssueFilter, text = "", force?: boolean): Promise<IssueList> {
  const found = await getRepoInfo(cwd, force)
  // GitHub keeps old issues when Issues are turned off, so don't list them.
  if (!found.issuesEnabled) {
    const { repo } = await withBranch(cwd, found, Promise.resolve(""))
    return { repo, items: [], hasMore: false }
  }
  const query = text.trim() ? search(cwd, found, "issue", state, text) : queryList(cwd, found, ISSUES_QUERY, state)
  const { repo, json } = await withBranch(cwd, found, query)
  return { repo, ...parseIssueList(json) }
}

export async function getIssue(cwd: string, number: number): Promise<IssueDetail> {
  const repo = await getRepoInfo(cwd)
  const repoFlag = `${repo.host}/${repo.nameWithOwner}`
  const [json, permissionsJson] = await Promise.all([
    run("gh", ["issue", "view", String(number), "-R", repoFlag, "--json", ISSUE_FIELDS], cwd),
    queryPermissions(cwd, repo, ISSUE_PERMISSIONS_QUERY, number),
  ])
  return parseIssue(json, permissionsJson)
}

const ISSUE_COMMANDS: Record<IssueAction, string[]> = {
  close: ["close", "--reason", "completed"],
  "close-not-planned": ["close", "--reason", "not planned"],
  reopen: ["reopen"],
}

export async function changeIssueStatus(cwd: string, number: number, action: IssueAction): Promise<void> {
  const repo = await getRepoInfo(cwd)
  const repoFlag = `${repo.host}/${repo.nameWithOwner}`
  await run("gh", ["issue", ...ISSUE_COMMANDS[action], String(number), "-R", repoFlag], cwd)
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

/** `gh pr view` also finds closed and merged pull requests. */
export function parseBranchPullRequest(json: string, branch: string): BranchPullRequest | undefined {
  const { number, title, url, state } = JSON.parse(json)
  return state === "OPEN" ? { branch, number, title, url } : undefined
}

/** The merged pull requests of each branch name, with the last commit that was merged. */
export type MergedPullRequests = Map<string, { number: number; headSha: string }[]>

export function parseMergedPullRequests(json: string, branches: string[]): MergedPullRequests {
  const { repository } = JSON.parse(json).data
  return new Map(
    branches.map((branch, index) => [
      branch,
      repository[`b${index}`].nodes.map((node: any) => ({ number: node.number, headSha: node.headRefOid })),
    ]),
  )
}

/** Looks up many branches in one query, as each request takes about a second. */
export async function mergedPullRequests(cwd: string, repo: RepoInfo, branches: string[]): Promise<MergedPullRequests> {
  const [owner, name] = repo.nameWithOwner.split("/")
  const lookUp = async (names: string[]) => {
    const variables = names.map((_, index) => `, $b${index}: String!`).join("")
    const fields = names.map((_, index) => `b${index}: pullRequests(headRefName: $b${index}, states: MERGED, first: 10, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { number headRefOid } }`)
    const query = `query($owner: String!, $name: String!${variables}) { repository(owner: $owner, name: $name) { ${fields.join("\n")} } }`
    const values = names.flatMap((branch, index) => ["-f", `b${index}=${branch}`])
    const args = ["api", "graphql", "--hostname", repo.host, "-f", `owner=${owner}`, "-f", `name=${name}`, ...values, "-f", `query=${query}`]
    return parseMergedPullRequests(await run("gh", args, cwd), names)
  }
  const chunks: string[][] = []
  for (let i = 0; i < branches.length; i += MERGED_LOOKUP_SIZE) chunks.push(branches.slice(i, i + MERGED_LOOKUP_SIZE))
  return new Map((await Promise.all(chunks.map(lookUp))).flatMap((found) => [...found]))
}

export async function getPullRequest(cwd: string, number: number): Promise<PullRequestDetail> {
  const repo = await getRepoInfo(cwd)
  const repoFlag = `${repo.host}/${repo.nameWithOwner}`
  const inlinePath = `repos/${repo.nameWithOwner}/pulls/${number}/comments?per_page=100`
  const [json, inlineJson, checksJson, permissionsJson] = await Promise.all([
    run("gh", ["pr", "view", String(number), "-R", repoFlag, "--json", PULL_REQUEST_FIELDS], cwd),
    run("gh", ["api", "--hostname", repo.host, inlinePath, "--paginate"], cwd),
    // `gh pr view` also returns older runs of a check that ran again. This keeps only the latest.
    run("gh", ["pr", "checks", String(number), "-R", repoFlag, "--json", "bucket,name,workflow,link"], cwd).catch(noChecks),
    queryPermissions(cwd, repo, PERMISSIONS_QUERY, number),
  ])
  return parsePullRequest(json, inlineJson, checksJson, permissionsJson)
}

const STATUS_COMMANDS: Record<StatusAction, string[]> = {
  ready: ["ready"],
  draft: ["ready", "--undo"],
  close: ["close"],
  reopen: ["reopen"],
}

export async function changePullRequestStatus(cwd: string, number: number, action: StatusAction): Promise<void> {
  const repo = await getRepoInfo(cwd)
  const repoFlag = `${repo.host}/${repo.nameWithOwner}`
  await run("gh", ["pr", ...STATUS_COMMANDS[action], String(number), "-R", repoFlag], cwd)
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
