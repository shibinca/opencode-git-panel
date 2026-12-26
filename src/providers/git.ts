import type { BranchList, BranchStatus } from "../types.js"
import { GitPanelError, run } from "./exec.js"

const MAX_BRANCHES = 20

// Stopping a switch or pull halfway could leave files of both versions, so give a large repository time.
const UPDATE_TIMEOUT_MS = 80_000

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

export async function fetchBranch(cwd: string): Promise<BranchStatus> {
  const root = await run("git", ["rev-parse", "--show-toplevel"], cwd)
  // Offline or without a remote, compare with what was fetched before.
  await run("git", ["fetch", "--quiet"], cwd).catch(() => {})
  // Without the option, this could briefly lock the repository while an agent uses it.
  const status = await run("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=no"], cwd)
  return { root: root.trim(), ...parseBranchStatus(status) }
}

/** The files Git names when it refuses to switch or pull, as it would overwrite their changes. */
export function overwrittenFiles(stderr: string): string[] {
  if (!/would be overwritten by (checkout|merge)/.test(stderr)) return []
  return [...stderr.matchAll(/^\t(.+?)\r?$/gm)].map((match) => match[1])
}

/**
 * Runs a command that changes files but keeps uncommitted changes. If Git would have to overwrite some, it changes
 * nothing and this returns their files. By default Git replaces ignored files such as `.env` without a word, so
 * `args` need `--no-overwrite-ignore`.
 */
async function updateFiles(cwd: string, args: string[]): Promise<string[]> {
  try {
    await run("git", args, cwd, undefined, UPDATE_TIMEOUT_MS)
    return []
  } catch (error) {
    const files = error instanceof GitPanelError ? overwrittenFiles(error.stderr) : []
    if (files.length) return files
    throw error
  }
}

export function switchBranch(cwd: string, branch: string): Promise<string[]> {
  // Without `--no-guess`, Git could create a branch from a remote one.
  return updateFiles(cwd, ["switch", "--no-guess", "--no-overwrite-ignore", branch])
}

/** Only fast-forwards, to the commits that `fetchBranch` got, so it never creates a merge. */
export async function pullBranch(cwd: string, branch: string): Promise<string[]> {
  const current = (await run("git", ["branch", "--show-current"], cwd)).trim()
  if (current !== branch) throw new GitPanelError("command_failed", `${branch} is no longer checked out. Click Refresh.`)
  return updateFiles(cwd, ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "@{upstream}"])
}
