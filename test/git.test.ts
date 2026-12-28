import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { classifyError, run } from "../src/providers/exec"
import {
  createBranch,
  fetchBranch,
  fetchRemoteBranches,
  listBranches,
  overwrittenFiles,
  parseBranchStatus,
  parseBranches,
  parseRemoteBranches,
  pullBranch,
  switchBranch,
} from "../src/providers/git"
import { hasNewCommits, pushBranch, pushTarget, readForm } from "../src/providers/pull-request"
import type { RepoInfo } from "../src/types"

// These run many Git commands, which start slowly on Windows.
setDefaultTimeout(30_000)

test("parseBranches puts the current branch first and limits the list", () => {
  expect(parseBranches(" feature/round\n*main\n old\n")).toEqual({
    branches: ["main", "feature/round", "old"],
    current: "main",
    hasMore: false,
  })
  // Detached HEAD.
  expect(parseBranches(" main\n")).toEqual({ branches: ["main"], hasMore: false })
  expect(parseBranches("")).toEqual({ branches: [], hasMore: false })
  const many = parseBranches(`${" b\n".repeat(20)}*old\n`)
  expect(many).toMatchObject({ current: "old", hasMore: true })
  expect(many.branches).toHaveLength(20)
  expect(many.branches[0]).toBe("old")
})

test("parseRemoteBranches leaves out pointers, local and deleted branches", () => {
  const output = "origin/new\t\norigin/HEAD\trefs/remotes/origin/main\norigin/main\t\norigin/old\t\nteam/a/new\t\npr/1\t\n"
  expect(parseRemoteBranches(output, ["origin", "team", "team/a"], ["Main"], new Map([["origin", new Set(["main", "new"])]]))).toEqual({
    remoteBranches: [{ remote: "origin", branch: "new" }, { remote: "team/a", branch: "new" }],
    hasMoreRemote: false,
  })
  const many = parseRemoteBranches(Array.from({ length: 21 }, (_, i) => `origin/b${i}\t\n`).join(""), ["origin"], [])
  expect(many.remoteBranches).toHaveLength(20)
  expect(many.hasMoreRemote).toBe(true)
})

test("parseBranchStatus copes without a remote branch or a branch", () => {
  const head = "# branch.oid abc\n# branch.head main\n"
  expect(parseBranchStatus(`${head}# branch.upstream origin/main\n# branch.ab +1 -3\n`)).toEqual({ branch: "main", ahead: 1, behind: 3 })
  // Also what Git says when the remote branch was deleted.
  expect(parseBranchStatus(`${head}# branch.upstream origin/main\n`)).toEqual({ branch: "main", ahead: 0, behind: 0 })
  expect(parseBranchStatus("# branch.oid abc\n# branch.head (detached)\n")).toEqual({ ahead: 0, behind: 0 })
})

test("overwrittenFiles ignores other errors", () => {
  expect(overwrittenFiles("fatal: invalid reference: nope")).toEqual([])
})

describe("switchBranch", () => {
  let repo = ""
  const git = (...args: string[]) => run("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], repo)
  const write = (file: string, text: string) => writeFile(join(repo, file), text)

  beforeAll(async () => {
    repo = await mkdtemp(join(tmpdir(), "git-panel-"))
    await git("init", "-b", "main")
    await mkdir(join(repo, "sub"))
    await write("a.txt", "main")
    await write("sub/é b.txt", "main")
    await write("same.txt", "same")
    await write(".gitignore", ".env")
    await git("add", ".")
    await git("commit", "-m", "1")
    await git("switch", "-c", "other")
    await write("a.txt", "other")
    await write("sub/é b.txt", "other")
    await write("new.txt", "other")
    await write(".env", "other")
    await git("add", ".")
    await git("add", "-f", ".env")
    await git("commit", "-m", "2")
    await git("switch", "main")
  })

  afterAll(() => rm(repo, { recursive: true, force: true }))

  test("names every file in the way and changes nothing", async () => {
    await write("a.txt", "mine")
    await write("sub/é b.txt", "mine")
    await write("new.txt", "mine")
    expect((await switchBranch(repo, "other")).sort()).toEqual(["a.txt", "new.txt", "sub/é b.txt"])
    expect((await listBranches(join(repo, "sub"))).current).toBe("main")
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("mine")
    await git("checkout", "--", ".")
    await rm(join(repo, "new.txt"))
  })

  test("never replaces an ignored file", async () => {
    await write(".env", "mine")
    expect(await switchBranch(repo, "other")).toEqual([".env"])
    expect(await readFile(join(repo, ".env"), "utf8")).toBe("mine")
    await rm(join(repo, ".env"))
  })

  test("switches and keeps changes that don't clash", async () => {
    await write("same.txt", "mine")
    expect(await switchBranch(repo, "other")).toEqual([])
    expect((await listBranches(repo)).current).toBe("other")
    expect(await readFile(join(repo, "same.txt"), "utf8")).toBe("mine")
  })

  test("reports a branch that doesn't exist", async () => {
    await expect(switchBranch(repo, "nope")).rejects.toMatchObject({ code: "command_failed", message: expect.stringContaining("nope") })
  })
})

describe("pullBranch", () => {
  let folder = ""
  let mine = ""
  let theirs = ""
  const git = (cwd: string, ...args: string[]) =>
    run("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], cwd)
  const commit = async (cwd: string, file: string, text: string) => {
    await writeFile(join(cwd, file), text)
    await git(cwd, "add", "-f", file)
    await git(cwd, "commit", "-m", file)
  }

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "git-panel-"))
    mine = join(folder, "mine")
    theirs = join(folder, "theirs")
    await git(folder, "init", "--bare", "-b", "main", "remote.git")
    await git(folder, "clone", "remote.git", "theirs")
    await git(theirs, "switch", "-C", "main")
    await commit(theirs, ".gitignore", ".env")
    await commit(theirs, "a.txt", "1")
    await git(theirs, "push", "-u", "origin", "main")
    await git(folder, "clone", "remote.git", "mine")
    await commit(theirs, "a.txt", "2")
    await commit(theirs, ".env", "theirs")
    await git(theirs, "push")
  })

  afterAll(() => rm(folder, { recursive: true, force: true }))

  test("fetching finds new commits and changes no files", async () => {
    expect(await fetchBranch(mine)).toMatchObject({ branch: "main", ahead: 0, behind: 2 })
    expect(await readFile(join(mine, "a.txt"), "utf8")).toBe("1")
  })

  test("names changed and ignored files in the way and changes nothing", async () => {
    await writeFile(join(mine, "a.txt"), "mine")
    expect(await pullBranch(mine, "main")).toEqual(["a.txt"])
    expect(await readFile(join(mine, "a.txt"), "utf8")).toBe("mine")
    await git(mine, "checkout", "--", ".")
    await writeFile(join(mine, ".env"), "mine")
    expect(await pullBranch(mine, "main")).toEqual([".env"])
    expect(await readFile(join(mine, ".env"), "utf8")).toBe("mine")
    await rm(join(mine, ".env"))
  })

  test("refuses when another branch is checked out", async () => {
    await expect(pullBranch(mine, "other")).rejects.toMatchObject({ message: expect.stringContaining("no longer checked out") })
  })

  test("pulls, and never merges a branch that diverged", async () => {
    expect(await pullBranch(mine, "main")).toEqual([])
    expect(await readFile(join(mine, "a.txt"), "utf8")).toBe("2")
    expect(await fetchBranch(mine)).toMatchObject({ ahead: 0, behind: 0 })
    await commit(mine, "b.txt", "mine")
    await commit(theirs, "c.txt", "theirs")
    await git(theirs, "push")
    expect(await fetchBranch(mine)).toMatchObject({ ahead: 1, behind: 1 })
    await expect(pullBranch(mine, "main")).rejects.toMatchObject({ code: "command_failed" })
  })
})

// Changes that Git itself doesn't notice, or settings that make it less careful.
describe("never loses work", () => {
  let folder = ""
  let repo = ""
  const git = (...args: string[]) => run("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], repo)
  const file = () => join(repo, "a.txt")

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "git-panel-"))
  })
  afterAll(() => rm(folder, { recursive: true, force: true }))

  /** "other" changes a.txt and is the upstream of "main", so both switching and pulling would replace it. */
  beforeEach(async () => {
    repo = await mkdtemp(join(folder, "repo-"))
    await git("init", "-b", "main")
    await git("config", "core.autocrlf", "false")
    await writeFile(file(), "main\n")
    await git("add", ".")
    await git("commit", "-m", "1")
    await git("switch", "-c", "other")
    await writeFile(file(), "other\n")
    await git("commit", "-am", "2")
    await git("switch", "main")
    await git("branch", "--set-upstream-to=other")
  })

  const expectBlocked = async (text: string) => {
    expect(await switchBranch(repo, "other")).toEqual(["a.txt"])
    expect(await pullBranch(repo, "main")).toEqual(["a.txt"])
    expect(await readFile(file(), "utf8")).toBe(text)
  }

  test("when a file monitor misses the change", async () => {
    const hook = join(folder, "monitor.sh").replaceAll("\\", "/")
    await writeFile(hook, '#!/bin/sh\nprintf "token\\0"\n', { mode: 0o755 })
    await git("config", "core.fsmonitor", hook)
    await git("update-index", "--fsmonitor")
    await git("status")
    await writeFile(file(), "mine\n")
    await expectBlocked("mine\n")
  })

  test("when the change keeps the size and time", async () => {
    const past = new Date(Date.now() - 86_400_000)
    await utimes(file(), past, past)
    await git("update-index", "--refresh")
    await writeFile(file(), "mine\n")
    await utimes(file(), past, past)
    expect((await stat(file())).size).toBe(5)
    await expectBlocked("mine\n")
  })

  test("when a filter could hide the change", async () => {
    await writeFile(join(repo, ".git", "info", "attributes"), "a.txt filter=strip\n")
    await git("config", "filter.strip.clean", "grep -v mine")
    await writeFile(file(), "main\nmine\n")
    await git("add", "a.txt")
    await expect(switchBranch(repo, "other")).rejects.toThrow("filter can hide changes in a.txt")
    await expect(pullBranch(repo, "main")).rejects.toThrow("filter can hide changes in a.txt")
    expect(await readFile(file(), "utf8")).toBe("main\nmine\n")
  })

  test("when commits are on no branch", async () => {
    await git("switch", "--detach")
    await git("commit", "--allow-empty", "-m", "mine")
    await expect(switchBranch(repo, "other")).rejects.toThrow("aren't on any branch")
    // They are safe once a branch has them.
    await git("branch", "keep")
    expect(await switchBranch(repo, "other")).toEqual([])
  })

  test("when a name looks like an option", async () => {
    await writeFile(file(), "mine\n")
    await expect(switchBranch(repo, "--discard-changes")).rejects.toThrow("not a valid branch name")
    expect(await readFile(file(), "utf8")).toBe("mine\n")
  })

  test("when the user's settings squash merges", async () => {
    await git("config", "branch.main.mergeOptions", "--squash")
    expect(await pullBranch(repo, "main")).toEqual([])
    expect(await git("rev-parse", "main")).toBe(await git("rev-parse", "other"))
  })

  test("when the user's settings make a fetch delete tags and branches", async () => {
    const remote = await mkdtemp(join(folder, "remote-"))
    await run("git", ["init", "--bare", "-b", "main", remote], folder)
    await git("remote", "add", "origin", remote)
    await git("push", "-u", "origin", "main")
    await git("push", "origin", "other:main")
    await git("update-ref", "refs/remotes/origin/main", "main")
    await git("tag", "mine")
    await git("config", "fetch.prune", "true")
    await git("config", "fetch.pruneTags", "true")
    await git("config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/heads/*")
    expect(await fetchBranch(repo)).toMatchObject({ branch: "main", ahead: 0, behind: 1 })
    expect(await git("tag")).toContain("mine")
    expect(await git("branch")).toContain("other")
  })
})

describe("remote branches", () => {
  let folder = ""
  let mine = ""
  let theirs = ""
  const git = (cwd: string, ...args: string[]) =>
    run("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], cwd)
  const push = async (branch: string, text: string) => {
    await git(theirs, "switch", "-C", branch, "main")
    await writeFile(join(theirs, "a.txt"), text)
    await git(theirs, "commit", "-am", branch)
    await git(theirs, "push", "-u", "origin", branch)
  }

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "git-panel-"))
    mine = join(folder, "mine")
    theirs = join(folder, "theirs")
    await git(folder, "init", "--bare", "-b", "main", "remote.git")
    await git(folder, "clone", "remote.git", "theirs")
    await git(theirs, "switch", "-C", "main")
    await writeFile(join(theirs, "a.txt"), "main")
    await git(theirs, "add", ".")
    await git(theirs, "commit", "-m", "1")
    await git(theirs, "push", "-u", "origin", "main")
    await push("deleted", "deleted")
    await git(folder, "clone", "remote.git", "mine")
    await git(theirs, "push", "origin", "--delete", "deleted")
    await push("feature/new", "new")
  })

  afterAll(() => rm(folder, { recursive: true, force: true }))

  test("fetching finds new and deleted ones, and touches nothing local", async () => {
    await git(mine, "tag", "mine")
    await git(mine, "branch", "mine")
    await git(mine, "config", "fetch.prune", "true")
    await git(mine, "config", "fetch.pruneTags", "true")
    await git(mine, "config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/heads/*")
    expect((await listBranches(mine)).remoteBranches).toEqual([{ remote: "origin", branch: "deleted" }])
    await fetchRemoteBranches(mine)
    expect((await listBranches(mine)).remoteBranches).toEqual([{ remote: "origin", branch: "feature/new" }])
    expect(await git(mine, "tag")).toContain("mine")
    expect((await listBranches(mine)).branches.sort()).toEqual(["main", "mine"])
    // Hidden, but its commits are still there.
    expect(await git(mine, "branch", "-r")).toContain("origin/deleted")
  })

  test("a blocked switch creates no branch", async () => {
    await writeFile(join(mine, "a.txt"), "mine")
    expect(await switchBranch(mine, "feature/new", "origin")).toEqual(["a.txt"])
    expect(await readFile(join(mine, "a.txt"), "utf8")).toBe("mine")
    expect((await listBranches(mine)).branches).not.toContain("feature/new")
    await git(mine, "checkout", "--", ".")
  })

  test("switching creates a branch that tracks the remote one, and never overwrites a local one", async () => {
    expect(await switchBranch(mine, "feature/new", "origin")).toEqual([])
    expect(await readFile(join(mine, "a.txt"), "utf8")).toBe("new")
    expect(await listBranches(mine)).toMatchObject({ current: "feature/new", remoteBranches: [] })
    expect((await git(mine, "rev-parse", "--abbrev-ref", "@{upstream}")).trim()).toBe("origin/feature/new")
    await git(mine, "commit", "--allow-empty", "-m", "mine")
    const before = await git(mine, "rev-parse", "feature/new")
    await git(mine, "switch", "main")
    await expect(switchBranch(mine, "feature/new", "origin")).rejects.toThrow("already exists")
    expect(await git(mine, "rev-parse", "feature/new")).toBe(before)
  })
})

describe("creating branches", () => {
  let folder = ""
  let mine = ""
  let theirs = ""
  let repository = ""
  const git = async (cwd: string, ...args: string[]) =>
    (await run("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], cwd)).trim()
  const branches = () => git(mine, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads")
  const upstream = (branch: string) => git(mine, "for-each-ref", "--format=%(upstream)", `refs/heads/${branch}`)

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "git-panel-"))
    mine = join(folder, "mine")
    theirs = join(folder, "theirs")
    // A local remote's last two folders are read as its owner and name.
    repository = "Acme/Widgets"
    await mkdir(join(folder, "acme"))
    await git(folder, "init", "--bare", "-b", "main", "acme/widgets.git")
    await git(folder, "clone", "acme/widgets.git", "theirs")
    await git(theirs, "switch", "-C", "main")
    await writeFile(join(theirs, "a.txt"), "old")
    await writeFile(join(theirs, "b.txt"), "b")
    await git(theirs, "add", ".")
    await git(theirs, "commit", "-m", "1")
    await git(theirs, "push", "-u", "origin", "main")
    await git(folder, "clone", "acme/widgets.git", "mine")
    await git(mine, "switch", "-c", "feature")
    // Would make new branches track the one they start at.
    await git(mine, "config", "branch.autoSetupMerge", "always")
    await writeFile(join(theirs, "a.txt"), "new")
    await git(theirs, "commit", "-am", "2")
    await git(theirs, "push")
  })

  afterEach(() => rm(folder, { recursive: true, force: true }))

  test("from the current branch keeps every change", async () => {
    await writeFile(join(mine, "a.txt"), "staged")
    await git(mine, "add", "a.txt")
    await writeFile(join(mine, "b.txt"), "changed")
    await writeFile(join(mine, "c.txt"), "untracked")
    const before = await git(mine, "status", "--porcelain")
    expect(await createBranch(mine, "next", { from: "current", branch: "feature" })).toEqual([])
    expect(await git(mine, "branch", "--show-current")).toBe("next")
    expect(await git(mine, "status", "--porcelain")).toBe(before)
    expect(await git(mine, "rev-parse", "next")).toBe(await git(mine, "rev-parse", "feature"))
    expect(await upstream("next")).toBe("")
    await expect(createBranch(mine, "other", { from: "current", branch: "feature" })).rejects.toThrow("no longer checked out")
    expect(await branches()).toBe("feature\nmain\nnext")
  })

  test("from a detached HEAD keeps its commits", async () => {
    await git(mine, "switch", "--detach")
    await git(mine, "commit", "--allow-empty", "-m", "loose")
    const commit = await git(mine, "rev-parse", "HEAD")
    await expect(createBranch(mine, "next", { from: "latest", repository, branch: "main" })).rejects.toThrow("aren't on any branch")
    expect(await createBranch(mine, "next", { from: "current" })).toEqual([])
    expect(await git(mine, "rev-parse", "next")).toBe(commit)
  })

  test("from the latest default branch fetches it, and leaves the local one alone", async () => {
    const local = await git(mine, "rev-parse", "main")
    await writeFile(join(mine, "b.txt"), "changed")
    // The other remote has no such branch, so picking it would fail.
    await git(folder, "init", "--bare", "me.git")
    await git(mine, "remote", "add", "fork", "../me.git")
    // Only where a remote fetches from counts, not where it pushes to.
    await git(mine, "remote", "set-url", "--push", "origin", "no_push")
    await git(mine, "remote", "set-url", "--push", "fork", "../acme/widgets.git")
    expect(await createBranch(mine, "next", { from: "latest", repository, branch: "main" })).toEqual([])
    expect(await git(mine, "rev-parse", "HEAD")).toBe(await git(theirs, "rev-parse", "main"))
    expect(await readFile(join(mine, "a.txt"), "utf8")).toBe("new")
    expect(await readFile(join(mine, "b.txt"), "utf8")).toBe("changed")
    expect(await git(mine, "rev-parse", "main")).toBe(local)
    expect(await upstream("next")).toBe("")
  })

  test("creates nothing when a change is in the way or the fetch fails", async () => {
    await writeFile(join(mine, "a.txt"), "mine")
    expect(await createBranch(mine, "next", { from: "latest", repository, branch: "main" })).toEqual(["a.txt"])
    expect(await readFile(join(mine, "a.txt"), "utf8")).toBe("mine")
    await git(mine, "checkout", "--", ".")
    await git(mine, "remote", "set-url", "origin", "../missing.git")
    await expect(createBranch(mine, "next", { from: "latest", repository, branch: "main" })).rejects.toThrow()
    expect(await git(mine, "branch", "--show-current")).toBe("feature")
    expect(await branches()).toBe("feature\nmain")
  })

  test("refuses names that are taken or not valid", async () => {
    const create = (name: string) => createBranch(mine, name, { from: "current", branch: "feature" })
    await expect(create("main")).rejects.toThrow("already a branch named main")
    await expect(create("Main")).rejects.toThrow("already a branch named main")
    for (const name of ["my branch", "--force", "-f", "a..b", "@{-1}", "a:b", "x.lock", "HEAD"]) await expect(create(name)).rejects.toThrow("not a valid branch name")
    expect(await branches()).toBe("feature\nmain")
  })
})

describe("creating pull requests", () => {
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
  const git = async (cwd: string, ...args: string[]) =>
    (await run("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], cwd)).trim()
  const commit = (message: string) => git(mine, "commit", "--allow-empty", "-m", message)
  const remoteRefs = (name: string) => git(join(folder, name), "for-each-ref", "--format=%(refname) %(objectname)")

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "git-panel-"))
    mine = join(folder, "mine")
    // A local remote's last two folders are read as its owner and name.
    for (const owner of ["acme", "me"]) {
      await mkdir(join(folder, owner))
      await git(folder, "init", "--bare", "-b", "main", `${owner}/widgets.git`)
    }
    await git(folder, "clone", "acme/widgets.git", "mine")
    await git(mine, "switch", "-C", "main")
    await mkdir(join(mine, ".github"))
    await writeFile(join(mine, ".github", "Pull_Request_Template.md"), "**What**\r\n\r\n**Why**\r\n")
    await git(mine, "add", ".")
    await commit("base")
    await git(mine, "push", "-u", "origin", "main")
    await git(mine, "switch", "-c", "feature/new")
  })

  afterEach(() => rm(folder, { recursive: true, force: true }))

  test("needs commits that were not merged yet", async () => {
    expect(await hasNewCommits(mine, repo, "feature/new")).toBe(false)
    await commit("one")
    expect(await hasNewCommits(mine, repo, "feature/new")).toBe(true)
    expect(await hasNewCommits(mine, repo, "main")).toBe(false)
    const merged = await git(mine, "rev-parse", "HEAD")
    expect(await hasNewCommits(mine, repo, "feature/new", merged)).toBe(false)
    await commit("two")
    expect(await hasNewCommits(mine, repo, "feature/new", merged)).toBe(true)
  })

  test("the form counts commits and uncommitted files, and suggests texts", async () => {
    await commit("one")
    await mkdir(join(mine, "sub"))
    await writeFile(join(mine, "sub", "a.txt"), "new")
    await git(mine, "push", "origin", "main:refs/heads/next")
    // Also from a subfolder.
    expect(await readForm(join(mine, "sub"), repo, "main")).toMatchObject({
      branch: "feature/new",
      base: "main",
      bases: ["main", "next"],
      pushesTo: "Acme/Widgets",
      commits: 1,
      uncommittedFiles: 1,
      title: "one",
      body: "**What**\n\n**Why**",
    })
    await commit("two")
    expect(await readForm(mine, repo, "main")).toMatchObject({ commits: 2, title: "" })
    await expect(readForm(mine, repo, "missing")).rejects.toThrow()
  })

  test("pushes to the fork, or where the settings say", async () => {
    await git(mine, "remote", "rename", "origin", "upstream")
    await git(mine, "remote", "add", "origin", "../me/widgets.git")
    expect(await pushTarget(mine, repo, "feature/new")).toEqual({ remote: "origin", repository: "me/widgets", isFork: true })
    // Tracks a branch of another name, so that isn't where it goes.
    await git(mine, "branch", "--set-upstream-to=upstream/main")
    expect((await pushTarget(mine, repo, "feature/new")).remote).toBe("origin")
    await git(mine, "config", "branch.feature/new.pushRemote", "upstream")
    expect(await pushTarget(mine, repo, "feature/new")).toEqual({ remote: "upstream", repository: "Acme/Widgets", isFork: false })
  })

  test("pushes only this branch, and never with force", async () => {
    await commit("one")
    await git(mine, "tag", "-a", "v1", "-m", "v1")
    await git(mine, "branch", "other")
    await git(mine, "config", "push.followTags", "true")
    await git(mine, "config", "push.default", "matching")
    await git(mine, "config", "remote.origin.push", "+refs/heads/*:refs/heads/*")
    await pushBranch(mine, "origin", "feature/new")
    const head = await git(mine, "rev-parse", "HEAD")
    const pushed = await remoteRefs("acme/widgets.git")
    expect(pushed.split("\n")).toEqual([`refs/heads/feature/new ${head}`, expect.stringMatching(/^refs\/heads\/main /)])
    expect(await git(mine, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/feature/new")

    await git(mine, "commit", "--amend", "--allow-empty", "-m", "changed")
    await expect(pushBranch(mine, "origin", "feature/new")).rejects.toThrow("commits on GitHub that you don't have")
    expect(await remoteRefs("acme/widgets.git")).toBe(pushed)
  })

  test("shows GitHub's own reason for a refusal", () => {
    const stderr = "pull request create failed: GraphQL: Head sha can't be blank, No commits between main and new (createPullRequest)\n"
    expect(classifyError(stderr).message).toBe("Head sha can't be blank, No commits between main and new")
  })
})
