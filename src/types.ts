export interface RepoInfo {
  host: string
  nameWithOwner: string
  url: string
  defaultBranch: string
  /** Missing on a detached HEAD. */
  currentBranch?: string
  isPrivate: boolean
  issuesEnabled: boolean
}

export type PullRequestFilter = "open" | "closed" | "merged" | "all"

export type CheckState = "success" | "failure" | "pending" | "none"

interface PullRequestBase {
  number: number
  title: string
  state: "OPEN" | "CLOSED" | "MERGED"
  isDraft: boolean
  url: string
  author: string
  headRefName: string
  baseRefName: string
  labels: string[]
  /** `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or empty. */
  reviewDecision: string
  additions: number
  deletions: number
  changedFiles: number
  createdAt: string
  updatedAt: string
}

export interface PullRequestSummary extends PullRequestBase {
  checkState: CheckState
  commentCount: number
}

export interface CheckSummary {
  state: CheckState
  /** Includes skipped and neutral checks. */
  passed: number
  failed: number
  pending: number
}

export interface ChangedFile {
  path: string
  additions: number
  deletions: number
}

export interface PullRequestDetail extends PullRequestBase {
  body: string
  /** `MERGEABLE`, `CONFLICTING`, or `UNKNOWN`. */
  mergeable: string
  checks: CheckSummary
  /** `gh` may return fewer files than `changedFiles`. */
  files: ChangedFile[]
}

export interface PullRequestList {
  repo: RepoInfo
  /** The newest pull requests. */
  items: PullRequestSummary[]
  /** There are older ones that are not in `items`. */
  hasMore: boolean
}

export type ErrorCode = "not_a_git_repo" | "cli_not_found" | "not_authenticated" | "not_found" | "command_failed"
