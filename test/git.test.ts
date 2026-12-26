import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { run } from "../src/providers/exec"
import { listBranches, overwrittenFiles, parseBranches, switchBranch } from "../src/providers/git"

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
