import type { BranchPullRequest, NewPullRequest, PullRequestForm, RepoInfo } from "../types.js"
import { GitPanelError, run } from "./exec.js"
import { currentBranch, fetchLatest, lines, listRemoteBranches } from "./git.js"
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

/** Where to push a branch: a remote, and its repository. The user's settings come first, then where the branch already is. */
export async function pushTarget(cwd: string, repo: RepoInfo, branch: string): Promise<{ remote: string; repository: string; isFork: boolean }> {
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
  return { remote, repository: isFork ? repository : repo.nameWithOwner, isFork }
}

/** The repository's template, if it has a single one. GitHub also uses the one on the base branch. */
async function template(cwd: string, commit: string): Promise<string> {
  const list = (...paths: string[]) => run("git", ["ls-tree", "-z", "--name-only", "--full-tree", commit, ...paths], cwd)
  const files = (await Promise.all([list(".github/"), list(), list("docs/")])).join("").split("\0")
  const path = files.find((file) => /^(\.github\/|docs\/)?pull_request_template(\.md|\.txt)?$/i.test(file))
  // The name can also be a folder of several templates.
  if (!path || (await run("git", ["cat-file", "-t", `${commit}:${path}`], cwd)).trim() !== "blob") return ""
  return (await run("git", ["show", `${commit}:${path}`], cwd)).replaceAll("\r\n", "\n").trimEnd()
}

/** What the form shows. Fetches the base branch first, so the number of commits is right. */
export async function readForm(cwd: string, repo: RepoInfo, base: string): Promise<PullRequestForm> {
  const branch = await currentBranch(cwd)
  if (!branch) throw new GitPanelError("command_failed", "No branch is checked out. Create one first.")
  if (!base) throw new GitPanelError("command_failed", "This repository has no default branch yet.")
  const remote = await findRemote(cwd, repo.nameWithOwner)
  const [target, commit] = await Promise.all([pushTarget(cwd, repo, branch), fetchLatest(cwd, remote, base)])
  const [root, commits, status, bases, body] = await Promise.all([
    run("git", ["rev-parse", "--show-toplevel"], cwd),
    run("git", ["log", "--format=%s", "HEAD", `^${commit}`, "--"], cwd),
    run("git", ["--no-optional-locks", "status", "--porcelain"], cwd),
    listRemoteBranches(cwd, remote, branch),
    template(cwd, commit),
  ])
  const count = Number((await run("git", ["rev-list", "--count", "HEAD", `^${commit}`, "--"], cwd)).trim())
  return {
    root: root.trim(),
    branch,
    base,
    bases: [...new Set([repo.defaultBranch, base, ...bases])].filter((name) => name && (name !== branch || target.isFork)),
    pushesTo: target.repository,
    commits: count,
    uncommittedFiles: lines(status).length,
    title: count === 1 ? commits.trim() : "",
    body,
  }
}

export async function getPullRequestForm(cwd: string, base?: string): Promise<PullRequestForm> {
  const repo = await getRepoInfo(cwd)
  return readForm(cwd, repo, base ?? repo.defaultBranch)
}

/** Pushes only this branch, never with force, whatever the user's settings add. */
export async function pushBranch(cwd: string, remote: string, branch: string): Promise<void> {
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

/** Pushes the branch and returns the new pull request's number. */
export async function createPullRequest(cwd: string, input: NewPullRequest): Promise<number> {
  const { branch, base, title, body, isDraft } = input
  const repo = await getRepoInfo(cwd)
  if ((await currentBranch(cwd)) !== branch) throw new GitPanelError("command_failed", `${branch} is no longer checked out. Switch back to it first.`)
  const { remote, repository, isFork } = await pushTarget(cwd, repo, branch)
  await pushBranch(cwd, remote, branch)
  const head = isFork ? `${repository.split("/")[0]}:${branch}` : branch
  const flags = [`--base=${base}`, `--head=${head}`, `--title=${title}`, "--body-file=-", ...(isDraft ? ["--draft"] : [])]
  try {
    const url = await run("gh", ["pr", "create", "-R", `${repo.host}/${repo.nameWithOwner}`, ...flags], cwd, body)
    const number = Number(/\/pull\/(\d+)/.exec(url)?.[1])
    if (!number) throw new GitPanelError("command_failed", "GitHub did not return its number. Refresh to see whether it was created.")
    return number
  } catch (error) {
    if (!(error instanceof GitPanelError)) throw error
    throw new GitPanelError(error.code, `${branch} was pushed, but the pull request was not created. ${error.message}`)
  }
}
