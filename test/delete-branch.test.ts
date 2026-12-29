import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deleteReport, rowsBelow } from "../gui/format"
import { deleteChecked, findDeletable } from "../src/providers/delete-branch"
import { run } from "../src/providers/exec"
import { parseMergedPullRequests } from "../src/providers/github"
import type { RepoInfo } from "../src/types"

// These run many Git commands, which start slowly on Windows.
setDefaultTimeout(30_000)

test("parseMergedPullRequests matches the results to the branches", () => {
  const json = '{"data":{"repository":{"b0":{"nodes":[{"number":43,"headRefOid":"abc"}]},"b1":{"nodes":[]}}}}'
  expect(parseMergedPullRequests(json, ["one", "two"])).toEqual(new Map([["one", [{ number: 43, headSha: "abc" }]], ["two", []]]))
})

test("deleteReport names the commits and what was kept", () => {
  const deleted = [{ branch: "one", commit: "0123456789abcdef" }]
  const report = deleteReport({ deleted, kept: [{ branch: "two", reason: "It changed." }] })
  expect(report.title).toBe("Deleted one")
  expect(report.body).toContain("one: 0123456789ab\n")
  expect(report.body).toEndWith("Kept:\ntwo: It changed.")
  expect(deleteReport({ deleted: [], kept: [{ branch: "two", reason: "It changed." }] })).toEqual({ title: "Nothing was deleted", body: "Kept:\ntwo: It changed." })
})

test("rowsBelow counts a cut-off last row until the end is reached", () => {
  // Seven rows, the last one cut in half.
  expect(rowsBelow(7, 6, false)).toBe(1)
  expect(rowsBelow(12, 6, false)).toBe(6)
  expect(rowsBelow(12, 11, false)).toBe(1)
  expect(rowsBelow(12, 11, true)).toBe(0)
})

describe("deleting branches", () => {
  let folder = ""
  let mine = ""
  const repo: RepoInfo = {
    host: "github.com",
    nameWithOwner: "Acme/Widgets",
    url: "https://github.com/Acme/Widgets",
    defaultBranch: "main",
    isPrivate: false,
    issuesEnabled: true,
    mergeMethods: [],
  }
  const git = async (...args: string[]) =>
    (await run("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], mine)).trim()
  const branches = async () => (await git("for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads")).split("\n")
  /** Creates a branch with a commit of its own and goes back to main. */
  const work = async (branch: string) => {
    await git("switch", "-c", branch, "main")
    await git("commit", "--allow-empty", "-m", branch)
    await git("switch", "main")
    return git("rev-parse", branch)
  }
  const deletable = async (merged = new Map()) => (await findDeletable(mine, repo, async () => merged)).map(({ branch }) => branch).sort()

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "git-panel-"))
    mine = join(folder, "mine")
    // A local remote's last two folders are read as its owner and name.
    await mkdir(join(folder, "acme"))
    await run("git", ["init", "--bare", "-b", "main", "acme/widgets.git"], folder)
    await run("git", ["clone", "acme/widgets.git", "mine"], folder)
    await git("switch", "-C", "main")
    await git("commit", "--allow-empty", "-m", "base")
    await git("push", "-u", "origin", "main")
  })

  afterEach(() => rm(folder, { recursive: true, force: true }))

  test("lists merged and unused branches, the merged ones first", async () => {
    const commit = await work("merged")
    await work("unmerged")
    await git("branch", "unused")
    expect(await findDeletable(mine, repo, async () => new Map([["merged", [{ number: 7, headSha: commit }]]]))).toEqual([
      { branch: "merged", commit, pullRequest: 7 },
      { branch: "unused", commit: await git("rev-parse", "main") },
    ])
  })

  test("leaves out a branch with new commits, or with an older pull request of the same name", async () => {
    const commit = await work("feature")
    const merged = new Map([["feature", [{ number: 7, headSha: commit }]]])
    expect(await deletable(merged)).toEqual(["feature"])
    await git("switch", "feature")
    await git("commit", "--allow-empty", "-m", "more")
    await git("switch", "main")
    expect(await deletable(merged)).toEqual([])
  })

  test("leaves out the current branch, the default branch and those in other worktrees", async () => {
    await git("branch", "unused")
    await git("worktree", "add", "../tree", "-b", "elsewhere")
    await git("switch", "-c", "current")
    expect(await deletable()).toEqual(["unused"])
  })

  test("leaves out unmerged work, even if it is pushed or another branch has it too", async () => {
    await work("feature")
    await git("push", "-u", "origin", "feature", "feature:copy")
    await git("branch", "copy", "feature")
    await git("symbolic-ref", "refs/heads/alias", "refs/heads/feature")
    expect(await deletable()).toEqual([])
    // Also while the copy is checked out.
    await git("switch", "copy")
    expect(await deletable()).toEqual([])
    const commit = await git("rev-parse", "feature")
    expect(await deleteChecked(mine, repo, new Map(), [{ branch: "feature", commit }])).toMatchObject({ deleted: [], kept: [{ branch: "feature" }] })
  })

  test("counts the default branch on GitHub when the local one is behind", async () => {
    await work("landed")
    await git("push", "origin", "landed:main")
    expect(await deletable()).toEqual(["landed"])
  })

  test("keeps a branch that changed since the list opened, and goes on with the others", async () => {
    const old = await git("rev-parse", "main")
    await git("branch", "moved")
    await git("branch", "unused")
    await git("commit", "--allow-empty", "-m", "next")
    await git("branch", "--force", "moved", "main")
    const result = await deleteChecked(mine, repo, new Map(), [{ branch: "moved", commit: old }, { branch: "unused", commit: old }])
    expect(result.deleted).toEqual([{ branch: "unused", commit: old }])
    expect(result.kept).toMatchObject([{ branch: "moved" }])
    expect(await branches()).toEqual(["main", "moved"])
  })

  test("offers no unmerged branch when the repository has no default branch", async () => {
    await git("branch", "unused")
    expect(await findDeletable(mine, { ...repo, defaultBranch: "" }, async () => new Map())).toEqual([])
  })

  test("changes no files and nothing on the remote", async () => {
    const commit = await work("feature")
    await git("push", "-u", "origin", "feature")
    await writeFile(join(mine, "a.txt"), "mine")
    const before = await git("status", "--porcelain")
    const merged = new Map([["feature", [{ number: 7, headSha: commit }]]])
    expect(await deleteChecked(mine, repo, merged, [{ branch: "feature", commit }])).toEqual({ deleted: [{ branch: "feature", commit }], kept: [] })
    expect(await git("status", "--porcelain")).toBe(before)
    expect(await git("ls-remote", "--heads", "origin", "feature")).toContain(commit)
    // The report's commit is enough to restore it.
    await git("branch", "feature", commit)
    expect(await git("rev-parse", "feature")).toBe(commit)
  })

  test("keeps a branch in the middle of a rebase", async () => {
    await writeFile(join(mine, "a.txt"), "base")
    await git("add", ".")
    await git("commit", "-m", "file")
    for (const branch of ["one", "two"]) {
      await git("switch", "-c", branch, "main")
      await writeFile(join(mine, "a.txt"), branch)
      await git("commit", "-am", branch)
    }
    await expect(git("rebase", "one")).rejects.toThrow()
    const commit = await git("rev-parse", "two")
    const result = await deleteChecked(mine, repo, new Map([["two", [{ number: 7, headSha: commit }]]]), [{ branch: "two", commit }])
    expect(result).toMatchObject({ deleted: [], kept: [{ branch: "two", reason: expect.stringContaining("used by worktree") }] })
    expect(await branches()).toContain("two")
  })
})
