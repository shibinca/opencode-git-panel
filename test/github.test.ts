import { describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { classifyError } from "../src/providers/exec"
import { getRepoInfo, parseRepoView } from "../src/providers/github"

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

describe("errors", () => {
  test("classifies real command output", () => {
    expect(classifyError(NOT_A_REPO).code).toBe("not_a_git_repo")
    expect(classifyError(NOT_LOGGED_IN).code).toBe("not_authenticated")
    expect(classifyError(OFFLINE)).toMatchObject({ code: "command_failed", message: OFFLINE })
  })

  test("reports a folder outside any repo", async () => {
    await expect(getRepoInfo(tmpdir())).rejects.toMatchObject({ code: "not_a_git_repo" })
  })
})
