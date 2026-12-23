import type { RepoInfo } from "../types.js"
import { run } from "./exec.js"

export function parseRepoView(json: string, currentBranch: string): RepoInfo {
  const data = JSON.parse(json)
  return {
    host: new URL(data.url).host,
    nameWithOwner: data.nameWithOwner,
    url: data.url,
    defaultBranch: data.defaultBranchRef?.name ?? "",
    ...(currentBranch ? { currentBranch } : {}),
    isPrivate: data.isPrivate,
    issuesEnabled: data.hasIssuesEnabled,
  }
}

/** `gh repo view` picks the repo: `gh repo set-default` if set, otherwise `upstream` before `origin`. */
export async function getRepoInfo(cwd: string): Promise<RepoInfo> {
  await run("git", ["rev-parse", "--show-toplevel"], cwd)
  const [json, branch] = await Promise.all([
    run("gh", ["repo", "view", "--json", "nameWithOwner,url,defaultBranchRef,isPrivate,hasIssuesEnabled"], cwd),
    run("git", ["branch", "--show-current"], cwd),
  ])
  return parseRepoView(json, branch)
}
