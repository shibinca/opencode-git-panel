import type { DeletableBranch, DeletableBranches, DeleteResult, RepoInfo } from "../types.js"
import { GitPanelError, run } from "./exec.js"
import { currentBranch, lines } from "./git.js"
import { findRemote, getRepoInfo, mergedPullRequests, type MergedPullRequests } from "./github.js"

const MAX_DELETABLE = 20

type Ref = { ref: string; commit: string; symref: string; worktree: string }

/** The local branches that may be deleted, apart from what their commits say, and the latest commits of the default branch, here and on GitHub. */
async function readBranches(cwd: string, repo: RepoInfo): Promise<{ candidates: { branch: string; commit: string }[]; defaults: string[] }> {
  const base = `refs/remotes/${await findRemote(cwd, repo.nameWithOwner)}/${repo.defaultBranch}`
  const format = "--format=%(refname)%09%(objectname)%09%(symref)%09%(worktreepath)"
  const [output, current] = await Promise.all([
    run("git", ["for-each-ref", "--sort=-committerdate", format, "refs/heads", base], cwd),
    currentBranch(cwd),
  ])
  const refs = lines(output)
    .map((line): Ref => {
      const [ref, commit, symref, worktree] = line.split("\t")
      return { ref, commit, symref, worktree }
    })
    // Another name for a branch, which keeps no commits itself.
    .filter(({ symref }) => !symref)
  const candidates = refs
    .filter(({ ref, worktree }) => ref.startsWith("refs/heads/") && !worktree)
    .map(({ ref, commit }) => ({ branch: ref.slice("refs/heads/".length), commit }))
    // Where file names ignore case, the current branch can be checked out in another case, and then Git doesn't recognize it.
    .filter(({ branch }) => branch !== repo.defaultBranch && branch.toLowerCase() !== current.toLowerCase())
  const defaults = refs.filter(({ ref }) => ref === base || ref === `refs/heads/${repo.defaultBranch}`).map(({ commit }) => commit)
  return { candidates, defaults }
}

/** The branches that can be deleted without losing commits, the merged ones first. */
export async function findDeletable(cwd: string, repo: RepoInfo, merged: MergedPullRequests): Promise<DeletableBranch[]> {
  const { candidates, defaults } = await readBranches(cwd, repo)
  // Only the default branch counts. A second branch at the same commit doesn't mean that the work in it is done.
  const onDefault = new Set(
    defaults.length ? lines(await run("git", ["for-each-ref", "--format=%(objectname)", ...defaults.map((commit) => `--merged=${commit}`), "refs/heads"], cwd)) : [],
  )
  const found = candidates.flatMap(({ branch, commit }): DeletableBranch[] => {
    // The name alone could be an older pull request, or one from a fork.
    const pullRequest = merged.get(branch)?.find(({ headSha }) => headSha === commit)?.number
    if (pullRequest) return [{ branch, commit, pullRequest }]
    return onDefault.has(commit) ? [{ branch, commit }] : []
  })
  return [...found.filter(({ pullRequest }) => pullRequest), ...found.filter(({ pullRequest }) => !pullRequest)]
}

export async function listDeletableBranches(cwd: string): Promise<DeletableBranches> {
  const repo = await getRepoInfo(cwd)
  const { candidates } = await readBranches(cwd, repo)
  const merged = await mergedPullRequests(cwd, repo, candidates.map(({ branch }) => branch))
  const found = await findDeletable(cwd, repo, merged)
  return { branches: found.slice(0, MAX_DELETABLE), hasMore: found.length > MAX_DELETABLE }
}

/** Checks again right before each deletion, as a branch can change while the others are deleted. */
export async function deleteChecked(
  cwd: string,
  repo: RepoInfo,
  merged: MergedPullRequests,
  branches: { branch: string; commit: string }[],
): Promise<DeleteResult> {
  const result: DeleteResult = { deleted: [], kept: [] }
  for (const { branch, commit } of branches) {
    try {
      const found = (await findDeletable(cwd, repo, merged)).find((item) => item.branch === branch && item.commit === commit)
      if (!found) throw new GitPanelError("command_failed", "It changed, or it is in use now.")
      // `-d` doesn't recognize squash merges. `-D` still refuses a branch that a worktree uses, also during a rebase.
      await run("git", ["branch", "--quiet", "-D", "--", branch], cwd)
      result.deleted.push({ branch, commit })
    } catch (error) {
      if (!(error instanceof GitPanelError)) throw error
      // Go on, so that the commits of those already deleted are still reported.
      result.kept.push({ branch, reason: error.message })
    }
  }
  return result
}

export async function deleteBranches(cwd: string, branches: { branch: string; commit: string }[]): Promise<DeleteResult> {
  const repo = await getRepoInfo(cwd)
  const merged = await mergedPullRequests(cwd, repo, branches.map(({ branch }) => branch))
  return deleteChecked(cwd, repo, merged, branches)
}
