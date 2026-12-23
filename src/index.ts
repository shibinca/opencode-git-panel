import { Plugin } from "@opencode/plugin"
import { GitPanelError } from "./providers/exec.js"
import { getPullRequest, getPullRequestDiff, listPullRequests } from "./providers/github.js"
import { GitPanelRpc } from "./rpc.js"
import type { ErrorCode, PullRequestFilter } from "./types.js"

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
      listPullRequests: (input, context) => {
        const { state, force } = input as { state: PullRequestFilter; force?: boolean }
        return respond(context, () => listPullRequests(cwd, state, force))
      },
      getPullRequest: (input, context) => {
        const { number } = input as { number: number }
        return respond(context, async () => ({ detail: await getPullRequest(cwd, number) }))
      },
      getPullRequestDiff: (input, context) => {
        const { number } = input as { number: number }
        return respond(context, () => getPullRequestDiff(cwd, number))
      },
    })
  },
})
