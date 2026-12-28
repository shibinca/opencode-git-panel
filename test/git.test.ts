import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { run } from "../src/providers/exec"
import {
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
