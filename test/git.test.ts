import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { run } from "../src/providers/exec"
import { fetchBranch, listBranches, overwrittenFiles, parseBranchStatus, parseBranches, pullBranch, switchBranch } from "../src/providers/git"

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
