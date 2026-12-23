import { Plugin } from "@opencode/plugin"
import { GitPanelError } from "./providers/exec.js"
import { getRepoInfo } from "./providers/github.js"
import { GitPanelRpc } from "./rpc.js"

export default Plugin.define({
  id: "opencode-git-panel",
  async setup(ctx) {
    await ctx.rpc.register(GitPanelRpc, {
      getRepoInfo: async (_input, context) => {
        try {
          return { repo: await getRepoInfo(ctx.location.directory) }
        } catch (error) {
          if (error instanceof GitPanelError) return context.error(error.code, error.message, {})
          throw error
        }
      },
    })
  },
})
