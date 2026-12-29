import type { DeletableBranch, DeletableBranches, DeleteResult, RepoInfo } from "../types.js"
import { GitPanelError, run } from "./exec.js"
import { currentBranch, lines } from "./git.js"
import { findRemote, getRepoInfo, mergedPullRequests, type MergedPullRequests } from "./github.js"

const MAX_DELETABLE = 20

type LocalBranch = { branch: string; commit: string }

/** `candidates` may be deleted, apart from what their commits say. `defaults` are the latest commits of the default branch. */
type Branches = { candidates: LocalBranch[]; defaults: string[] }

/** The default branch, here and as last fetched from GitHub. An empty repository has none. */
async function defaultRefs(cwd: string, repo: RepoInfo): Promise<string[]> {
  if (!repo.defaultBranch) return []
  return [`refs/heads/${repo.defaultBranch}`, `refs/remotes/${await findRemote(cwd, repo.nameWithOwner)}/${repo.defaultBranch}`]
}

/** Reads all local branches, or only `branch`. */
async function readBranches(cwd: string, repo: RepoInfo, defaults: string[], branch?: string): Promise<Branches> {
  const format = "--format=%(refname)%09%(objectname)%09%(symref)%09%(worktreepath)"
  const [output, current] = await Promise.all([
    run("git", ["for-each-ref", "--sort=-committerdate", format, branch ? `refs/heads/${branch}` : "refs/heads", ...defaults], cwd),
    currentBranch(cwd),
  ])
  // Where file names ignore case, a branch can be checked out in another case, and then Git doesn't recognize it.
  const inUse = [repo.defaultBranch, current].map((name) => name.toLowerCase())
  const refs = lines(output)
    .map((line) => {
      const [ref, commit, symref, worktree] = line.split("\t")
      return { ref, commit, symref, worktree }
    })
    // Another name for a branch, which keeps no commits itself.
    .filter(({ symref }) => !symref)
  return {
    candidates: refs
      .filter(({ ref, worktree }) => ref.startsWith("refs/heads/") && !worktree)
      .map(({ ref, commit }) => ({ branch: ref.slice("refs/heads/".length), commit }))
      .filter(({ branch }) => !inUse.includes(branch.toLowerCase())),
    defaults: [...new Set(refs.filter(({ ref }) => defaults.includes(ref)).map(({ commit }) => commit))],
  }
}

/** The candidates that can be deleted without losing commits, the merged ones first. */
async function selectDeletable(cwd: string, { candidates, defaults }: Branches, merged: MergedPullRequests): Promise<DeletableBranch[]> {
  const withPullRequest = candidates.flatMap(({ branch, commit }) => {
    // The name alone could be an older pull request, or one from a fork.
    const pullRequest = merged.get(branch)?.find(({ headSha }) => headSha === commit)?.number
    return pullRequest ? [{ branch, commit, pullRequest }] : []
  })
  const others = candidates.filter(({ branch }) => !withPullRequest.some((item) => item.branch === branch))
  if (!others.length || !defaults.length) return withPullRequest
  // Only the default branch counts. A second branch at the same commit doesn't mean that the work in it is done.
  const scope = others.length === 1 ? `refs/heads/${others[0].branch}` : "refs/heads"
  const onDefault = lines(await run("git", ["for-each-ref", "--format=%(objectname)", ...defaults.map((commit) => `--merged=${commit}`), scope], cwd))
  return [...withPullRequest, ...others.filter(({ commit }) => onDefault.includes(commit))]
}

export async function findDeletable(
  cwd: string,
  repo: RepoInfo,
  lookUpMerged: (branches: string[]) => Promise<MergedPullRequests>,
): Promise<DeletableBranch[]> {
  const branches = await readBranches(cwd, repo, await defaultRefs(cwd, repo))
  if (!branches.candidates.length) return []
  return selectDeletable(cwd, branches, await lookUpMerged(branches.candidates.map(({ branch }) => branch)))
}

export async function listDeletableBranches(cwd: string): Promise<DeletableBranches> {
  const repo = await getRepoInfo(cwd)
  const found = await findDeletable(cwd, repo, (branches) => mergedPullRequests(cwd, repo, branches))
  return { branches: found.slice(0, MAX_DELETABLE), hasMore: found.length > MAX_DELETABLE }
}

/**
 * Checks again right before each deletion, as a branch can change while the others are deleted. It reads only that
 * branch, as every Git command takes time and the panel stops waiting after a while.
 */
export async function deleteChecked(cwd: string, repo: RepoInfo, merged: MergedPullRequests, branches: LocalBranch[]): Promise<DeleteResult> {
  const result: DeleteResult = { deleted: [], kept: [] }
  const defaults = await defaultRefs(cwd, repo)
  for (const { branch, commit } of branches) {
    try {
      const found = await selectDeletable(cwd, await readBranches(cwd, repo, defaults, branch), merged)
      if (!found.some((item) => item.branch === branch && item.commit === commit)) throw new GitPanelError("command_failed", "It changed, or it is in use now.")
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

export async function deleteBranches(cwd: string, branches: LocalBranch[]): Promise<DeleteResult> {
  const repo = await getRepoInfo(cwd)
  const merged = await mergedPullRequests(cwd, repo, branches.map(({ branch }) => branch))
  return deleteChecked(cwd, repo, merged, branches)
}
