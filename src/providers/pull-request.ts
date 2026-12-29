import type { BranchPullRequest, RepoInfo } from "../types.js"
import { GitPanelError, run } from "./exec.js"
import { currentBranch, lines } from "./git.js"
import { findRemote, getRepoInfo, parseBranchPullRequest, parseRemotes } from "./github.js"

// A push first runs the user's own hooks, which can include their tests.
const PUSH_TIMEOUT_MS = 5 * 60_000

/** The current branch's open pull request, or else the branch's name in `createFrom` if one can be created. */
export async function getBranchPullRequest(cwd: string): Promise<{ pullRequest?: BranchPullRequest; createFrom?: string }> {
  const branch = await currentBranch(cwd)
  if (!branch) return {}
  // Without a number, `gh pr view` finds the current branch's pull request and tells apart branches of forks with the same name.
  const json = await run("gh", ["pr", "view", "--json", "number,title,url,state,headRefOid"], cwd).catch((error) => {
    if (error instanceof GitPanelError && error.message.startsWith("no pull requests found")) return undefined
    throw error
  })
  const pullRequest = json && parseBranchPullRequest(json, branch)
  if (pullRequest) return { pullRequest }
  const latest = json && JSON.parse(json)
  const merged: string | undefined = latest?.state === "MERGED" ? latest.headRefOid : undefined
  return (await hasNewCommits(cwd, await getRepoInfo(cwd), branch, merged)) ? { createFrom: branch } : {}
}

/** Whether the branch has commits for a pull request, as far as known without fetching. `merged` is the last commit of one that was merged. */
export async function hasNewCommits(cwd: string, repo: RepoInfo, branch: string, merged?: string): Promise<boolean> {
  if (!repo.defaultBranch || branch === repo.defaultBranch) return false
  // After a squash or rebase, the merged commits are still not on the default branch.
  if (merged && (await run("git", ["merge-base", "--is-ancestor", "HEAD", merged], cwd).then(() => true, () => false))) return false
  const base = `refs/remotes/${await findRemote(cwd, repo.nameWithOwner)}/${repo.defaultBranch}`
  return (await run("git", ["rev-list", "--max-count=1", "HEAD", `^${base}`, "--"], cwd)).trim() !== ""
}

function config(cwd: string, key: string): Promise<string> {
  // Git fails when there is no such setting.
  return run("git", ["config", "--get", key], cwd).then((value) => value.trim(), () => "")
}

/** Where to push a branch: a remote, and the fork's `owner/name` if it is one. The user's settings come first, then where the branch already is. */
export async function pushTarget(cwd: string, repo: RepoInfo, branch: string): Promise<{ remote: string; fork?: string }> {
  const [pushRemote, pushDefault, upstreamRemote, upstreamBranch, names, base] = await Promise.all([
    config(cwd, `branch.${branch}.pushRemote`),
    config(cwd, "remote.pushDefault"),
    config(cwd, `branch.${branch}.remote`),
    config(cwd, `branch.${branch}.merge`),
    run("git", ["remote"], cwd).then(lines),
    findRemote(cwd, repo.nameWithOwner),
  ])
  const remote = pushRemote || pushDefault || (upstreamBranch === `refs/heads/${branch}` ? upstreamRemote : "") || (names.includes("origin") ? "origin" : base)
  // It can also be a URL instead of a name.
  const url = names.includes(remote) ? (await run("git", ["remote", "get-url", "--push", remote], cwd)).trim() : remote
  const [repository] = parseRemotes(`${remote}\t${url} (push)`)
  if (!repository) throw new GitPanelError("command_failed", `Can't tell which GitHub repository ${remote} pushes to.`)
  // A renamed repository can still have its old name in the only remote.
  const isFork = repository !== repo.nameWithOwner.toLowerCase() && names.length > 1
  return isFork ? { remote, fork: repository } : { remote }
}

/** GitHub's page for a new pull request, with the branches filled in. */
export function createUrl(repo: RepoInfo, branch: string, fork?: string): string {
  const encode = (name: string) => encodeURIComponent(name).replaceAll("%2F", "/")
  const owner = fork ? `${fork.split("/")[0]}:` : ""
  return `${repo.url}/compare/${encode(repo.defaultBranch)}...${owner}${encode(branch)}?expand=1`
}

/** Pushes only this branch, never with force, whatever the user's settings add. */
export async function pushTo(cwd: string, remote: string, branch: string): Promise<void> {
  // So that pulling works afterwards. Keep it if the user already chose another branch to pull from.
  const upstream = (await config(cwd, `branch.${branch}.merge`)) ? [] : ["--set-upstream"]
  const ref = `refs/heads/${branch}`
  try {
    await run("git", ["push", "--quiet", "--no-follow-tags", "--no-recurse-submodules", ...upstream, "--", remote, `${ref}:${ref}`], cwd, undefined, PUSH_TIMEOUT_MS)
  } catch (error) {
    if (error instanceof GitPanelError && /\[rejected\].*\((fetch first|non-fast-forward)\)/.test(error.stderr))
      throw new GitPanelError("command_failed", `${branch} has commits on GitHub that you don't have here. Combine them first, for example with Pull.`)
    throw error
  }
}

/**
 * Pushes the branch, which does nothing if GitHub has it already, and returns the page to create its pull request on.
 * With uncommitted files it only counts them, unless `skipUncommitted` says that they can be left out.
 */
export async function pushBranch(cwd: string, branch: string, skipUncommitted = false): Promise<{ url?: string; uncommittedFiles: number }> {
  if ((await currentBranch(cwd)) !== branch) throw new GitPanelError("command_failed", `${branch} is no longer checked out. Click Refresh.`)
  const uncommittedFiles = lines(await run("git", ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"], cwd)).length
  if (uncommittedFiles && !skipUncommitted) return { uncommittedFiles }
  const repo = await getRepoInfo(cwd)
  const { remote, fork } = await pushTarget(cwd, repo, branch)
  await pushTo(cwd, remote, branch)
  return { url: createUrl(repo, branch, fork), uncommittedFiles }
}
