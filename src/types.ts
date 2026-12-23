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

export type ErrorCode = "not_a_git_repo" | "cli_not_found" | "not_authenticated" | "command_failed"
