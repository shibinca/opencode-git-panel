import { describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { classifyError } from "../src/providers/exec"
import { getRepoInfo, parsePullRequest, parsePullRequestList, parseRepoView, summarizeChecks } from "../src/providers/github"

// Captured from gh 2.87.2 and git 2.53.0.
const REPO_VIEW =
  '{"defaultBranchRef":{"name":"main"},"hasIssuesEnabled":true,"isPrivate":true,"nameWithOwner":"acme/widgets","url":"https://github.com/acme/widgets"}'
const NOT_LOGGED_IN =
  "To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token."
const NOT_A_REPO = "fatal: not a git repository (or any of the parent directories): .git"
const OFFLINE = "error connecting to example.invalid\ncheck your internet connection or https://githubstatus.com"

describe("parseRepoView", () => {
  test("normalizes gh output", () => {
    expect(parseRepoView(REPO_VIEW, "feature")).toEqual({
      host: "github.com",
      nameWithOwner: "acme/widgets",
      url: "https://github.com/acme/widgets",
      defaultBranch: "main",
      currentBranch: "feature",
      isPrivate: true,
      issuesEnabled: true,
    })
  })

  test("omits the branch on a detached HEAD", () => {
    expect(parseRepoView(REPO_VIEW, "")).not.toHaveProperty("currentBranch")
  })
})

describe("pull requests", () => {
  const base = {
    number: 7,
    title: "Add widgets",
    state: "OPEN" as const,
    isDraft: false,
    url: "https://github.com/acme/widgets/pull/7",
    headRefName: "widgets",
    baseRefName: "main",
    reviewDecision: null,
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
  }

  test("parses a list row, including a deleted author and no checks", () => {
    const node = {
      ...base,
      author: null,
      comments: { totalCount: 3 },
      labels: { nodes: [{ name: "bug" }] },
      commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
    }
    const json = JSON.stringify({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: true }, nodes: [node] } } } })
    expect(parsePullRequestList(json)).toEqual({
      items: [{ ...base, author: "ghost", reviewDecision: "", labels: ["bug"], checkState: "none", commentCount: 3 }],
      hasMore: true,
    })
  })

  test("parses details", () => {
    const json = JSON.stringify({
      ...base,
      author: { login: "octocat" },
      labels: [{ name: "bug" }],
      body: "Adds widgets.",
      mergeable: "MERGEABLE",
      statusCheckRollup: [],
      files: [{ path: "a.ts", additions: 1, deletions: 0 }],
    })
    expect(parsePullRequest(json)).toMatchObject({
      author: "octocat",
      labels: ["bug"],
      checks: { state: "none" },
      files: [{ path: "a.ts", additions: 1, deletions: 0 }],
    })
  })

  test("counts both kinds of check", () => {
    const passed = { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }
    const skipped = { __typename: "CheckRun", status: "COMPLETED", conclusion: "SKIPPED" }
    const running = { __typename: "CheckRun", status: "IN_PROGRESS", conclusion: "" }
    const pending = { __typename: "StatusContext", state: "PENDING" }
    const failed = { __typename: "StatusContext", state: "FAILURE" }
    expect(summarizeChecks([passed, skipped])).toEqual({ state: "success", passed: 2, failed: 0, pending: 0 })
    expect(summarizeChecks([passed, running, pending])).toEqual({ state: "pending", passed: 1, failed: 0, pending: 2 })
    expect(summarizeChecks([passed, running, failed])).toEqual({ state: "failure", passed: 1, failed: 1, pending: 1 })
  })
})

describe("errors", () => {
  test("classifies real command output", () => {
    expect(
      classifyError("GraphQL: Could not resolve to a PullRequest with the number of 9999. (repository.pullRequest)").code,
    ).toBe("not_found")
    expect(classifyError(NOT_A_REPO).code).toBe("not_a_git_repo")
    expect(classifyError(NOT_LOGGED_IN).code).toBe("not_authenticated")
    expect(classifyError(OFFLINE)).toMatchObject({ code: "command_failed", message: OFFLINE })
  })

  test("reports a folder outside any repo", async () => {
    await expect(getRepoInfo(tmpdir())).rejects.toMatchObject({ code: "not_a_git_repo" })
  })
})
