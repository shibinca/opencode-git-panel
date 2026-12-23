import { Rpc } from "@opencode/plugin/rpc"

const noData = { type: "object", additionalProperties: false } as const

const errors = {
  not_a_git_repo: noData,
  cli_not_found: noData,
  not_authenticated: noData,
  command_failed: noData,
} as const

export const GitPanelRpc = Rpc.define({
  id: "git-panel",
  methods: {
    getRepoInfo: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          repo: {
            type: "object",
            properties: {
              host: { type: "string" },
              nameWithOwner: { type: "string" },
              url: { type: "string" },
              defaultBranch: { type: "string" },
              currentBranch: { type: "string" },
              isPrivate: { type: "boolean" },
              issuesEnabled: { type: "boolean" },
            },
            required: ["host", "nameWithOwner", "url", "defaultBranch", "isPrivate", "issuesEnabled"],
            additionalProperties: false,
          },
        },
        required: ["repo"],
        additionalProperties: false,
      },
      errors,
    },
  },
  events: {},
})
