import { describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { classifyError, GitPanelError, run } from "../src/providers/exec"
import { filterSearch, getRepoInfo, limitDiff, noChecks, parseBranchPullRequest, parseIssue, parseIssueList, parsePullRequest, parsePullRequestList, parseRemotes, parseRepoView, searchText, summarizeChecks } from "../src/providers/github"

// Captured from gh 2.87.2 and git 2.53.0.
const REPO_VIEW =
  '{"defaultBranchRef":{"name":"main"},"hasIssuesEnabled":true,"isPrivate":true,"nameWithOwner":"acme/widgets","url":"https://github.com/acme/widgets","viewerPermission":"WRITE","viewerDefaultMergeMethod":"SQUASH","mergeCommitAllowed":true,"squashMergeAllowed":true,"rebaseMergeAllowed":false}'
const NOT_LOGGED_IN =
  "To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token."
const NOT_A_REPO = "fatal: not a git repository (or any of the parent directories): .git"
const OFFLINE = "error connecting to example.invalid\ncheck your internet connection or https://githubstatus.com"

test("run passes stdin through unchanged", async () => {
  const text = 'Line "one" $HOME\n\n`two` é 🎉'
  expect(await run("git", ["stripspace"], tmpdir(), text)).toBe(`${text}\n`)
})

describe("parseRepoView", () => {
  test("normalizes gh output", () => {
    expect(parseRepoView(REPO_VIEW)).toEqual({
      host: "github.com",
      nameWithOwner: "acme/widgets",
      url: "https://github.com/acme/widgets",
      defaultBranch: "main",
      isPrivate: true,
      issuesEnabled: true,
      mergeMethods: ["squash", "merge"],
    })
  })

  test("offers no merge methods without write access", () => {
    expect(parseRepoView(REPO_VIEW.replace("WRITE", "READ")).mergeMethods).toEqual([])
  })
})

describe("parseRemotes", () => {
  test.each([
    "https://github.com/acme/widgets.git",
    "https://github.com/Acme/Widgets",
    "https://github.com/acme/widgets/",
    "https://user@github.com/acme/widgets.git",
    "git@github.com:acme/widgets.git",
    "git@work:acme/widgets.git",
    "ssh://git@github.com:22/acme/widgets.git",
  ])("reads %s", (url) => {
    expect(parseRemotes(`origin\t${url} (fetch)\norigin\t${url} (push)\n`)).toEqual(["acme/widgets"])
  })

  test("reads every remote and keeps dots in names", () => {
    const output = [
      "origin\tgit@github.com:me/widgets.js.git (fetch) [blob:none]",
      "origin\tgit@github.com:me/widgets.js.git (push)",
      "upstream\thttps://github.com/acme/widgets.js (fetch)",
      "upstream\thttps://github.com/acme/widgets.js (push)",
    ].join("\n")
    expect(parseRemotes(output)).toEqual(["me/widgets.js", "acme/widgets.js"])
  })

  test("gives nothing without remotes", () => {
    expect(parseRemotes("")).toEqual([])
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

  const permissions = (canUpdate: boolean, canClose: boolean, canReopen: boolean) =>
    JSON.stringify({
      data: { repository: { pullRequest: { viewerCanUpdate: canUpdate, viewerCanClose: canClose, viewerCanReopen: canReopen } } },
    })

  test("offers only the status changes that fit and are allowed", () => {
    const actions = (pr: object, json: string) => {
      const data = { ...base, author: null, labels: [], files: [], comments: [], reviews: [], ...pr }
      return parsePullRequest(JSON.stringify(data), "[]", "[]", json).statusActions
    }
    const all = permissions(true, true, true)
    expect(actions({}, all)).toEqual(["draft", "close"])
    expect(actions({ isDraft: true }, all)).toEqual(["ready", "close"])
    expect(actions({ state: "CLOSED", isDraft: true }, all)).toEqual(["reopen"])
    expect(actions({ state: "MERGED" }, all)).toEqual([])
    expect(actions({}, permissions(false, true, false))).toEqual(["close"])
    expect(actions({}, permissions(false, false, false))).toEqual([])
    // GitHub can't reopen it once its branch is deleted.
    expect(actions({ state: "CLOSED" }, permissions(true, true, false))).toEqual([])
  })

  test("parses details", () => {
    const json = JSON.stringify({
      ...base,
      author: { login: "octocat" },
      labels: [{ name: "bug" }],
      body: "Adds widgets.",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      headRefOid: "a".repeat(40),
      files: [{ path: "a.ts", additions: 1, deletions: 0 }],
      comments: [
        { author: { login: "hubot" }, body: "Last", createdAt: "2026-01-04T00:00:00Z", isMinimized: false },
        { author: { login: "spam" }, body: "Hidden", createdAt: "2026-01-04T00:00:00Z", isMinimized: true },
      ],
      reviews: [
        { author: { login: "hubot" }, body: "", state: "COMMENTED", submittedAt: "2026-01-01T00:00:00Z" },
        { author: null, body: "", state: "APPROVED", submittedAt: "2026-01-03T00:00:00Z" },
        { author: { login: "me" }, body: "Draft", state: "PENDING", submittedAt: null },
      ],
    })
    const inline = JSON.stringify([
      { user: { login: "octocat" }, body: "Typo", created_at: "2026-01-02T00:00:00Z", path: "a.ts", line: 4 },
      { user: { login: "octocat" }, body: "Old", created_at: "2026-01-02T01:00:00Z", path: "a.ts", line: null },
    ])
    const detail = parsePullRequest(json, inline, '[{"bucket":"pass","name":"test","workflow":"CI","link":""}]', permissions(true, true, false))
    expect(detail.comments).toEqual([
      { kind: "inline", author: "octocat", body: "Typo", createdAt: "2026-01-02T00:00:00Z", path: "a.ts", line: 4 },
      { kind: "inline", author: "octocat", body: "Old", createdAt: "2026-01-02T01:00:00Z", path: "a.ts" },
      { kind: "review", author: "ghost", body: "", createdAt: "2026-01-03T00:00:00Z", reviewState: "APPROVED" },
      { kind: "comment", author: "hubot", body: "Last", createdAt: "2026-01-04T00:00:00Z" },
    ])
    expect(detail).toMatchObject({
      author: "octocat",
      labels: ["bug"],
      mergeable: "MERGEABLE",
      mergeState: "CLEAN",
      headSha: "a".repeat(40),
      checks: { state: "success", passed: 1 },
      files: [{ path: "a.ts", additions: 1, deletions: 0 }],
    })
  })

  test("counts checks and names the failed ones", () => {
    const link = "https://ci.example/1"
    const checks = (...buckets: string[]) => summarizeChecks(buckets.map((bucket) => ({ bucket, name: bucket, workflow: "", link })))
    expect(checks()).toEqual({ state: "none", passed: 0, failed: [], pending: 0 })
    expect(checks("pass", "skipping")).toEqual({ state: "success", passed: 2, failed: [], pending: 0 })
    expect(checks("pass", "pending")).toEqual({ state: "pending", passed: 1, failed: [], pending: 1 })
    expect(checks("pass", "pending", "fail", "cancel")).toEqual({
      state: "failure",
      passed: 1,
      failed: [{ name: "fail", url: link }, { name: "cancel", url: link }],
      pending: 1,
    })
    expect(summarizeChecks([{ bucket: "fail", name: "test", workflow: "CI", link: "" }]).failed).toEqual([{ name: "CI / test", url: "" }])
  })

  test("finds only an open pull request for the branch", () => {
    const { number, title, url } = base
    const json = (state: string) => JSON.stringify({ number, title, url, state })
    expect(parseBranchPullRequest(json("OPEN"), "my-widgets")).toEqual({ branch: "my-widgets", number, title, url })
    expect(parseBranchPullRequest(json("MERGED"), "my-widgets")).toBeUndefined()
    expect(parseBranchPullRequest(json("CLOSED"), "my-widgets")).toBeUndefined()
  })

  test("treats only a missing set of checks as empty", () => {
    expect(noChecks(classifyError("no checks reported on the 'widgets' branch"))).toBe("[]")
    expect(noChecks(classifyError("no commit found on the pull request"))).toBe("[]")
    const offline = new GitPanelError("command_failed", OFFLINE)
    expect(() => noChecks(offline)).toThrow(offline)
  })
})

describe("issues", () => {
  const base = {
    number: 9,
    title: "Widgets are square",
    state: "OPEN" as const,
    url: "https://github.com/acme/widgets/issues/9",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
  }

  const permissions = (allowed: object | null) => JSON.stringify({ data: { repository: { issueOrPullRequest: allowed } } })

  test("parses a list row", () => {
    const node = { ...base, author: null, comments: { totalCount: 2 }, labels: { nodes: [{ name: "bug" }] } }
    const json = JSON.stringify({ data: { repository: { issues: { pageInfo: { hasNextPage: false }, nodes: [node] } } } })
    expect(parseIssueList(json)).toEqual({
      items: [{ ...base, author: "ghost", labels: ["bug"], commentCount: 2 }],
      hasMore: false,
    })
  })

  test("parses details", () => {
    const json = JSON.stringify({
      ...base,
      author: { login: "octocat" },
      labels: [{ name: "bug" }],
      body: "They should be round.",
      assignees: [{ login: "hubot" }],
      comments: [
        {
          author: { login: "hubot" },
          body: "On it",
          createdAt: "2026-01-02T00:00:00Z",
          url: `${base.url}#issuecomment-8004269043`,
          viewerDidAuthor: true,
        },
        {
          author: { login: "octocat" },
          body: "Thanks",
          createdAt: "2026-01-03T00:00:00Z",
          url: `${base.url}#issuecomment-8004269044`,
          viewerDidAuthor: false,
        },
        { author: { login: "hubot" }, body: "No URL", createdAt: "2026-01-04T00:00:00Z", viewerDidAuthor: true },
      ],
    })
    expect(parseIssue(json, permissions({ viewerCanClose: false, viewerCanReopen: false }))).toEqual({
      ...base,
      author: "octocat",
      labels: ["bug"],
      body: "They should be round.",
      assignees: ["hubot"],
      statusActions: [],
      comments: [
        { kind: "comment", author: "hubot", body: "On it", createdAt: "2026-01-02T00:00:00Z", ownId: 8004269043 },
        { kind: "comment", author: "octocat", body: "Thanks", createdAt: "2026-01-03T00:00:00Z" },
        { kind: "comment", author: "hubot", body: "No URL", createdAt: "2026-01-04T00:00:00Z" },
      ],
    })
  })

  test("offers only the status changes that fit and are allowed", () => {
    const actions = (state: string, allowed: object | null) => {
      const data = { ...base, state, author: null, labels: [], assignees: [], comments: [] }
      return parseIssue(JSON.stringify(data), permissions(allowed)).statusActions
    }
    const all = { viewerCanClose: true, viewerCanReopen: true }
    expect(actions("OPEN", all)).toEqual(["close", "close-not-planned"])
    expect(actions("CLOSED", all)).toEqual(["reopen"])
    expect(actions("OPEN", { ...all, viewerCanClose: false })).toEqual([])
    expect(actions("CLOSED", { ...all, viewerCanReopen: false })).toEqual([])
    // The number of a pull request.
    expect(actions("OPEN", {})).toEqual([])
    expect(actions("MERGED", all)).toEqual([])
    expect(actions("OPEN", null)).toEqual([])
  })
})

describe("search", () => {
  test("builds the search text", () => {
    expect(searchText("acme/widgets", "pr", "closed", " round ")).toBe(
      "repo:acme/widgets is:pr is:closed is:unmerged sort:created-desc round",
    )
    expect(searchText("acme/widgets", "issue", "closed", "round")).toBe("repo:acme/widgets is:issue is:closed sort:created-desc round")
    expect(searchText("acme/widgets", "pr", "all", "round")).toBe("repo:acme/widgets is:pr sort:created-desc round")
  })

  test("keeps only this repository and type", () => {
    const url = "https://github.com/acme"
    const nodes = [{ url: `${url}/widgets/pull/1` }, { url: `${url}/widgets/issues/2` }, { url: `${url}/other/pull/3` }, {}]
    const json = JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false }, nodes } } })
    expect(JSON.parse(filterSearch(json, "Acme/widgets", "pr")).data.search.nodes).toEqual([nodes[0]])
  })
})

describe("limitDiff", () => {
  const file = (name: string, lines = 1) =>
    `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -0,0 +1,${lines} @@\n${"+x\n".repeat(lines)}`

  test("keeps a small diff unchanged", () => {
    const diff = file("a") + file("b")
    expect(limitDiff(diff)).toEqual({ patch: diff, omittedFiles: 0 })
    expect(limitDiff("")).toEqual({ patch: "", omittedFiles: 0 })
  })

  test("does not split on code that looks like a file header", () => {
    const diff = `${file("a")}+diff --git a/x b/x\n`
    expect(limitDiff(diff)).toEqual({ patch: diff, omittedFiles: 0 })
  })

  test("omits what Desktop cannot show", () => {
    expect(limitDiff(file("a") + file("lock", 10_001) + file("b"))).toEqual({ patch: file("a") + file("b"), omittedFiles: 1 })
    expect(limitDiff(file("a").repeat(70)).omittedFiles).toBe(6)
  })
})

describe("errors", () => {
  test("classifies real command output", () => {
    expect(
      classifyError("GraphQL: Could not resolve to an issue or pull request with the number of 9999. (repository.issue)").code,
    ).toBe("not_found")
    expect(
      classifyError("GraphQL: Could not resolve to a PullRequest with the number of 9999. (repository.pullRequest)").code,
    ).toBe("not_found")
    expect(classifyError("GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)").message).toContain("New commits")
    expect(classifyError("GraphQL: Could not resolve to a Repository with the name 'acme/secret'. (repository)")).toMatchObject({
      code: "repo_inaccessible",
      message: expect.stringContaining("gh auth switch"),
    })
    expect(
      classifyError(
        "none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`",
      ).message,
    ).toContain("no GitHub remote")
    expect(classifyError(NOT_A_REPO).code).toBe("not_a_git_repo")
    expect(classifyError(NOT_LOGGED_IN).code).toBe("not_authenticated")
    expect(classifyError(OFFLINE)).toMatchObject({ code: "command_failed", message: OFFLINE })
  })

  test("reports a folder outside any repo", async () => {
    await expect(getRepoInfo(tmpdir())).rejects.toMatchObject({ code: "not_a_git_repo" })
  })
})
