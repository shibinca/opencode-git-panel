import { lstat } from "node:fs/promises"
import { join } from "node:path"
import type { BranchList, BranchStatus } from "../types.js"
import { GitPanelError, run } from "./exec.js"

const MAX_BRANCHES = 20

/**
 * For commands that change files. A file monitor can miss an edit, which Git would then overwrite, and files in
 * submodules are left alone.
 */
const SAFE_CONFIG = ["-c", "core.fsmonitor=false", "-c", "submodule.recurse=false"]

/** Reads one branch per line, with "*" before the current one and a space before the others. */
export function parseBranches(output: string): Omit<BranchList, "root"> {
  const lines = output.split(/\r?\n/).filter(Boolean)
  const current = lines.find((line) => line.startsWith("*"))?.slice(1)
  const others = lines.filter((line) => !line.startsWith("*")).map((line) => line.slice(1))
  return {
    branches: [...(current ? [current] : []), ...others].slice(0, MAX_BRANCHES),
    ...(current ? { current } : {}),
    hasMore: lines.length > MAX_BRANCHES,
  }
}

export async function listBranches(cwd: string): Promise<BranchList> {
  const [root, branches] = await Promise.all([
    run("git", ["rev-parse", "--show-toplevel"], cwd),
    run("git", ["for-each-ref", "--sort=-committerdate", "--format=%(HEAD)%(refname:lstrip=2)", "refs/heads"], cwd),
  ])
  return { root: root.trim(), ...parseBranches(branches) }
}

/** Reads `git status --porcelain=v2 --branch`. It has no counts without a remote branch, or when that was deleted. */
export function parseBranchStatus(output: string): Omit<BranchStatus, "root"> {
  const branch = /^# branch\.head (.+?)\r?$/m.exec(output)?.[1]
  const counts = /^# branch\.ab \+(\d+) -(\d+)/m.exec(output)
  return {
    ...(branch && branch !== "(detached)" ? { branch } : {}),
    ahead: Number(counts?.[1] ?? 0),
    behind: Number(counts?.[2] ?? 0),
  }
}

/**
 * Fetches only the current branch, into its remote-tracking branch. A plain `git fetch` follows the user's settings,
 * which can delete local tags or overwrite local branches. That must not happen in the background.
 */
async function fetchUpstream(cwd: string): Promise<void> {
  const branch = await currentBranch(cwd)
  if (!branch) return
  const format = "--format=%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream)"
  const [remote, source, target] = (await run("git", ["for-each-ref", format, `refs/heads/${branch}`], cwd)).trim().split("\t")
  if (!remote || !source || !target?.startsWith("refs/remotes/")) return
  const flags = ["--quiet", "--no-tags", "--no-prune", "--no-recurse-submodules", "--no-write-fetch-head", "--no-auto-maintenance", "--refmap="]
  await run("git", ["fetch", ...flags, "--", remote, `+${source}:${target}`], cwd)
}

export async function fetchBranch(cwd: string): Promise<BranchStatus> {
  const root = await run("git", ["rev-parse", "--show-toplevel"], cwd)
  // Offline, compare with what was fetched before.
  await fetchUpstream(cwd).catch(() => {})
  // Without the option, this could briefly lock the repository while an agent uses it.
  const status = await run("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=no"], cwd)
  return { root: root.trim(), ...parseBranchStatus(status) }
}

/** The files Git names when it refuses to switch or pull, as it would overwrite their changes. */
export function overwrittenFiles(stderr: string): string[] {
  if (!/would be overwritten by (checkout|merge)/.test(stderr)) return []
  return [...stderr.matchAll(/^\t(.+?)\r?$/gm)].map((match) => match[1])
}

/** Empty on a detached HEAD. */
async function currentBranch(cwd: string): Promise<string> {
  return (await run("git", ["branch", "--show-current"], cwd)).trim()
}

/**
 * The files on disk that differ from HEAD and that moving to `target` would replace or delete. Git checks this too, but
 * it trusts its index, file times and settings. This compares the contents, so that a change Git misses is still safe.
 */
async function filesAtRisk(root: string, target: string): Promise<string[]> {
  // Pairs of ":<old mode> <new mode> <old hash> <new hash> <status>" and a path.
  const fields = (await run("git", ["diff-tree", "-r", "-z", "--no-renames", "HEAD", target], root)).split("\0")
  const changes = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [mode, , hash, , status] = fields[i].slice(1).split(" ")
    const path = fields[i + 1]
    const isFile = await lstat(join(root, path)).then((stat) => stat.isFile(), () => false)
    if (isFile) changes.push({ mode, hash, status, path })
  }
  // Where names ignore case, a file whose name only changes case is on disk under its new name too.
  const deleted = new Set(changes.filter(({ status }) => status === "D").map(({ path }) => path.toLowerCase()))
  const untracked = changes.filter(({ status, path }) => status === "A" && !deleted.has(path.toLowerCase()))
  const tracked = changes.filter(({ status, mode }) => status !== "A" && mode.startsWith("100"))
  if (!tracked.length) return untracked.map(({ path }) => path)

  const paths = tracked.map(({ path }) => path)
  const attributes = (await run("git", ["check-attr", "-z", "--stdin", "filter"], root, paths.join("\0"))).split("\0")
  // A filter such as nbstripout removes parts of a file before Git compares it, so a change can't be seen. LFS keeps everything.
  const filtered = paths.filter((_, index) => !["unspecified", "unset", "lfs"].includes(attributes[index * 3 + 2]))
  if (filtered.length)
    throw new GitPanelError("command_failed", `A Git filter can hide changes in ${filtered.slice(0, 3).join(", ")}. Use a terminal instead, after checking ${filtered.length === 1 ? "it" : "them"}.`)

  const hash = async (...flags: string[]) =>
    (await run("git", ["-c", "core.safecrlf=false", "hash-object", "--stdin-paths", ...flags], root, `${paths.join("\n")}\n`)).trim().split(/\r?\n/)
  // Files stored with Windows line endings only match without conversion.
  const [converted, exact] = await Promise.all([hash(), hash("--no-filters")])
  const changed = tracked.filter((file, index) => file.hash !== converted[index] && file.hash !== exact[index])
  return [...untracked, ...changed].map(({ path }) => path)
}

/**
 * Moves the working tree to `target` with a Git command that keeps uncommitted changes. If some are in the way, it
 * changes nothing and this returns their files. By default Git replaces ignored files such as `.env` without a word,
 * so `args` need `--no-overwrite-ignore`. When any check fails, nothing is changed.
 */
async function updateFiles(cwd: string, target: string, args: string[]): Promise<string[]> {
  const root = (await run("git", ["rev-parse", "--show-toplevel"], cwd)).trim()
  const atRisk = await filesAtRisk(root, target)
  if (atRisk.length) return atRisk
  try {
    // No timeout, as stopping Git halfway would leave files of both versions.
    await run("git", [...SAFE_CONFIG, ...args], cwd, undefined, 0)
    return []
  } catch (error) {
    const files = error instanceof GitPanelError ? overwrittenFiles(error.stderr) : []
    if (files.length) return files
    throw error
  }
}

export async function switchBranch(cwd: string, branch: string): Promise<string[]> {
  const ref = `refs/heads/${branch}`
  // Git would read a name such as "--force" as an option.
  if (branch.startsWith("-")) throw new GitPanelError("command_failed", `${branch} is not a valid branch name.`)
  await run("git", ["show-ref", "--verify", ref], cwd)
  if (!(await currentBranch(cwd))) {
    const lost = await run("git", ["rev-list", "--max-count=1", "HEAD", "--not", "--branches", "--tags", "--remotes"], cwd)
    if (lost.trim()) throw new GitPanelError("command_failed", "You have commits that aren't on any branch. Create a branch for them first, or they would be lost.")
  }
  // Without `--no-guess`, Git could create a branch from a remote one.
  return updateFiles(cwd, ref, ["switch", "--quiet", "--no-guess", "--no-overwrite-ignore", branch])
}

/** Only fast-forwards, to the commits that `fetchBranch` got, so it never creates a merge. */
export async function pullBranch(cwd: string, branch: string): Promise<string[]> {
  if ((await currentBranch(cwd)) !== branch) throw new GitPanelError("command_failed", `${branch} is no longer checked out. Click Refresh.`)
  const target = (await run("git", ["rev-parse", "--verify", "@{upstream}^{commit}"], cwd)).trim()
  // The user's settings can add options to a merge, so turn off the ones that matter.
  return updateFiles(cwd, target, ["merge", "--quiet", "--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore", target])
}
