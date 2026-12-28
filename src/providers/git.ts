import { lstat } from "node:fs/promises"
import { join } from "node:path"
import type { BranchList, BranchStart, BranchStatus, RemoteBranch } from "../types.js"
import { GitPanelError, run } from "./exec.js"
import { parseRemotes } from "./github.js"

const MAX_BRANCHES = 20

/**
 * For commands that change files. A file monitor can miss an edit, which Git would then overwrite, and files in
 * submodules are left alone.
 */
const SAFE_CONFIG = ["-c", "core.fsmonitor=false", "-c", "submodule.recurse=false"]

// Fetching every branch can take a while, and nobody waits for it.
const FETCH_ALL_TIMEOUT_MS = 80_000

/**
 * A plain `git fetch` follows the user's settings, which can delete local tags or overwrite local branches. That must
 * not happen in the background, so these only allow updates of the branches that are named after them.
 */
const SAFE_FETCH = ["fetch", "--quiet", "--no-tags", "--no-prune", "--no-recurse-submodules", "--no-write-fetch-head", "--no-auto-maintenance", "--refmap="]

/** Which branches still exist, for each folder and remote. Git keeps branches it once fetched, and pruning could lose commits. */
const existingBranches = new Map<string, Map<string, Set<string>>>()

/** Reads one branch per line, with "*" before the current one and a space before the others. */
export function parseBranches(output: string): Omit<BranchList, "root" | "remoteBranches" | "hasMoreRemote"> {
  const all = lines(output)
  const current = all.find((line) => line.startsWith("*"))?.slice(1)
  const others = all.filter((line) => !line.startsWith("*")).map((line) => line.slice(1))
  return {
    branches: [...(current ? [current] : []), ...others].slice(0, MAX_BRANCHES),
    ...(current ? { current } : {}),
    hasMore: all.length > MAX_BRANCHES,
  }
}

function lines(output: string): string[] {
  return output.split(/\r?\n/).filter(Boolean)
}

/**
 * Reads one ref such as "origin/main" per line, followed by a tab and, for a pointer such as "origin/HEAD", its target.
 * Leaves out pointers, branches that exist locally, and those known to be deleted.
 */
export function parseRemoteBranches(
  output: string,
  remotes: string[],
  localBranches: string[],
  existing?: Map<string, Set<string>>,
): Pick<BranchList, "remoteBranches" | "hasMoreRemote"> {
  // Where file names ignore case, Git can't keep two branches that differ only in case.
  const local = new Set(localBranches.map((branch) => branch.toLowerCase()))
  // A remote's name can contain a slash, so try the longest first.
  const byLength = [...remotes].sort((a, b) => b.length - a.length)
  const found: RemoteBranch[] = []
  for (const line of lines(output)) {
    const [ref, pointer] = line.split("\t")
    const remote = byLength.find((name) => ref.startsWith(`${name}/`))
    if (pointer || !remote) continue
    const branch = ref.slice(remote.length + 1)
    const known = existing?.get(remote)
    if (!local.has(branch.toLowerCase()) && (!known || known.has(branch))) found.push({ remote, branch })
  }
  return { remoteBranches: found.slice(0, MAX_BRANCHES), hasMoreRemote: found.length > MAX_BRANCHES }
}

export async function listBranches(cwd: string): Promise<BranchList> {
  const refs = (format: string, prefix: string) => run("git", ["for-each-ref", "--sort=-committerdate", `--format=${format}`, prefix], cwd)
  const [root, branches, remoteBranches, remotes] = await Promise.all([
    run("git", ["rev-parse", "--show-toplevel"], cwd),
    refs("%(HEAD)%(refname:lstrip=2)", "refs/heads"),
    refs("%(refname:lstrip=2)%09%(symref)", "refs/remotes"),
    run("git", ["remote"], cwd),
  ])
  const localBranches = lines(branches).map((line) => line.slice(1))
  return {
    root: root.trim(),
    ...parseBranches(branches),
    ...parseRemoteBranches(remoteBranches, lines(remotes), localBranches, existingBranches.get(cwd)),
  }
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

/** Fetches only the current branch, into its remote-tracking branch. */
async function fetchUpstream(cwd: string): Promise<void> {
  const branch = await currentBranch(cwd)
  if (!branch) return
  const format = "--format=%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream)"
  const [remote, source, target] = (await run("git", ["for-each-ref", format, `refs/heads/${branch}`], cwd)).trim().split("\t")
  if (!remote || !source || !target?.startsWith("refs/remotes/")) return
  await run("git", [...SAFE_FETCH, "--", remote, `+${source}:${target}`], cwd)
}

/** Fetches the branches of one remote that the user's settings fetch, but only into remote-tracking branches. */
async function fetchRemote(cwd: string, remote: string): Promise<void> {
  const configured = lines(await run("git", ["config", "--get-all", `remote.${remote}.fetch`], cwd))
  const wanted = configured.filter((refspec) => refspec.includes(`:refs/remotes/${remote}/`))
  const excluded = configured.filter((refspec) => refspec.startsWith("^"))
  if (wanted.length) await run("git", [...SAFE_FETCH, "--", remote, ...wanted, ...excluded], cwd, undefined, FETCH_ALL_TIMEOUT_MS)
}

/** Without a connection, the list keeps showing what is known. */
export async function fetchRemoteBranches(cwd: string): Promise<void> {
  const remotes = lines(await run("git", ["remote"], cwd))
  const existing = existingBranches.get(cwd) ?? new Map<string, Set<string>>()
  existingBranches.set(cwd, existing)
  await Promise.allSettled(
    remotes.flatMap((remote) => [
      fetchRemote(cwd, remote),
      run("git", ["ls-remote", "--heads", "--", remote], cwd).then((output) => {
        existing.set(remote, new Set(lines(output).map((line) => line.replace(/^.*\trefs\/heads\//, ""))))
      }),
    ]),
  )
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

/** Refuses to leave commits that only a detached HEAD has. */
async function checkNoLostCommits(cwd: string): Promise<void> {
  if (await currentBranch(cwd)) return
  const lost = await run("git", ["rev-list", "--max-count=1", "HEAD", "--not", "--branches", "--tags", "--remotes"], cwd)
  if (lost.trim()) throw new GitPanelError("command_failed", "You have commits that aren't on any branch. Create a branch for them first, or they would be lost.")
}

/** With `remote`, creates a local branch from the remote's one. Git does that last, so a refused switch leaves no branch behind. */
export async function switchBranch(cwd: string, branch: string, remote?: string): Promise<string[]> {
  const ref = remote ? `refs/remotes/${remote}/${branch}` : `refs/heads/${branch}`
  // Git would read a name such as "--force" as an option.
  if (branch.startsWith("-")) throw new GitPanelError("command_failed", `${branch} is not a valid branch name.`)
  await run("git", ["show-ref", "--verify", ref], cwd)
  await checkNoLostCommits(cwd)
  // `--create` fails if there is a local branch of that name, so it never overwrites one.
  if (remote) return updateFiles(cwd, ref, ["switch", "--quiet", "--no-overwrite-ignore", "--create", branch, "--track", ref])
  // Without `--no-guess`, Git could create a branch from a remote one.
  return updateFiles(cwd, ref, ["switch", "--quiet", "--no-guess", "--no-overwrite-ignore", branch])
}

async function checkNewName(cwd: string, name: string): Promise<void> {
  const valid = name !== "HEAD" && !name.startsWith("-") && (await run("git", ["check-ref-format", `refs/heads/${name}`], cwd).then(() => true, () => false))
  if (!valid) throw new GitPanelError("command_failed", `"${name}" is not a valid branch name. Use letters, numbers, "-" and "/", without spaces.`)
  // Where file names ignore case, a second branch that differs only in case could hide the first.
  const branches = lines(await run("git", ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"], cwd))
  const taken = branches.find((branch) => branch.toLowerCase() === name.toLowerCase())
  if (taken) throw new GitPanelError("command_failed", `There is already a branch named ${taken}.`)
}

/** Fetches a branch of a GitHub repository and returns its newest commit. */
async function fetchLatest(cwd: string, repository: string, branch: string): Promise<string> {
  const output = await run("git", ["remote", "-v"], cwd)
  // A remote can push to another repository than it fetches from.
  const fetchLines = lines(output).filter((line) => line.includes(" (fetch)"))
  const remotes = fetchLines.map((line) => [line.split("\t")[0], line])
  // A renamed repository can still have its old name here, but a single remote can only be that one.
  const remote = remotes.length === 1 ? remotes[0] : remotes.find(([, line]) => parseRemotes(line).includes(repository.toLowerCase()))
  if (!remote) throw new GitPanelError("command_failed", `No Git remote of this folder points to ${repository}.`)
  const target = `refs/remotes/${remote[0]}/${branch}`
  await run("git", [...SAFE_FETCH, "--", remote[0], `+refs/heads/${branch}:${target}`], cwd)
  return (await run("git", ["rev-parse", "--verify", `${target}^{commit}`], cwd)).trim()
}

/**
 * Creates a branch and switches to it. `--create` never overwrites one, and `--no-track` keeps the new branch from
 * pushing to or pulling from the one it started at.
 */
export async function createBranch(cwd: string, name: string, start: BranchStart): Promise<string[]> {
  await checkNewName(cwd, name)
  const args = ["switch", "--quiet", "--no-overwrite-ignore", "--no-track", "--create", name]
  if (start.from === "latest") {
    await checkNoLostCommits(cwd)
    const commit = await fetchLatest(cwd, start.repository, start.branch)
    return updateFiles(cwd, commit, [...args, commit])
  }
  if ((await currentBranch(cwd)) !== (start.branch ?? ""))
    throw new GitPanelError("command_failed", `${start.branch ?? "The commit you started from"} is no longer checked out. Click Refresh.`)
  // Stays at the same commit, so no files change.
  await run("git", [...SAFE_CONFIG, ...args], cwd, undefined, 0)
  return []
}

/** Only fast-forwards, to the commits that `fetchBranch` got, so it never creates a merge. */
export async function pullBranch(cwd: string, branch: string): Promise<string[]> {
  if ((await currentBranch(cwd)) !== branch) throw new GitPanelError("command_failed", `${branch} is no longer checked out. Click Refresh.`)
  const target = (await run("git", ["rev-parse", "--verify", "@{upstream}^{commit}"], cwd)).trim()
  // The user's settings can add options to a merge, so turn off the ones that matter.
  return updateFiles(cwd, target, ["merge", "--quiet", "--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore", target])
}
