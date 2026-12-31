import { Plugin } from "@opencode/plugin"
import { deleteBranches, listDeletableBranches } from "./providers/delete-branch.js"
import { GitPanelError } from "./providers/exec.js"
import { createBranch, fetchBranch, fetchRemoteBranches, listBranches, pullBranch, switchBranch } from "./providers/git.js"
import {
  addComment,
  changeIssueStatus,
  changePullRequestStatus,
  deleteComment,
  getIssue,
  getPullRequest,
  getPullRequestDiff,
  getRemotes,
  listIssues,
  listPullRequests,
  mergePullRequest,
  updateComment,
} from "./providers/github.js"
import { getBranchPullRequest, pushBranch } from "./providers/pull-request.js"
import { GitPanelRpc } from "./rpc.js"
import type { BranchStart, ErrorCode, IssueAction, IssueFilter, MergeMethod, PullRequestFilter, StatusAction } from "./types.js"

/** Turns a `GitPanelError` into a declared RPC error. */
async function respond<T, E>(
  context: { error: (code: ErrorCode, message: string, data: {}) => E },
  work: () => Promise<T>,
): Promise<T | E> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof GitPanelError) return context.error(error.code, error.message, {})
    throw error
  }
}

export default Plugin.define({
  id: "opencode-git-panel",
  async setup(ctx) {
    const cwd = ctx.location.directory
    await ctx.rpc.register(GitPanelRpc, {
      getRemotes: (_input, context) => respond(context, async () => ({ names: await getRemotes(cwd) })),
      listPullRequests: (input, context) => {
        const { state, search, force } = input as { state: PullRequestFilter; search?: string; force?: boolean }
        return respond(context, () => listPullRequests(cwd, state, search, force))
      },
      listBranches: (_input, context) => respond(context, () => listBranches(cwd)),
      switchBranch: (input, context) => {
        const { branch, remote } = input as { branch: string; remote?: string }
        return respond(context, async () => ({ blockedBy: await switchBranch(cwd, branch, remote) }))
      },
      createBranch: (input, context) => {
        const { name, start } = input as { name: string; start: BranchStart }
        return respond(context, async () => ({ blockedBy: await createBranch(cwd, name, start) }))
      },
      fetchRemoteBranches: (_input, context) =>
        respond(context, async () => {
          await fetchRemoteBranches(cwd)
          return {}
        }),
      fetchBranch: (_input, context) => respond(context, () => fetchBranch(cwd)),
      pullBranch: (input, context) => {
        const { branch } = input as { branch: string }
        return respond(context, async () => ({ blockedBy: await pullBranch(cwd, branch) }))
      },
      listDeletableBranches: (_input, context) => respond(context, () => listDeletableBranches(cwd)),
      deleteBranches: (input, context) => {
        const { branches } = input as { branches: { branch: string; commit: string }[] }
        return respond(context, () => deleteBranches(cwd, branches))
      },
      pushBranch: (input, context) => {
        const { branch, skipUncommitted } = input as { branch: string; skipUncommitted?: boolean }
        return respond(context, () => pushBranch(cwd, branch, skipUncommitted))
      },
      getBranchPullRequest: (_input, context) => respond(context, () => getBranchPullRequest(cwd)),
      getPullRequest: (input, context) => {
        const { number } = input as { number: number }
        return respond(context, async () => ({ detail: await getPullRequest(cwd, number) }))
      },
      getPullRequestDiff: (input, context) => {
        const { number } = input as { number: number }
        return respond(context, () => getPullRequestDiff(cwd, number))
      },
      listIssues: (input, context) => {
        const { state, search, force } = input as { state: IssueFilter; search?: string; force?: boolean }
        return respond(context, () => listIssues(cwd, state, search, force))
      },
      getIssue: (input, context) => {
        const { number } = input as { number: number }
        return respond(context, async () => ({ detail: await getIssue(cwd, number) }))
      },
      addComment: (input, context) => {
        const { number, body } = input as { number: number; body: string }
        return respond(context, async () => {
          await addComment(cwd, number, body)
          return {}
        })
      },
      changePullRequestStatus: (input, context) => {
        const { number, action } = input as { number: number; action: StatusAction }
        return respond(context, async () => {
          await changePullRequestStatus(cwd, number, action)
          return {}
        })
      },
      changeIssueStatus: (input, context) => {
        const { number, action } = input as { number: number; action: IssueAction }
        return respond(context, async () => {
          await changeIssueStatus(cwd, number, action)
          return {}
        })
      },
      mergePullRequest: (input, context) => {
        const { number, method, headSha } = input as { number: number; method: MergeMethod; headSha: string }
        return respond(context, async () => {
          await mergePullRequest(cwd, number, method, headSha)
          return {}
        })
      },
      updateComment: (input, context) => {
        const { id, body } = input as { id: number; body: string }
        return respond(context, async () => {
          await updateComment(cwd, id, body)
          return {}
        })
      },
      deleteComment: (input, context) => {
        const { id } = input as { id: number }
        return respond(context, async () => {
          await deleteComment(cwd, id)
          return {}
        })
      },
    })
  },
})
