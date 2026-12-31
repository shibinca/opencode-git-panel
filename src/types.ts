export type MergeMethod = "merge" | "squash" | "rebase"

/** A change to a pull request's status. "draft" converts it back to a draft. */
export type StatusAction = "ready" | "draft" | "close" | "reopen"

/** A change to an issue's status. "close" closes it as completed. */
export type IssueAction = "close" | "close-not-planned" | "reopen"

export interface RepoInfo {
  host: string
  nameWithOwner: string
  url: string
  defaultBranch: string
  /** Missing on a detached HEAD. */
  currentBranch?: string
  isPrivate: boolean
  issuesEnabled: boolean
  /** The allowed merge methods, the user's default first. Empty when the user can't merge. */
  mergeMethods: MergeMethod[]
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

export interface FailedCheck {
  /** Starts with the workflow's name, if it has one. */
  name: string
  /** The check's page. Empty when it has none. */
  url: string
}

export interface CheckSummary {
  state: CheckState
  /** Includes skipped and neutral checks. */
  passed: number
  failed: FailedCheck[]
  pending: number
}

export interface ChangedFile {
  path: string
  additions: number
  deletions: number
}

export interface Comment {
  /** A conversation comment, a submitted review, or a comment on a line of code. */
  kind: "comment" | "review" | "inline"
  /** Set only on the user's own conversation comments, which they can edit and delete. */
  ownId?: number
  author: string
  body: string
  createdAt: string
  /** Reviews only: `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, or `DISMISSED`. */
  reviewState?: string
  /** Inline comments only. */
  path?: string
  /** Missing when the comment is on a whole file or on code that changed since. */
  line?: number
}

export interface PullRequestDetail extends PullRequestBase {
  body: string
  /** `MERGEABLE`, `CONFLICTING`, or `UNKNOWN`. */
  mergeable: string
  /** GitHub's merge check, such as `CLEAN`, `UNSTABLE`, `BEHIND`, `BLOCKED` or `UNKNOWN`. */
  mergeState: string
  /** The latest commit. A merge only goes through if this is still the latest. */
  headSha: string
  /** The status changes the user can make now, the main one first. */
  statusActions: StatusAction[]
  checks: CheckSummary
  /** `gh` may return fewer files than `changedFiles`. */
  files: ChangedFile[]
  /** Oldest first. */
  comments: Comment[]
}

export interface PullRequestDiff {
  patch: string
  /** Files left out because Desktop cannot show them. */
  omittedFiles: number
}

export interface PullRequestList {
  repo: RepoInfo
  /** The newest pull requests. */
  items: PullRequestSummary[]
  /** There are older ones that are not in `items`. */
  hasMore: boolean
}

/** The open pull request of the branch that is checked out. */
export interface BranchPullRequest {
  /** The local branch, which can have another name than the pull request's. */
  branch: string
  number: number
  title: string
  url: string
}

/** A branch on a remote, such as "new-widgets" on "origin". */
export interface RemoteBranch {
  remote: string
  branch: string
}

/** Where a new branch starts: at the current commit, or at a branch as it is on GitHub now. */
export type BranchStart =
  /** `branch` is the one the user saw as current. Missing on a detached HEAD. */
  | { from: "current"; branch?: string }
  /** `repository` is `owner/name`. */
  | { from: "latest"; repository: string; branch: string }

export interface BranchList {
  /** The top folder of the working tree. */
  root: string
  /** Local branches: the current one, then those with the newest commits. */
  branches: string[]
  /** Missing on a detached HEAD. */
  current?: string
  /** There are older ones that are not in `branches`. */
  hasMore: boolean
  /** Branches of the remotes without a local branch of that name, the ones with the newest commits first. */
  remoteBranches: RemoteBranch[]
  /** There are older ones that are not in `remoteBranches`. */
  hasMoreRemote: boolean
}

/** A local branch that can be deleted without losing commits. */
export interface DeletableBranch {
  branch: string
  /** Its latest commit. It is only deleted if this is still the latest. */
  commit: string
  /** The pull request that merged this commit. Without one, all its commits are on the default branch. */
  pullRequest?: number
}

export interface DeletableBranches {
  /** The ones with a merged pull request first, then those with the newest commits. */
  branches: DeletableBranch[]
  /** There are others that are not in `branches`. */
  hasMore: boolean
}

export interface DeleteResult {
  /** `commit` can be used to restore the branch. */
  deleted: { branch: string; commit: string }[]
  kept: { branch: string; reason: string }[]
}

/** How the checked-out branch compares with its remote branch. Both counts are 0 when it has none. */
export interface BranchStatus {
  /** The top folder of the working tree. */
  root: string
  /** Missing on a detached HEAD. */
  branch?: string
  /** Local commits that aren't on the remote branch. */
  ahead: number
  /** Commits on the remote branch that aren't here yet. */
  behind: number
}

export type IssueFilter = "open" | "closed" | "all"

interface IssueBase {
  number: number
  title: string
  state: "OPEN" | "CLOSED"
  url: string
  author: string
  labels: string[]
  createdAt: string
  updatedAt: string
}

export interface IssueSummary extends IssueBase {
  commentCount: number
}

export interface IssueDetail extends IssueBase {
  body: string
  assignees: string[]
  /** The status changes the user can make now, the main one first. */
  statusActions: IssueAction[]
  /** Oldest first. */
  comments: Comment[]
}

export interface IssueList {
  repo: RepoInfo
  /** The newest issues. Always empty when `repo.issuesEnabled` is false. */
  items: IssueSummary[]
  /** There are older ones that are not in `items`. */
  hasMore: boolean
}

export type ErrorCode = "not_a_git_repo" | "cli_not_found" | "not_authenticated" | "repo_inaccessible" | "not_found" | "command_failed"
