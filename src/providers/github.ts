import type {
  CheckState,
  CheckSummary,
  PullRequestDetail,
  PullRequestFilter,
  PullRequestList,
  PullRequestSummary,
  RepoInfo,
} from "../types.js"
import { run } from "./exec.js"

const REPO_TTL_MS = 60_000
const repoCache = new Map<string, { repo: RepoInfo; expires: number }>()

const LIST_QUERY = `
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

const DETAIL_FIELDS =
  "number,title,state,isDraft,url,author,headRefName,baseRefName,labels,reviewDecision,additions,deletions,changedFiles,createdAt,updatedAt,body,mergeable,statusCheckRollup,files"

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
  }
}

/** The fields that GraphQL and `gh pr view` return in the same shape. */
function parseBase(data: any) {
  return {
    number: data.number,
    title: data.title,
    state: data.state,
    isDraft: data.isDraft,
    url: data.url,
    // Deleted accounts have no author. GitHub shows them as "ghost".
    author: data.author?.login || "ghost",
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

export function parsePullRequest(json: string): PullRequestDetail {
  const data = JSON.parse(json)
  return {
    ...parseBase(data),
    labels: data.labels.map((label: any) => label.name),
    body: data.body ?? "",
    mergeable: data.mergeable,
    checks: summarizeChecks(data.statusCheckRollup ?? []),
    files: data.files.map((file: any) => ({ path: file.path, additions: file.additions, deletions: file.deletions })),
  }
}

/** `gh repo view` picks the repo: `gh repo set-default` if set, otherwise `upstream` before `origin`. */
export async function getRepoInfo(cwd: string, force = false): Promise<RepoInfo> {
  const cached = repoCache.get(cwd)
  if (cached && !force && cached.expires > Date.now()) return cached.repo
  await run("git", ["rev-parse", "--show-toplevel"], cwd)
  const [json, branch] = await Promise.all([
    run("gh", ["repo", "view", "--json", "nameWithOwner,url,defaultBranchRef,isPrivate,hasIssuesEnabled"], cwd),
    run("git", ["branch", "--show-current"], cwd),
  ])
  const repo = parseRepoView(json, branch)
  repoCache.set(cwd, { repo, expires: Date.now() + REPO_TTL_MS })
  return repo
}

export async function listPullRequests(cwd: string, state: PullRequestFilter, force?: boolean): Promise<PullRequestList> {
  const repo = await getRepoInfo(cwd, force)
  const [owner, name] = repo.nameWithOwner.split("/")
  const args = ["api", "graphql", "--hostname", repo.host, "-f", `owner=${owner}`, "-f", `name=${name}`]
  if (state !== "all") args.push("-f", `states[]=${state.toUpperCase()}`)
  const json = await run("gh", [...args, "-f", `query=${LIST_QUERY}`], cwd)
  return { repo, ...parsePullRequestList(json) }
}

export async function getPullRequest(cwd: string, number: number): Promise<PullRequestDetail> {
  const repo = await getRepoInfo(cwd)
  const repoFlag = `${repo.host}/${repo.nameWithOwner}`
  return parsePullRequest(await run("gh", ["pr", "view", String(number), "-R", repoFlag, "--json", DETAIL_FIELDS], cwd))
}
