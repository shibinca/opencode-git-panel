import type { BranchList } from "../types.js"
import { GitPanelError, run } from "./exec.js"

const MAX_BRANCHES = 20

// Stopping a switch halfway could leave files of both branches, so give a large repository time.
const SWITCH_TIMEOUT_MS = 80_000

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

/** The files Git names when it refuses to switch, as it would overwrite their changes. */
export function overwrittenFiles(stderr: string): string[] {
  if (!stderr.includes("would be overwritten by checkout")) return []
  return [...stderr.matchAll(/^\t(.+?)\r?$/gm)].map((match) => match[1])
}

/** Keeps uncommitted changes. If Git would have to overwrite some, it changes nothing and this returns their files. */
export async function switchBranch(cwd: string, branch: string): Promise<string[]> {
  try {
    // By default, Git could create a branch from a remote one, and replaces ignored files such as `.env` without a word.
    await run("git", ["switch", "--no-guess", "--no-overwrite-ignore", branch], cwd, undefined, SWITCH_TIMEOUT_MS)
    return []
  } catch (error) {
    const files = error instanceof GitPanelError ? overwrittenFiles(error.stderr) : []
    if (files.length) return files
    throw error
  }
}
