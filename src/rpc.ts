import { Rpc } from "@opencode/plugin/rpc"

const noData = { type: "object", additionalProperties: false } as const

const errors = {
  not_a_git_repo: noData,
  cli_not_found: noData,
  not_authenticated: noData,
  repo_inaccessible: noData,
  not_found: noData,
  command_failed: noData,
} as const

// Outputs are only checked at the top level. `types.ts` describes their full shape.
export const GitPanelRpc = Rpc.define({
  id: "git-panel",
  methods: {
    /** Returns `{ names: string[] }`, the lower-case `owner/name` of each Git remote. */
    getRemotes: {
      input: noData,
      output: {
        type: "object",
        properties: { names: { type: "array" } },
        required: ["names"],
      },
      errors,
    },
    /** Returns `PullRequestList`. */
    listPullRequests: {
      input: {
        type: "object",
        properties: {
          state: { type: "string", enum: ["open", "closed", "merged", "all"] },
          search: { type: "string" },
          force: { type: "boolean" },
        },
        required: ["state"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { repo: { type: "object" }, items: { type: "array" }, hasMore: { type: "boolean" } },
        required: ["repo", "items", "hasMore"],
      },
      errors,
    },
    /** Returns `BranchList`. */
    listBranches: {
      input: noData,
      output: {
        type: "object",
        properties: {
          root: { type: "string" },
          branches: { type: "array" },
          current: { type: "string" },
          hasMore: { type: "boolean" },
          remoteBranches: { type: "array" },
          hasMoreRemote: { type: "boolean" },
        },
        required: ["root", "branches", "hasMore", "remoteBranches", "hasMoreRemote"],
      },
      errors,
    },
    /**
     * Switches to a local branch. With `remote`, creates it first from that remote's branch. Returns `{ blockedBy: string[] }`, the files with changes that Git would have
     * to overwrite. When there are any, nothing was changed.
     */
    switchBranch: {
      input: {
        type: "object",
        properties: { branch: { type: "string", minLength: 1 }, remote: { type: "string", minLength: 1 } },
        required: ["branch"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { blockedBy: { type: "array" } },
        required: ["blockedBy"],
      },
      errors,
    },
    /** Creates a branch and switches to it. `start` is a `BranchStart`. Returns the same as `switchBranch`. */
    createBranch: {
      input: {
        type: "object",
        properties: { name: { type: "string", minLength: 1 }, start: { type: "object" } },
        required: ["name", "start"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { blockedBy: { type: "array" } },
        required: ["blockedBy"],
      },
      errors,
    },
    /** Fetches from the remote, which changes no files, and returns `BranchStatus`. */
    fetchBranch: {
      input: noData,
      output: {
        type: "object",
        properties: {
          root: { type: "string" },
          branch: { type: "string" },
          ahead: { type: "integer" },
          behind: { type: "integer" },
        },
        required: ["root", "ahead", "behind"],
      },
      errors,
    },
    /** Brings the remote branches that `listBranches` returns up to date. Changes no files, tags or local branches. */
    fetchRemoteBranches: { input: noData, output: noData, errors },
    /** Moves `branch` to the commits fetched last, if it is still checked out. Returns the same as `switchBranch`. */
    pullBranch: {
      input: {
        type: "object",
        properties: { branch: { type: "string", minLength: 1 } },
        required: ["branch"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { blockedBy: { type: "array" } },
        required: ["blockedBy"],
      },
      errors,
    },
    /** Returns `DeletableBranches`. Asks GitHub which branches were merged, so it takes a second or more. */
    listDeletableBranches: {
      input: noData,
      output: {
        type: "object",
        properties: { branches: { type: "array" }, hasMore: { type: "boolean" } },
        required: ["branches", "hasMore"],
      },
      errors,
    },
    /** Deletes local branches that still are at `commit` and can still be deleted without losing commits. Returns `DeleteResult`. */
    deleteBranches: {
      input: {
        type: "object",
        properties: {
          branches: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: { branch: { type: "string", minLength: 1 }, commit: { type: "string", minLength: 40 } },
              required: ["branch", "commit"],
              additionalProperties: false,
            },
          },
        },
        required: ["branches"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { deleted: { type: "array" }, kept: { type: "array" } },
        required: ["deleted", "kept"],
      },
      errors,
    },
    /**
     * Pushes `branch`, if it is still checked out. Returns `{ url?, uncommittedFiles }`: the web page to create its pull
     * request on, and how many files are not committed. If there are any, it pushes nothing and leaves out `url`, unless
     * `skipUncommitted` is set.
     */
    pushBranch: {
      input: {
        type: "object",
        properties: { branch: { type: "string", minLength: 1 }, skipUncommitted: { type: "boolean" } },
        required: ["branch"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { url: { type: "string" }, uncommittedFiles: { type: "integer" } },
        required: ["uncommittedFiles"],
      },
      errors,
    },
    /**
     * Returns `{ pullRequest?: BranchPullRequest, createFrom?: string }`. `createFrom` is the current branch when it has no
     * open pull request but has commits for one.
     */
    getBranchPullRequest: {
      input: noData,
      output: {
        type: "object",
        properties: { pullRequest: { type: "object" }, createFrom: { type: "string" } },
      },
      errors,
    },
    /** Returns `{ detail: PullRequestDetail }`. */
    getPullRequest: {
      input: {
        type: "object",
        properties: { number: { type: "integer", minimum: 1 } },
        required: ["number"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { detail: { type: "object" } },
        required: ["detail"],
      },
      errors,
    },
    /** Returns `PullRequestDiff`. */
    getPullRequestDiff: {
      input: {
        type: "object",
        properties: { number: { type: "integer", minimum: 1 } },
        required: ["number"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { patch: { type: "string" }, omittedFiles: { type: "integer" } },
        required: ["patch", "omittedFiles"],
      },
      errors,
    },
    /** Returns `IssueList`. */
    listIssues: {
      input: {
        type: "object",
        properties: {
          state: { type: "string", enum: ["open", "closed", "all"] },
          search: { type: "string" },
          force: { type: "boolean" },
        },
        required: ["state"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { repo: { type: "object" }, items: { type: "array" }, hasMore: { type: "boolean" } },
        required: ["repo", "items", "hasMore"],
      },
      errors,
    },
    /** Returns `{ detail: IssueDetail }`. */
    getIssue: {
      input: {
        type: "object",
        properties: { number: { type: "integer", minimum: 1 } },
        required: ["number"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { detail: { type: "object" } },
        required: ["detail"],
      },
      errors,
    },
    /** Comments on a pull request or an issue. */
    addComment: {
      input: {
        type: "object",
        properties: { number: { type: "integer", minimum: 1 }, body: { type: "string", minLength: 1 } },
        required: ["number", "body"],
        additionalProperties: false,
      },
      output: noData,
      errors,
    },
    updateComment: {
      input: {
        type: "object",
        properties: { id: { type: "integer", minimum: 1 }, body: { type: "string", minLength: 1 } },
        required: ["id", "body"],
        additionalProperties: false,
      },
      output: noData,
      errors,
    },
    deleteComment: {
      input: {
        type: "object",
        properties: { id: { type: "integer", minimum: 1 } },
        required: ["id"],
        additionalProperties: false,
      },
      output: noData,
      errors,
    },
    /** Marks a pull request as ready, converts it to a draft, closes it or reopens it. */
    changePullRequestStatus: {
      input: {
        type: "object",
        properties: {
          number: { type: "integer", minimum: 1 },
          action: { type: "string", enum: ["ready", "draft", "close", "reopen"] },
        },
        required: ["number", "action"],
        additionalProperties: false,
      },
      output: noData,
      errors,
    },
    /** Closes an issue, as completed or as not planned, or reopens it. */
    changeIssueStatus: {
      input: {
        type: "object",
        properties: {
          number: { type: "integer", minimum: 1 },
          action: { type: "string", enum: ["close", "close-not-planned", "reopen"] },
        },
        required: ["number", "action"],
        additionalProperties: false,
      },
      output: noData,
      errors,
    },
    /** Merges a pull request, only if `headSha` is still its latest commit. */
    mergePullRequest: {
      input: {
        type: "object",
        properties: {
          number: { type: "integer", minimum: 1 },
          method: { type: "string", enum: ["merge", "squash", "rebase"] },
          headSha: { type: "string", minLength: 40 },
        },
        required: ["number", "method", "headSha"],
        additionalProperties: false,
      },
      output: noData,
      errors,
    },
  },
  events: {},
})
