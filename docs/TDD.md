# Technical Design Document: `opencode-git-panel`

- **Status**: Slices 1-7 built. v1 is complete.
- **Target Platform**: OpenCode V2 (`@opencode/plugin` pinned to `2.6.6`, OpenCode Desktop GUI Contract `1.22`)
- **Location**: `C:\shibin\projects\opencode-git-panel`
- **Primary Forge (v1)**: GitHub via local `gh` CLI (`2.87+`)
- **Future Forges**: GitLab (`glab`), Azure DevOps, Bitbucket behind the same forge-neutral RPC contract

---

## 1. Overview & Goals

`opencode-git-panel` is an OpenCode V2 plugin providing a native **OpenCode Desktop side panel** to browse, inspect, and pull context from a repository's **Pull Requests** (or Merge Requests on GitLab) and **Issues** directly beside an active AI coding session.

### 1.1 v1 Goals
1. **Automatic repository detection**: Detect the Git repository and remote forge for the active session's workspace directory (`props.directory` → `ctx.location.directory`). On forks, respect `gh repo set-default` (defaulting to `upstream`), resolve the canonical repo once, and target that repo explicitly in every subsequent `gh` command (see §5.2) so every view stays consistent.
2. **Pull Requests (list & inspect)**:
   - List PRs via a single lightweight `gh api graphql` query with state filters (`open`, `closed`, `merged`, `all`) and search.
   - List rows show overall CI rollup state (`success` / `failure` / `pending` / `none`) and comment count without fetching full comment bodies or check arrays.
   - Inspect a PR's metadata (author, branches, draft/mergeable state, review decision, labels, detailed passed/failed/pending check counts), Markdown description, conversation comments & inline code review comments, changed files, and **native unified diff** (`Diff.FromPatch` → `ui.diffView`).
3. **Issues (list & inspect)**:
   - List Issues for the detected repository with state filters (`open`, `closed`, `all`) and search.
   - Gracefully show an empty state when a repository has Issues disabled.
   - Inspect an Issue's metadata (author, assignees, labels, state), Markdown description, and comments.
4. **"Send to OpenCode" workflow**:
   - Attach a PR or Issue (metadata, body, URL, changed file list, and recent comments) directly to the active OpenCode session's composer as a structured note card (`Composer.AttachNote`) marked clearly as **untrusted quoted external content**, and focus the composer without ever auto-sending.
   - Provide one button each: *Review in OpenCode* for PRs and *Investigate in OpenCode* for Issues. It attaches the note and, if the user hasn't typed anything, adds a one-line prompt they can edit before sending. Attaching several items adds one line for each.
5. **Forge-agnostic naming & clean boundary**:
   - Use neutral naming (`opencode-git-panel`, RPC ID `git-panel`) and keep the RPC contract forge-neutral so GitLab (`glab`) can be added later without renaming the plugin or rewriting the GUI.
6. **Zero-config authentication (v1)**:
   - Delegate authentication to the user's existing local `gh` CLI login (`gh auth login` / `gh auth switch`). Never store tokens.
7. **Comment**: Post a comment on a PR or an Issue at the end of its conversation (see §6.5).
8. **Merge**: Merge a PR with any method the repository allows, after a confirmation (see §6.6).

### 1.2 Non-Goals (Deferred to v2+)
- **Split diff mode**: v1 ships **unified diff only** (`ui.diffView({ diff, mode: "unified" })`), which fits comfortably in a 420pt side panel without requiring a separate file picker or widening the panel via `isWide`.
- Fork repo switcher (v1 defaults to `gh repo set-default` / `upstream`).
- Other write operations on GitHub: replying to a line of code, submitting reviews or approvals, editing or deleting review summaries and inline comments, closing or reopening, marking a PR as draft or ready for review, creating issues, and checking out branches.
- Merge extras: auto-merge, admin override, and editing the commit message.
- Commenting on diff lines and sending those comments to OpenCode. Desktop's `Comments.Add` can attach a line comment to the composer, but `ui.diffView` offers no way to pick a line in a diff made with `Diff.FromPatch`. Revisit when Desktop adds that, rather than building our own diff view.
- Cross-repository global inbox across unrelated projects.
- GitLab (`glab`) / Bitbucket / Azure DevOps implementations.
- TUI (`./tui`) surface.

---

## 2. High-Level Architecture

The plugin uses OpenCode V2's **Server + RPC + Desktop GUI** split. All CLI subprocess execution happens on the **Server** side; the **GUI** side panel is a thin, reactive presentation layer communicating exclusively over typed OpenCode RPC.

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ OpenCode Desktop (Window Half: gui/init.ts)                             │
│                                                                         │
│  ctx.AddPanel("main") ──► props.sessionId, props.directory              │
│  ctx.AddCommand("toggle")                                               │
│                                                                         │
│  UI Tree (@opencode/ui):                                                │
│   • Repo Header + Refresh + Search/Filter                               │
│   • Tabs: Pull Requests | Issues                                        │
│   • Master List (ui.virtualList) ─► Detail View:                        │
│       - Overview (ui.markdown with `source`)                            │
│       - Comments (ui.markdown with `source`)                            │
│       - Diff (Diff.FromPatch -> ui.diffView, unified)                   │
│   • Actions: "Send to OpenCode" (Composer.AttachNote, never auto-send), │
│              "Open in Browser" (System.OpenExternal, http/https only)   │
│                                                                         │
│  Capabilities required: ["server-rpc"]                                  │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ Server.RpcAsync("git-panel", method, input,
                                │                 { directory: props.directory, timeout })
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ OpenCode Server (src/index.ts + src/rpc.ts)                             │
│                                                                         │
│  Plugin.define({ id: "opencode-git-panel" })                            │
│  ctx.rpc.register(GitPanelRpc, handlers)                                │
│                                                                         │
│  Location-scoped per workspace: ctx.location.directory                  │
│   ├── Short-TTL in-memory cache (added in Slice 2)                      │
│   ├── Repo & Forge Resolver (src/providers/detect.ts)                   │
│   │     └─ resolves canonical host/owner/repo once (upstream/gh default)│
│   └── GitHub Module (src/providers/github.ts)                           │
│         └─ spawns `gh` with `-R` (pr/issue) or `--hostname` (api)       │
└─────────────────────────────────────────────────────────────────────────┘
```

### 2.1 Why Server + RPC instead of GUI-only `Process`?
1. **Least-privilege GUI**: The GUI only needs `capabilities = ["server-rpc"]` — it does not request `process`, `network`, `secrets`, or `workspace-write`.
2. **Remote server compatibility**: If OpenCode Desktop connects to a remote OpenCode server, `gh` runs on the server host where the Git repository lives.
3. **Reusable contract**: The `./rpc` export can later be consumed by a TUI part (`./tui`), external clients, or OpenCode agent tools without duplicating logic.
4. **Full Node/Bun runtime**: Server handlers can use standard `execFile`, timeouts, and caching cleanly.

---

## 3. Project Structure & Package Exports

```text
C:\shibin\projects\opencode-git-panel\
├── package.json                # "@opencode/plugin": "2.6.6" (pinned)
├── tsconfig.json
├── LICENSE                     # MIT
├── README.md
├── docs/
│   └── TDD.md
├── src/
│   ├── index.ts                # Server plugin entrypoint (Plugin.define + RPC registration)
│   ├── rpc.ts                  # Typed RPC contract (Rpc.define, id: "git-panel")
│   ├── types.ts                # Normalized domain models
│   ├── cache.ts                # Simple TTL cache map (added in Slice 2)
│   └── providers/
│       ├── exec.ts             # Safe child_process execFile wrapper (timeout + 20 MiB maxBuffer)
│       ├── detect.ts           # Git root + remote URL parsing & canonical repo resolution
│       └── github.ts           # Plain GitHub functions backed by `gh` CLI
├── gui/
│   ├── plugin.toml             # Desktop GUI manifest (id = "git-panel", contract = "1.22")
│   ├── tsconfig.json           # Extends "@opencode/plugin/gui-experimental/tsconfig.json"
│   ├── init.ts                 # Window half entry: panel, commands, state orchestration
│   ├── state.ts                # Per-directory state, attempt counters, hot-state helpers
│   ├── format.ts               # Relative timestamps, untrusted note builder, URL validator
│   └── views/
│       ├── header.ts           # Repo bar, search input, filter chips, refresh button
│       ├── list.ts             # PR & Issue list rows
│       ├── pr-detail.ts        # PR detail view (Overview, Comments, Unified Diff sub-tabs)
│       ├── issue-detail.ts     # Issue detail view (Overview, Comments)
│       └── states.ts           # Loading, empty, non-git, auth/switch, disabled, error states
└── test/
    ├── fixtures/               # Captured real `gh` stdout/stderr outputs
    ├── detect.test.ts          # Remote URL parsing & fork resolution unit tests
    ├── github-parse.test.ts    # GraphQL / JSON parsing, diff boundary truncation, error matching
    └── format.test.ts          # Untrusted composer note formatting & link validation tests
```

### 3.1 `package.json` Exports & Pinned Version
Pin `@opencode/plugin` to `2.6.6`, the newest version that ships contract `1.22` types (`2.6.7` ships `1.23`), instead of `"latest"` so contract `1.23`-only types do not silently creep in while targeting contract `1.22`:

```json
{
  "name": "opencode-git-panel",
  "version": "0.1.0",
  "type": "module",
  "exports": {
    ".": "./src/index.ts",
    "./rpc": "./src/rpc.ts",
    "./gui-experimental": "./gui/plugin.toml"
  },
  "files": ["src", "gui"],
  "dependencies": {
    "@opencode/plugin": "2.6.6"
  }
}
```

### 3.2 `gui/plugin.toml`
```toml
#:schema ../node_modules/@opencode/plugin/gui-experimental/plugin.schema.json
id = "git-panel"
name = "Git Panel"
version = "0.1.0"
contract = "1.22"
entry = "init.ts"
description = "GitHub PRs and Issues in a side panel."
capabilities = ["server-rpc"]

[[stores]]
name = "preferences"
```

---

## 4. Domain Model & RPC Contract

### 4.1 Forge-Neutral Domain Types (`src/types.ts`)

```ts
export type ForgeKind = "github" | "gitlab" | "unknown"

export interface RepoInfo {
  provider: ForgeKind
  host: string                  // e.g. "github.com" or GHE host
  nameWithOwner: string         // e.g. "owner/repo"
  repoFlag: string              // e.g. "github.com/owner/repo" passed to `gh -R`
  url: string                   // e.g. "https://github.com/owner/repo"
  defaultBranch: string         // e.g. "main"
  currentBranch?: string        // current local HEAD branch (best effort)
  isPrivate: boolean
  issuesEnabled: boolean
  /** Display terminology driven by provider ("PR" / "Pull Requests" vs "MR" / "Merge Requests") */
  labels: {
    changeRequestSingular: string // "PR" | "MR"
    changeRequestPlural: string   // "Pull Requests" | "Merge Requests"
  }
}

export interface LabelInfo {
  name: string
  color?: string                // 6-char hex without '#'
  description?: string
}

export interface UserRef {
  login: string
  name?: string
}

export type CheckRollupState = "success" | "failure" | "pending" | "none"

/** Detailed check counts are populated on PR detail only (list rows use `checkState`). */
export interface CheckSummary {
  total: number
  passed: number
  failed: number
  pending: number
  state: CheckRollupState
}

export interface PullRequestSummary {
  number: number
  title: string
  state: "OPEN" | "CLOSED" | "MERGED"
  isDraft: boolean
  url: string
  author: UserRef
  headRefName: string
  baseRefName: string
  labels: LabelInfo[]
  reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | ""
  checkState: CheckRollupState
  commentCount: number
  additions: number
  deletions: number
  changedFiles: number
  createdAt: string
  updatedAt: string
}

export interface CommentItem {
  id: string
  kind: "issue_comment" | "review" | "review_comment"
  author: UserRef
  body: string
  createdAt: string
  updatedAt?: string
  url?: string
  reviewState?: string          // e.g. "APPROVED", "CHANGES_REQUESTED", "COMMENTED"
  path?: string                 // e.g. "src/app.ts"
  line?: number
}

export interface ChangedFileItem {
  path: string
  additions: number
  deletions: number
  status?: string
}

export interface PullRequestDetail extends PullRequestSummary {
  body: string
  mergeable?: string
  assignees: UserRef[]
  reviewers: UserRef[]
  checks: CheckSummary
  files: ChangedFileItem[]
  comments: CommentItem[]
}

export interface IssueSummary {
  number: number
  title: string
  state: "OPEN" | "CLOSED"
  url: string
  author: UserRef
  labels: LabelInfo[]
  assignees: UserRef[]
  commentCount: number
  createdAt: string
  updatedAt: string
}

export interface IssueDetail extends IssueSummary {
  body: string
  comments: CommentItem[]
}

export interface PullRequestDiff {
  number: number
  patch: string                 // Unified diff patch string for Diff.FromPatch()
  truncated: boolean            // True if truncated cleanly at a file boundary
  omittedFiles: number          // Number of trailing files omitted when truncated
  byteLength: number
}
```

### 4.2 RPC Contract (`src/rpc.ts`)

RPC ID: **`"git-panel"`**

| Method | Input | Output | Notes |
| --- | --- | --- | --- |
| `getRepoInfo` | `{ force?: boolean }` | `{ repo: RepoInfo }` | Resolves canonical repo once (respecting `gh repo set-default` / `upstream` on forks). |
| `listPullRequests` | `{ state?: "open" \| "closed" \| "merged" \| "all", query?: string, limit?: number, force?: boolean }` | `{ items: PullRequestSummary[], repo: RepoInfo }` | Uses single GraphQL query (~30 KB for 50 PRs). Defaults: `state: "open"`. As built: returns the newest 20 plus `hasMore`, because load time grows with the number fetched (about 2-3s for 20 vs 3-5s for 50). |
| `getPullRequest` | `{ number: number, force?: boolean }` | `{ detail: PullRequestDetail }` | Full PR body, detailed check counts, changed files, conversation & inline review comments. |
| `getPullRequestDiff` | `{ number: number, force?: boolean }` | `{ diff: PullRequestDiff }` | Net unified diff (`gh pr diff <num>`, without `--patch`), without the files Desktop cannot show (see §7). |
| `listIssues` | `{ state?: "open" \| "closed" \| "all", query?: string, limit?: number, force?: boolean }` | `{ items: IssueSummary[], repo: RepoInfo, issuesDisabled: boolean }` | Defaults: `state: "open"`, `limit: 50`. As built: returns the newest 20 plus `hasMore`, like `listPullRequests`. When Issues are turned off, `items` is empty and the panel reads `repo.issuesEnabled`. |
| `getIssue` | `{ number: number, force?: boolean }` | `{ detail: IssueDetail }` | Full issue body and comments. |
| `addComment` *(Slice 5)* | `{ number: number, body: string }` | `{}` | Posts a comment. PRs and Issues share one numbering and one GitHub endpoint, so one method serves both. |
| `updateComment` *(Slice 5)* | `{ id: number, body: string }` | `{}` | Replaces the text of one of the user's conversation comments. |
| `deleteComment` *(Slice 5)* | `{ id: number }` | `{}` | Deletes one of the user's conversation comments. |
| `mergePullRequest` *(Slice 6)* | `{ number: number, method: "merge" \| "squash" \| "rebase", headSha: string }` | `{}` | Merges the PR only if its latest commit is still `headSha`. |

### 4.3 Declared Typed RPC Errors & GUI Transport Verification

Verified in Slice 1 against the live server and the Desktop source. `ServerResponse.json` is the raw HTTP body:
- **Success**: `res.json.output` holds the method's result (not `res.json` itself).
- **Declared error** (HTTP 400): `res.json` is `{ _tag: "RpcError", type, message, data }`. Use `type` to pick the screen and `message` for the text.
- **Plugin still loading**: the first call to a newly opened folder can fail with type `rpc.unavailable`, so the GUI retries for a few seconds.
- **Transport failure**: `status` is `0`, there is no `json`, and `res.error` holds the reason.

| Error Key | Meaning | GUI Handling |
| --- | --- | --- |
| `not_a_git_repo` | Workspace directory is not inside a Git working tree | Empty state: *"This folder is not a Git repository."* |
| `unsupported_forge` | Remote is missing or points to an unsupported forge (e.g. GitLab in v1) | Empty state showing detected host + note that GitHub is supported in v1 |
| `cli_not_found` | `gh` executable not found on `PATH` | Setup state with instructions to install GitHub CLI (`gh`) |
| `not_authenticated` | `gh` is installed but not logged in for the detected host | Setup state: *"Run `gh auth login` in your terminal, then click Refresh."* |
| `repo_inaccessible` | Private/unreachable repo for the active `gh` account (common when multiple accounts are logged in) | Actionable state: *"Repository not accessible with the active `gh` account. Try `gh auth switch` and click Refresh."* |
| `not_found` | PR or Issue number does not exist | Error banner with Back button |
| `command_failed` | Non-zero exit code, network failure, rate limit, or timeout | Error banner with concise stderr detail and Retry button |

---

## 5. GitHub (`gh`) Implementation

### 5.1 Plain Provider Module (`src/providers/github.ts`)
The forge-neutral RPC contract (`src/rpc.ts`) already decouples the GUI from GitHub. For v1, export plain functions directly from `src/providers/github.ts` (`detectRepo`, `listPullRequests`, `getPullRequest`, `getPullRequestDiff`, `listIssues`, `getIssue`) rather than introducing a `ForgeProvider` interface prematurely — extract a multi-provider interface when a second forge (`glab`) is implemented.

### 5.2 Repository & Fork Resolution (`src/providers/detect.ts`)
To prevent mismatches on forks where `origin` is the user's fork and `upstream` is the base repo:
1. `gh repo view` reports a folder outside any Git repo, which becomes `not_a_git_repo`. Read the current branch while a list loads, with `git branch --show-current` (best effort; also works before the first commit, and is empty on a detached HEAD).
2. Inspect local remotes (`git remote -v`) only to detect non-GitHub forges (e.g. `gitlab.com`) or missing remotes cleanly.
3. Let **`gh repo view --json nameWithOwner,url,defaultBranchRef,isPrivate,hasIssuesEnabled`** resolve the canonical repository in `cwd`:
   - `gh` natively honors `gh repo set-default` and defaults to `upstream` on forks.
   - Extract `host` from `url` and construct `repoFlag = "${host}/${nameWithOwner}"`.
4. **Target the resolved repo in every subsequent `gh` call**: pass `-R <repoFlag>` to `pr` and `issue` commands, and `--hostname <host>` plus the owner and name to `gh api` (which has no `-R` flag), so the header, PR list, issues, and diffs are guaranteed to refer to the exact same repository.

### 5.3 GitHub CLI (`gh`) Commands (`src/providers/github.ts`)

All commands are invoked via `execFile("gh", args, { cwd, timeout, maxBuffer: 20 * 1024 * 1024 })` — **never through a shell**. The default `maxBuffer` is 1 MiB, which would fail on large diffs before truncation runs.

For `gh api graphql`, pass strings (owner, name, search text) with `-f` and only numbers with `-F`, because `-F` converts values such as a repo named `123` to numbers. Name the search variable `searchQuery`, because `gh` reserves the `query` field for the GraphQL query itself.

| Operation | Exact `gh` Invocation | Notes |
| --- | --- | --- |
| Detect repo | `gh repo view --json nameWithOwner,url,defaultBranchRef,isPrivate,hasIssuesEnabled` | Respects `gh repo set-default` & fork `upstream`. |
| List PRs | `gh api graphql --hostname <host> -f owner=<owner> -f name=<name> -F limit=<limit> -f query=...` | Single GraphQL query returning PR metadata, `comments { totalCount }`, `reviews`, and `commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }` (~30 KB for 50 PRs vs ~381 KB with `gh pr list --json`). Search (`searchQuery` via GraphQL `search`) is added in Slice 7. |
| PR Detail | `gh pr view <num> -R <repoFlag> --json number,title,body,state,isDraft,mergeable,url,author,headRefName,baseRefName,labels,assignees,reviewRequests,reviewDecision,statusCheckRollup,files,comments,reviews,additions,deletions,changedFiles,createdAt,updatedAt` + `gh api --hostname <host> repos/<owner>/<repo>/pulls/<num>/comments --paginate` (best-effort for inline code review comments) | Computes detailed `checks: { total, passed, failed, pending, state }` and merges conversation comments, review summaries, and inline code comments chronologically. |
| PR Diff | `gh pr diff <num> -R <repoFlag>` | **No `--patch` flag** (`--patch` outputs per-commit patches instead of the net PR diff). Whole files are dropped to fit Desktop's limits (see §7), recorded in `omittedFiles`. |
| List Issues | `gh api graphql --hostname <host> -f owner=<owner> -f name=<name> -F limit=<limit> -f query=...` | Reuses the lightweight GraphQL approach from PRs (avoids downloading all issue comment bodies just for counts — ~245 KB / 7.9s with `gh issue list`). If `repo.issuesEnabled === false` or `gh` reports issues disabled, returns `{ items: [], issuesDisabled: true }` instead of failing. |
| Issue Detail | `gh issue view <num> -R <repoFlag> --json number,title,body,state,url,author,labels,assignees,comments,createdAt,updatedAt` | Normalized to `IssueDetail`. |

| Add Comment *(Slice 5)* | `gh api --method POST --hostname <host> repos/<owner>/<repo>/issues/<num>/comments -F body=@-` | The text goes through stdin, so its length and special characters are safe on Windows. |
| Edit or Delete Comment *(Slice 5)* | `gh api --method PATCH\|DELETE --hostname <host> repos/<owner>/<repo>/issues/comments/<id>` | Editing adds `-F body=@-`. The ID comes from the end of the comment's URL, and `viewerDidAuthor` tells whose it is. |
| Merge PR *(Slice 6)* | `gh pr merge <num> -R <repoFlag> --merge\|--squash\|--rebase --match-head-commit <headSha>` | Never passes `--admin`, `--auto` or `--delete-branch`. The repository's own setting decides whether the branch is deleted. |

For merging, `gh repo view` also reads `viewerPermission`, `viewerDefaultMergeMethod`, `mergeCommitAllowed`, `squashMergeAllowed` and `rebaseMergeAllowed`, and PR details also read `headRefOid` and `mergeStateStatus`.

### 5.4 Error Classification (Backed by Real `gh` Fixtures)
Match real captured `gh` stderr strings (saved under `test/fixtures/`):
- `ENOENT` from `execFile` → `cli_not_found`
- `not logged into any GitHub hosts` / `gh auth login` / `HTTP 401` → `not_authenticated`
- `not a git repository` → `not_a_git_repo`
- `none of the git remotes configured for this repository point to a known GitHub host` → `unsupported_forge`
- `Could not resolve to a Repository` / `HTTP 404` during `gh repo view` (when a valid GitHub remote exists locally) → `repo_inaccessible` (hint: `gh auth switch`)
- `Issues are disabled` / `has disabled issues` → handled gracefully as `issuesDisabled: true`
- `Could not resolve to a PullRequest` / `Could not resolve to an Issue` → `not_found`
- Anything else → `command_failed`

### 5.5 Caching & Timeouts

> **As built in Slice 2:** only the repo lookup is cached (5 minutes, in `src/providers/github.ts`), because every call needs it and it takes longer than loading a list. **Refresh** skips the cache. Coming back to a list older than 30 seconds, or after changing something on GitHub, reloads it while the old one stays on screen. A spinner replaces the **Refresh** icon while anything loads. The GUI keeps loaded lists in memory, so there is no `src/cache.ts`. Add the caching below only if it proves necessary.

- Omitted in Slice 1 (Spike). Added once PR listing is wired up as a simple in-memory TTL `Map` keyed by `(directory, method, paramsHash)`:
  - `getRepoInfo`: 60s TTL
  - `listPullRequests` / `listIssues`: 30s TTL
  - `getPullRequest` / `getIssue` / `getPullRequestDiff`: 20s TTL
  - Bypassed whenever `force: true` (Refresh button). Add in-flight deduplication only if duplicate concurrent calls show up in practice.
- **Timeouts & stale responses**:
  - `Server.RpcAsync` supports `timeout` (1–300s) but does **not** expose a client-side abort signal.
  - Subprocesses run with a server-side timeout (25s for lists/detail, 45s for diffs) and `maxBuffer: 20 * 1024 * 1024`.
  - On the GUI side, stale responses from earlier tabs/filters are discarded via per-view `attempt` counters.

---

## 6. Desktop GUI Side Panel Design (`gui/`)

### 6.1 Contributions (`gui/init.ts`)
1. **Side Panel (`ctx.AddPanel`)**:
   - `id: "main"`, `title: "Git"`, `icon: "branch"` *(verified host icon name; not `git-branch`)*, `width: 420`, `launcher: false`.
   - A `session.panel` menu item (`ctx.AddMenuItem`) opens it instead, with `description: "PRs and Issues"` and `keybind: "git-panel.toggle"`, because a panel's own launcher can't show a shortcut.
   - `tabTitle(sessionId)`: shows `"Git"` (or `"Git (N)"` when open PR count is cached for that session's directory).
   - `render(view, props)`: synchronous, wrapped in `view.Memo`, reading `props.directory`, `props.sessionId`, `props.active`, `props.width`, `props.height`.
2. **Commands (`ctx.AddCommand`)**:
   - `id: "toggle"`, `title: "Git Panel: Toggle panel"`, `bind: "mod+shift+h"` (Desktop already uses `mod+shift+g` and `mod+alt+g`), `editable: true`, `run: () => Layout.TogglePanel("main")`.
   - `id: "refresh"`, `title: "Git Panel: Refresh current repository"`, `run: () => refreshActiveDirectory()`.

### 6.2 State & Reactivity (`gui/state.ts`)
- State is partitioned per `directory` (`Map<string, DirectoryState>`) so switching session tabs preserves each repo's state.
- Incrementing `attempt` counters guard every async `Server.RpcAsync` call against stale/out-of-order responses.
- `changed = ctx.CreateSignal()`; every state update calls `changed.Fire()`, with `changed.Version()` included in `view.Memo` keys.
- `DiffDocument` handles created via `Diff.FromPatch(patch)` are cached by `(directory, prNumber, patchHash)` so `ui.diffView` doesn't re-parse on re-render.
- `ctx.BindHotState` preserves active tab, filter, and selected PR/issue across `--plugin-hot` reloads.

### 6.3 UI Views & User Flows

#### A. Header Bar
- Detected repo badge (`owner/repo`) + current local branch pill
- **Refresh** button (`force: true`)
- **Open Repo in Browser** button (`safeOpenExternal(repo.url)`)

#### B. List View (Master)
- Primary tabs (`ui.tabs`): **Pull Requests** | **Issues**
- State filter (`ui.segmented`):
  - PRs: `Open` | `Closed` | `Merged` | `All`
  - Issues: `Open` | `Closed` | `All`
- Search box (`ui.field` backed by `ctx.CreateEditor`). Enter searches GitHub within the selected filter, and emptying the box brings the list back.
- Virtualized list (`ui.virtualList`):
  - **PR Row**: `#123` + title, state/draft/review badges, overall CI rollup badge (`checkState`), `@author · head → base · +add/-del · commentCount · updated`, labels (up to 3 + `+N`).
  - **Issue Row**: `#45` + title, state badge, `@author · commentCount · updated`, labels (up to 3 + `+N`).

#### C. PR Detail View
- **Top Action Bar**: `← Back`, **Review in OpenCode**, **Open in Browser**
- **Metadata Header**: `#123 Title`, state/draft/review badges, detailed CI checks summary (`passed/failed/pending`), `head → base`, author, `+add/-del` across `N files`, labels.
- **Detail Sub-tabs (`ui.tabs`)**:
  1. **Conversation**: check counts and changed-file totals, a comment count that scrolls to the comment box, the description, all comments and the comment box, on one page as on GitHub. Chronological conversation comments, review summaries, and inline code comments (with `path:line` badge), each rendered via `ui.markdown({ source: comment.body, selectable: true, onLink: handleLink })`.
  2. **Diff (`N files`)**:
     - Lazy-loaded on first visit (`getPullRequestDiff`).
     - Truncation banner if `diff.truncated` (showing omitted file count + *Open diff on GitHub* link).
     - Rendered using OpenCode Desktop's native **`ui.diffView({ diff, mode: "unified" })`** (unified diff with native syntax highlighting and intraline diffing). Clicking a file's header collapses it, which a line above the diff explains. Desktop ignores `list: true` for `Diff.FromPatch` diffs, so there is no collapsible file list.

#### D. Issue Detail View
- **Top Action Bar**: `← Back`, **Investigate in OpenCode**, **Open in Browser**
- **Metadata Header**: `#45 Title`, state badge, author, assignees, labels, timestamps.
- **No tabs**: the same conversation page as PRs, without the check counts and file totals.

### 6.4 "Send to OpenCode" & Security Handling (`gui/format.ts`)
- **Untrusted external content**: PR and issue titles, bodies, and comments come from external authors and may contain prompt-injection text.
  - Wrap the attached note in explicit untrusted-data framing (e.g. header note stating it is external untrusted GitHub data for reference only, with quoted/fenced body & comments).
  - **Never auto-send** (`Composer.SendAttachment` is intentionally unused and `server-write` is not requested). The plugin only calls `Composer.AttachNote`, `Composer.SetText` (only when the composer is empty or holds just the panel's own prompts) and `Composer.Focus()`, leaving submission strictly in the user's hands.
- **Link sanitization**: `onLink` handlers and browser buttons validate URLs through `safeOpenExternal(url)` which allows **only `http:` and `https:`** protocols before calling `System.OpenExternal(url)` (blocking `file:`, `javascript:`, custom OS URI schemes, etc.).

### 6.5 Adding Comments (Slice 5)
- A multiline text box and a **Comment** button come after the last comment, for PRs and Issues.
- The page is one `ui.virtualList` (description, comments, box), so long threads only draw the rows in view.
- The button is disabled while the text is empty or a comment is being posted.
- After posting, the box is cleared and the item reloads in place. On failure, the text stays and the error is shown.
- Drafts are kept per item while the panel is open, so switching items doesn't lose or misplace them.
- The user's own conversation comments have **Edit** and **Delete** icons. Edit opens the text in the same box with **Save** and **Cancel**, and the draft of a new comment comes back afterwards. Delete asks first, showing the start of the comment.

### 6.6 Merging (Slice 6)
- **Placement**: between **Review in OpenCode** and **Open in Browser**, shown only for open PRs when the user has write access (`WRITE`, `MAINTAIN` or `ADMIN`).
- **Look**: a soft green tint from the theme (`status-success-bg` fill with `status-success` text), the size of the buttons beside it, so it is noticeable but calm in light and dark themes. Never a hard-coded colour.
- **Method**: the button shows the method, and a small arrow opens a menu with the allowed ones: **Merge PR** (a merge commit), **Squash & Merge**, **Rebase & Merge**. The user's GitHub default for the repository is preselected.
- **Confirmation**: every merge asks first, showing the PR, the method and the target branch.
- **When it can't merge**: the button is disabled, and a line below the buttons says why.

  | PR state | Shown as |
  | --- | --- |
  | Draft | "This is a draft" |
  | `CONFLICTING` | "Has conflicts" |
  | `BEHIND` | "Branch is out of date" |
  | `BLOCKED` | "Blocked by required reviews or checks" |
  | `UNKNOWN` | "GitHub is still checking. Refresh in a moment." |

- `UNSTABLE` (optional checks failed or still running) can still merge, but the confirmation says so.
- **New commits**: if the branch changed since the PR was opened in the panel, GitHub refuses the merge and the panel asks the user to refresh.
- **Afterwards**: the PR reloads, and the panel reports it as merged only when GitHub does. In a repository with a merge queue, the PR may stay open for a while.

---

## 7. Security, Performance & Edge Cases

- **Writes are always deliberate**: comments and merges only follow a click by the user, and merges and deletions also need a confirmation. A write that fails or times out is never retried automatically, because it may have reached GitHub.
- **No shell injection**: Always call `execFile("gh", [...])` and `execFile("git", [...])` with argument arrays.
- **Diff limits**: Desktop's `Diff.FromPatch()` throws above 64 files, 10,000 lines in one file, or 2 MiB. The server drops whole files that would exceed these limits (with a 1.5 MB total) and returns `omittedFiles`, so the patch always stays valid. GitHub itself refuses diffs above 300 files, which the panel shows as an error.
- **Bounded composer notes**: Cap attached note payloads at ~12 KiB (body + up to 10 recent comments + changed file list).
- **Subfolders & worktrees**: `gh repo view` and `git rev-parse --show-toplevel` work seamlessly in nested directories and Git worktrees.
- **Offline server**: Checks `Server.IsLive()` before calling `Server.RpcAsync`.

---

## 8. Thin-Slice Implementation Plan

Build vertically in thin, verifiable end-to-end slices so the experimental GUI runtime and RPC error transport are proven immediately:

1. **Slice 1 — Vertical Spike (Desktop GUI ↔ Server RPC)**
   - Skip cache, deduplication, and `BindHotState` — keep the spike minimal.
   - Scaffold `package.json` (`"@opencode/plugin": "2.6.6"`), `tsconfig.json`, `gui/plugin.toml`, `gui/tsconfig.json`.
   - Implement `getRepoInfo` + one declared typed error (`not_a_git_repo` / `not_authenticated`), plus unit tests for repo/error parsing.
   - Build minimal side panel calling `Server.RpcAsync("git-panel", "getRepoInfo", {}, { directory: props.directory })`.
   - Verify end-to-end in OpenCode Desktop:
     1. Exact `ServerResponse` payload shape for `context.error(...)`.
     2. Hardcoded `Diff.FromPatch(...)` + `ui.diffView` rendering.
     3. `Composer.AttachNote(...)` card attachment.
2. **Slice 2 — Pull Request Path (List → Overview → Send to OpenCode)**
   - Implement GraphQL `listPullRequests` (no search branch yet) and `getPullRequest` (overview + files + check summary), plus a simple TTL cache map and parsing tests.
   - Build PR list view (state filters, badges, virtual list), PR Overview tab (`ui.markdown` with `source`), and *Send to OpenCode* with untrusted framing and `http(s)` link guard.
3. **Slice 3 — PR Diff & Comments**
   - Implement `getPullRequestDiff` (net `gh pr diff` without `--patch`, file-boundary truncation) and cached `Diff.FromPatch` rendering in the Diff tab, plus truncation unit tests.
   - Fetch and merge conversation comments, review summaries, and inline code review comments in the Comments tab, with parsing tests.
4. **Slice 4 — Issues Path**
   - Implement GraphQL `listIssues` (including `issuesDisabled` empty state) and `getIssue`, with parsing tests.
   - Build Issues list, detail Overview & Comments tabs, and the *Send to OpenCode* action.
5. **Slice 5 — Add Comments**
   - Implement `addComment`, `updateComment`, `deleteComment` and the comment box (§6.5) for PRs and Issues.
6. **Slice 6 — Merge**
   - Implement `mergePullRequest`, the merge button, method menu and confirmation (§6.6), with tests for when merging is allowed.
7. **Slice 7 — Search & Account Help**
   - Add search for PRs and Issues (GraphQL `search` with `-f searchQuery=...`), which also reaches items older than the newest 20.
   - Add `repo_inaccessible` handling that suggests `gh auth switch`, using real `gh` fixtures.
   - Not built, only if wanted: remember the last tab and filter (`Store.Value("preferences")`), and show the open PR count in `tabTitle`.

---

## 9. Local Testing & Verification

1. Wire into your existing global OpenCode config (`~/.config/opencode/opencode.json`):
   ```json
   {
     "plugins": [
       "C:/shibin/projects/opencode-git-panel"
     ]
   }
   ```
2. Launch OpenCode Desktop on Windows with hot reload:
   ```powershell
   & "$env:LOCALAPPDATA\Programs\ai.opencode.desktop\opencode-desktop.exe" --plugin-hot
   ```
3. Inspect loaded plugins & contributions:
   ```powershell
   & "$env:LOCALAPPDATA\Programs\ai.opencode.desktop\opencode-desktop.exe" --plugin-index
   ```
4. Automated checks:
   ```sh
   bun run typecheck   # root tsc --noEmit + gui/tsconfig.json --noEmit
   bun test            # unit tests with real `gh` fixtures
   ```
