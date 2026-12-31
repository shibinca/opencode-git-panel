# Technical Design Document: `opencode-git-panel`

- **Target Platform**: OpenCode V2 (`@opencode/plugin` pinned to `2.6.6`, OpenCode Desktop GUI Contract `1.22`)
- **Provider**: GitHub via local `gh` CLI (`2.87+`)
- **Possible later providers**: such as GitLab (`glab`), behind the same forge-neutral RPC contract

---

## 1. Overview & Goals

`opencode-git-panel` is an OpenCode V2 plugin providing a native **OpenCode Desktop side panel** to browse, inspect, and pull context from a repository's **Pull Requests** (or Merge Requests on GitLab) and **Issues** directly beside an active AI coding session.

### 1.1 Goals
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
   - Attach a PR or Issue (metadata, body, URL, failed checks, changed file list, and recent comments) directly to the active OpenCode session's composer as a structured note card (`Composer.AttachNote`) marked clearly as **untrusted quoted external content**, and focus the composer without ever auto-sending.
   - Provide one button each: *Review in OpenCode* for PRs and *Investigate in OpenCode* for Issues. It attaches the note and, if the user hasn't typed anything, adds a one-line prompt they can edit before sending. Attaching several items adds one line for each.
   - *Resolve with OpenCode* suggests a prompt to resolve a PR's conflicts (see §6.6).
5. **Forge-agnostic naming & clean boundary**:
   - Use neutral naming (`opencode-git-panel`, RPC ID `git-panel`) and keep the RPC contract forge-neutral so GitLab (`glab`) can be added later without renaming the plugin or rewriting the GUI.
6. **Zero-config authentication**:
   - Delegate authentication to the user's existing local `gh` CLI login (`gh auth login` / `gh auth switch`). Never store tokens.
7. **Comment**: Post a comment on a PR or an Issue at the end of its conversation (see §6.5).
8. **Merge**: Merge a PR with any method the repository allows, after a confirmation (see §6.6).
9. **Links from the chat**: Open PR and Issue links of the session's repository in the panel instead of the browser (see §6.7).
10. **PR status**: Mark a draft as ready for review, convert a PR to a draft, close it or reopen it (see §6.6).
11. **Switch branches**: Switch the session's folder to another local or remote branch, or a new one, without ever discarding changes, and pull its new commits (see §6.8).
12. **Start a PR**: Create the current branch's PR with OpenCode, or push the branch and open GitHub's page for it (see §6.9).
13. **Delete branches**: Delete local branches that are merged or have no commits of their own, without ever losing commits (see §6.10).
14. **Issue status**: Close an Issue, as completed or as not planned, or reopen it (see §6.3 D).

### 1.2 Non-Goals
Don't add these without an agreed issue.
- **Split diff mode**: the panel shows a **unified diff only** (`ui.diffView({ diff, mode: "unified" })`), which fits comfortably in a 420pt side panel without requiring a separate file picker or widening the panel via `isWide`.
- Fork repo switcher (the panel uses `gh repo set-default` / `upstream`).
- Other write operations on GitHub: replying to a line of code, submitting reviews or approvals, editing or deleting review summaries and inline comments, editing titles or descriptions, closing an issue as a duplicate or with a comment, and creating issues.
- Other Git operations: renaming or merging branches, deleting the current branch, branches with unmerged work or branches on GitHub, checking out a PR, a UI for stashing, and a commit graph.
- A form to write a PR in the panel. OpenCode and GitHub's own page do that better.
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
│  ctx.AddCommand("toggle"), ctx.AddLinkHandler("item")                   │
│                                                                         │
│  UI Tree (@opencode/ui):                                                │
│   • Repo Header + Refresh + Search/Filter                               │
│   • Sections: Pull Requests | Issues                                    │
│   • Master List (ui.virtualList) ─► Detail View:                        │
│       - Conversation (description, comments, comment box)               │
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
│   ├── GitHub Module (src/providers/github.ts)                           │
│   │     ├─ resolves and caches the repo (upstream / gh default)         │
│   │     └─ spawns `gh` with `-R` (pr/issue) or `--hostname` (api)       │
│   └── Command Runner (src/providers/exec.ts)                            │
│         └─ runs `gh` and `git` without a shell, classifies errors       │
└─────────────────────────────────────────────────────────────────────────┘
```

### 2.1 Why Server + RPC instead of GUI-only `Process`?
1. **Least-privilege GUI**: The GUI only needs `capabilities = ["server-rpc"]` — it does not request `process`, `network`, `secrets`, or `workspace-write`.
2. **Remote server compatibility**: If OpenCode Desktop connects to a remote OpenCode server, `gh` runs on the server host where the Git repository lives.
3. **Reusable contract**: The `./rpc` export can later be consumed by a TUI part (`./tui`), external clients, or OpenCode agent tools without duplicating logic.
4. **Full Node/Bun runtime**: Server handlers can use standard `execFile` and timeouts.

---

## 3. Project Structure & Package Exports

```text
opencode-git-panel/
├── package.json            # Exports and pinned "@opencode/plugin"
├── tsconfig.json
├── docs/
│   └── TDD.md
├── src/
│   ├── index.ts            # Server plugin (Plugin.define + RPC registration)
│   ├── rpc.ts              # Typed RPC contract (Rpc.define, id: "git-panel")
│   ├── types.ts            # Forge-neutral domain types
│   └── providers/
│       ├── delete-branch.ts # Finding and deleting branches that are no longer needed
│       ├── exec.ts         # Runs `gh` and `git`, and classifies their errors
│       ├── git.ts          # Listing, switching, fetching and pulling branches
│       ├── github.ts       # GitHub functions backed by `gh`
│       └── pull-request.ts # The current branch's PR, and pushing for a new one
├── gui/
│   ├── plugin.toml         # Desktop GUI manifest (id = "git-panel", contract = "1.22")
│   ├── tsconfig.json       # Extends "@opencode/plugin/gui-experimental/tsconfig.json"
│   ├── init.ts             # Panel, command, state and server calls
│   ├── views.ts            # UI for the header, lists, detail pages and diff
│   └── format.ts           # Relative times, composer notes, link and merge checks, PR actions
└── test/
    ├── delete-branch.test.ts # In temporary repositories
    ├── format.test.ts
    ├── git.test.ts         # Also in temporary repositories
    └── github.test.ts      # Parsing, diff limits, search and error classification
```

### 3.1 Pinned Version
`@opencode/plugin` is pinned to `2.6.6`, the newest version that ships contract `1.22` types (`2.6.7` ships `1.23`), instead of `"latest"`, so newer types don't creep in while targeting `1.22`.

---

## 4. Domain Model & RPC Contract

### 4.1 Forge-Neutral Domain Types (`src/types.ts`)

The types in `src/types.ts` are the source of truth. They are kept small: authors and labels are plain strings, and each type holds only what the panel shows or needs for an action.

### 4.2 RPC Contract (`src/rpc.ts`)

RPC ID: **`"git-panel"`**

| Method | Input | Output | Notes |
| --- | --- | --- | --- |
| `getRemotes` | `{}` | `{ names }` | The lower-case `owner/name` of each Git remote, read without a network call. Only used for links (see §6.7). |
| `listPullRequests` | `{ state, search?, force? }` | `PullRequestList` (`repo`, `items`, `hasMore`) | `state` is `open`, `closed`, `merged` or `all`. Returns up to 20, newest first, because load time grows with the number fetched. `force` looks the repository up again. |
| `listBranches` | `{}` | `BranchList` (`root`, `branches`, `current?`, `hasMore`, `remoteBranches`, `hasMoreRemote`) | Up to 20 local branches: the current one, then those with the newest commits. Also up to 20 remote ones (`remote`, `branch`) that have no local branch. `root` is the top folder of the working tree. |
| `switchBranch` | `{ branch, remote? }` | `{ blockedBy }` | With `remote`, creates the local branch from that remote's one. `blockedBy` holds the files whose changes Git would have to overwrite. When there are any, nothing was changed. |
| `fetchBranch` | `{}` | `BranchStatus` (`root`, `branch?`, `ahead`, `behind`) | Fetches the current branch, then compares it with its remote branch. If the fetch fails, it compares with the last one. |
| `createBranch` | `{ name, start }` | `{ blockedBy }` | Creates a branch and switches to it. `start` is a `BranchStart`: the current commit, or a branch as it is on GitHub now. `blockedBy` is as in `switchBranch`. |
| `fetchRemoteBranches` | `{}` | `{}` | Fetches the branches of every remote, and asks which still exist. |
| `pullBranch` | `{ branch }` | `{ blockedBy }` | Fast-forwards to the commits fetched last, if `branch` is still checked out. `blockedBy` is as in `switchBranch`. |
| `getBranchPullRequest` | `{}` | `{ pullRequest?, createFrom? }` | The current branch's open pull request (`branch`, `number`, `title`, `url`). Without one, `createFrom` is the branch if it has commits for one. Empty on a detached HEAD. |
| `pushBranch` | `{ branch, skipUncommitted? }` | `{ url?, uncommittedFiles }` | Pushes `branch`, if it is still checked out, and returns the web page to create its pull request on. With uncommitted files it pushes nothing and leaves out `url`, unless `skipUncommitted` is set. |
| `listDeletableBranches` | `{}` | `DeletableBranches` (`branches`, `hasMore`) | Up to 20 local branches that can be deleted without losing commits (`branch`, `commit`, `pullRequest?`), the merged ones first. Asks GitHub, so it takes a second or more. |
| `deleteBranches` | `{ branches }` | `DeleteResult` (`deleted`, `kept`) | Deletes the given branches (`branch`, `commit`) after checking each again. `kept` has the reason for each one that wasn't deleted. |
| `getPullRequest` | `{ number }` | `{ detail: PullRequestDetail }` | Description, check counts, failed checks, changed files and all comments. |
| `getPullRequestDiff` | `{ number }` | `{ patch, omittedFiles }` | Net unified diff, without the files Desktop can't show (see §7). |
| `listIssues` | `{ state, search?, force? }` | `IssueList` (`repo`, `items`, `hasMore`) | `state` is `open`, `closed` or `all`. When Issues are turned off, `items` is empty and `repo.issuesEnabled` is false. |
| `getIssue` | `{ number }` | `{ detail: IssueDetail }` | Description and comments. |
| `addComment` | `{ number, body }` | `{}` | Posts a comment. PRs and Issues share one numbering and one GitHub endpoint, so one method serves both. |
| `updateComment` | `{ id, body }` | `{}` | Replaces the text of one of the user's conversation comments. |
| `deleteComment` | `{ id }` | `{}` | Deletes one of the user's conversation comments. |
| `changePullRequestStatus` | `{ number, action }` | `{}` | `action` is `ready`, `draft`, `close` or `reopen`. The ones the user can use now are in `PullRequestDetail.statusActions`. |
| `changeIssueStatus` | `{ number, action }` | `{}` | `action` is `close` (as completed), `close-not-planned` or `reopen`. The ones the user can use now are in `IssueDetail.statusActions`. |
| `mergePullRequest` | `{ number, method, headSha }` | `{}` | `method` is `merge`, `squash` or `rebase`. Merges only if the latest commit is still `headSha`. |

### 4.3 Declared Typed RPC Errors & GUI Transport Verification

Verified against the live server and the Desktop source. `ServerResponse.json` is the raw HTTP body:
- **Success**: `res.json.output` holds the method's result (not `res.json` itself).
- **Declared error** (HTTP 400): `res.json` is `{ _tag: "RpcError", type, message, data }`. Use `type` to pick the screen and `message` for the text.
- **Plugin still loading**: the first call to a newly opened folder can fail with type `rpc.unavailable`, so the GUI retries for a few seconds.
- **Transport failure**: `status` is `0`, there is no `json`, and `res.error` holds the reason.

| Error Key | Meaning | Message shown |
| --- | --- | --- |
| `not_a_git_repo` | The folder is not inside a Git working tree | *"This folder is not a Git repository."* |
| `cli_not_found` | `gh` or `git` could not be run | Asks to check that it is installed and on `PATH` |
| `not_authenticated` | `gh` is not logged in | Asks to run `gh auth login`, then click Refresh |
| `repo_inaccessible` | The active `gh` account can't access the repository | Asks to run `gh auth switch`, then click Refresh |
| `not_found` | The PR or Issue does not exist | *"This pull request or issue does not exist."* |
| `command_failed` | Anything else, such as no GitHub remote, a network failure or a timeout | A short reason, or the start of the command's error output |

The GUI shows the message where the list or page would be, or in a toast when a change fails.

---

## 5. GitHub (`gh`) Implementation

### 5.1 Plain Provider Module (`src/providers/github.ts`)
The forge-neutral RPC contract (`src/rpc.ts`) already decouples the GUI from GitHub. Export plain functions directly from `src/providers/github.ts` (`getRepoInfo`, `listPullRequests`, `getPullRequest`, `getPullRequestDiff`, `listIssues`, `getIssue`) rather than introducing a `ForgeProvider` interface prematurely — extract a multi-provider interface when a second forge (`glab`) is implemented.

### 5.2 Repository & Fork Resolution (`getRepoInfo`)
To prevent mismatches on forks where `origin` is the user's fork and `upstream` is the base repo:
1. `gh repo view` resolves the repository for the folder. It honors `gh repo set-default` and prefers `upstream` on forks.
2. The host comes from the returned `url`.
3. **Every later `gh` call targets that repository**, except the lookup of the current branch's PR, whose result the GUI compares with it: `-R <host>/<owner>/<repo>` for `pr` and `issue` commands, and `--hostname <host>` plus the owner and name for `gh api` (which has no `-R` flag). So the header, lists, details and diffs always refer to the same repository.
4. The current branch is read while a list loads, with `git branch --show-current`. It is empty on a detached HEAD.

### 5.3 GitHub CLI (`gh`) Commands (`src/providers/github.ts`)

All commands run through `execFile` with argument arrays, **never through a shell**. `maxBuffer` is 20 MiB, because the default 1 MiB would fail on large diffs before they are cut down.

For `gh api graphql`, pass strings (owner, name, search text) with `-f`, because `-F` converts values such as a repo named `123` to numbers. Name the search variable `searchQuery`, because `gh` reserves the `query` field for the GraphQL query itself.

| Operation | `gh` invocation | Notes |
| --- | --- | --- |
| Look up repo | `gh repo view --json ...` | Also reads the user's permission and the allowed merge methods. |
| List PRs or Issues | `gh api graphql --hostname <host> -f owner=<owner> -f name=<name> -f states[]=<STATE> -f query=...` | One GraphQL query with comment counts and, for PRs, the check rollup. Much smaller and faster than `gh pr list --json` or `gh issue list`. |
| Search | `gh api graphql --hostname <host> -f searchQuery=... -f query=...` | Keeps only results of this repository and type, as the user can type any qualifier. |
| Current branch's PR | `gh pr view --json number,title,url,state,headRefOid` | Runs in the folder, without `-R` or a number, so `gh` matches the branch and its owner. Closed and merged ones are dropped. A local branch with another name than the PR's can be missed. |
| Merged PRs of branches | `gh api graphql --hostname <host> -f owner=<owner> -f name=<name> -f b0=<branch> ... -f query=...` | One query for up to 50 branches, each with its last 10 merged PRs and their latest commits. |
| PR detail | `gh pr view <num> -R <repo> --json ...` and `gh api --hostname <host> repos/<owner>/<repo>/pulls/<num>/comments --paginate` | The second call gets inline code comments. All comments are merged, oldest first. |
| PR checks | `gh pr checks <num> -R <repo> --json bucket,name,workflow,link` | Runs alongside PR detail. Unlike `gh pr view`, it leaves out older runs of a check that ran again. It fails when there are no checks, which counts as none. |
| PR permissions | `gh api graphql --hostname <host> -f owner=<owner> -f name=<name> -F number=<num> -f query=...` | Runs alongside PR detail, as `gh pr view` can't return `viewerCanUpdate`, `viewerCanClose` and `viewerCanReopen`. |
| PR diff | `gh pr diff <num> -R <repo> --color never` | **No `--patch`**, which outputs per-commit patches instead of the net diff. |
| Issue detail | `gh issue view <num> -R <repo> --json ...` | |
| Issue permissions | `gh api graphql --hostname <host> -f owner=<owner> -f name=<name> -F number=<num> -f query=...` | Runs alongside Issue detail, for `viewerCanClose` and `viewerCanReopen`. Uses `issueOrPullRequest`, as an issue link can have a PR's number and `issue` would fail then. |
| Add comment | `gh api --method POST --hostname <host> repos/<owner>/<repo>/issues/<num>/comments -F body=@-` | The text goes through stdin, so its length and special characters are safe on Windows. |
| Edit or delete comment | `gh api --method PATCH\|DELETE --hostname <host> repos/<owner>/<repo>/issues/comments/<id>` | Editing adds `-F body=@-`. The ID comes from the end of the comment's URL, and `viewerDidAuthor` tells whose it is. |
| Change PR status | `gh pr ready <num> -R <repo>` (with `--undo` for a draft), `gh pr close <num> -R <repo>` or `gh pr reopen <num> -R <repo>` | Never passes `--delete-branch`. |
| Change Issue status | `gh issue close <num> -R <repo> --reason completed\|"not planned"` or `gh issue reopen <num> -R <repo>` | |
| Merge PR | `gh pr merge <num> -R <repo> --merge\|--squash\|--rebase --match-head-commit <headSha>` | Never passes `--admin`, `--auto` or `--delete-branch`. The repository's own setting decides whether the branch is deleted. |

Also:
- Lists and searches return up to 20 items, as load time grows with the number.
- "Closed" pull requests in a search include merged ones, so the search leaves those out.
- With Issues turned off, don't list them. GitHub still keeps the old ones.

### 5.4 Error Classification
`classifyError` in `src/providers/exec.ts` matches the command's error output to the codes in §4.3. A missing command (`ENOENT`) is `cli_not_found`. Commands run with `LC_ALL=C`, so messages stay in English.

### 5.5 Caching & Timeouts
- Only the repo lookup is cached (5 minutes), because every call needs it and it takes longer than loading a list. **Refresh** skips the cache.
- The GUI keeps loaded lists in memory. Coming back to a list older than 30 seconds, also by switching sessions, or after changing something on GitHub, reloads it while the old one stays on screen.
- Fetching all remote branches has 80 seconds, as nobody waits for it. Which of them still exist is kept in memory for each folder.
- Pushing has 5 minutes, and its RPC call 6, as the user's own hooks can run tests first.
- Each other command has a 25-second timeout, and each RPC call 90 seconds, as one call can run several commands in a row. Switching and pulling are never stopped, as that would leave files of both versions. After 90 seconds the panel reports an error, but Git still finishes.
- A response that arrives after a newer request, or after the user moved on, is dropped.

---

## 6. Desktop GUI Side Panel Design (`gui/`)

### 6.1 Contributions (`gui/init.ts`)
1. **Side Panel (`ctx.AddPanel`)**: `id: "main"`, `title: "Git"`, `icon: "branch"` (the host has no `git-branch` icon), `width: 420`, `launcher: false`.
2. **Menu item (`ctx.AddMenuItem`)**: a `session.panel` item opens the panel, with `description: "PRs and Issues"` and `keybind: "git-panel.toggle"`, because a panel's own launcher can't show a shortcut.
3. **Command (`ctx.AddCommand`)**: `id: "toggle"`, bound to `mod+shift+h` (Desktop already uses `mod+shift+g` and `mod+alt+g`), with `editable: true` so it also works while typing.
4. **Link handler (`ctx.AddLinkHandler`)**: `id: "item"`, opens PR and Issue links in the panel (see §6.7).
5. **Dialog (`ctx.AddDialog`)**: `id: "delete-branches"`, for choosing the branches to delete (see §6.10).

### 6.2 State & Reactivity (`gui/init.ts`)
- State is kept per `directory` (`Map<string, DirectoryState>`), so switching session tabs preserves each repo's view.
- `changed = ctx.CreateSignal()`: every state update calls `changed.Fire()`, and `changed.Version()` is part of the `view.Memo` key. The Diff tab is drawn without `view.Memo`, because Desktop crashes when a memo keeps a diff after a file is collapsed ([anomalyco/opencode#76242](https://github.com/anomalyco/opencode/issues/76242)).
- The diff is loaded when its tab is first opened, and its `DiffDocument` is closed when the user leaves the pull request.
- State is not kept across plugin reloads.

### 6.3 UI Views & User Flows

#### A. Header Bar
- Repository name, and the current branch as a button that opens the list of branches (§6.8)
- **Pull** button, only when the branch is behind (§6.8)
- **Refresh** button, which becomes a spinner while anything loads
- **Open repository in browser** button

#### B. List View (Master)
- Primary tabs (`ui.tabs`): **Pull Requests** | **Issues**
- State filter (`ui.segmented`):
  - PRs: `Open` | `Closed` | `Merged` | `All`
  - Issues: `Open` | `Closed` | `All`
- Search box (`ui.field` backed by `ctx.CreateEditor`). Enter searches GitHub within the selected filter, and emptying the box brings the list back.
- **Shortcut to the current branch's PR**, above the PR list: "This branch: #18 Title". It loads beside the list, because it takes longer, and is left out when there is no open PR or the lookup fails. When the branch has commits but no open PR, **Create PR from branch** takes its place (§6.9).
- Virtualized list (`ui.virtualList`):
  - **PR Row**: `#123` + title, state/draft/review badges, overall CI rollup badge (`checkState`), `@author · head → base · +add/-del · commentCount · updated`, labels (up to 3 + `+N`).
  - **Issue Row**: `#45` + title, state badge, `@author · commentCount · updated`, labels (up to 3 + `+N`).

#### C. PR Detail View
- **Back** button.
- **Header**: `#123 Title`, state, review and conflict badges, labels, author, `head → base` and last update.
- **Actions**: **Review in OpenCode**, the action button (§6.6) and **Open in Browser**.
- **Tabs (`ui.tabs`)**:
  1. **Conversation**: check counts, up to 10 failed checks by name (clicking one opens its page in the browser), changed-file totals, a comment count that scrolls to the comment box, the description, all comments and the comment box, on one page as on GitHub. Inline code comments show their `path:line`.
  2. **Diff**, with the number of changed files:
     - Desktop's **`ui.diffView({ diff, mode: "unified" })`**. Clicking a file's header collapses it, which a line above the diff explains. Desktop ignores `list: true` for `Diff.FromPatch` diffs, so there is no collapsible file list.
     - When files are left out, a line says how many and suggests opening the pull request in the browser.

#### D. Issue Detail View
- **Back** button.
- **Header**: `#45 Title`, state badge, labels, author, assignees and last update.
- **Actions**: **Investigate in OpenCode**, the status button and **Open in Browser**.
- **Status button**: **Close issue** (as completed) with **Close as not planned** in its menu, or **Reopen issue** without a menu. It looks and works like the PR status button (see §6.6): only actions GitHub allows are shown, both ways of closing ask first, and the Issue and the list reload afterwards. Picking the menu item runs it.
- **No tabs**: the same conversation page as PRs, without the check counts and file totals.

### 6.4 "Send to OpenCode" & Security Handling (`gui/format.ts`)
- **Untrusted external content**: PR and issue titles, bodies, and comments come from external authors and may contain prompt-injection text.
  - Wrap the attached note in explicit untrusted-data framing (e.g. header note stating it is external untrusted GitHub data for reference only, with quoted/fenced body & comments).
  - **Never auto-send** (`Composer.SendAttachment` is intentionally unused and `server-write` is not requested). The plugin only calls `Composer.AttachNote`, `Composer.SetText` (only when the composer is empty or holds just the panel's own prompts) and `Composer.Focus()`, leaving submission strictly in the user's hands.
- **Link sanitization**: `onLink` handlers and browser buttons check URLs with `isWebUrl(url)`, which allows **only `http:` and `https:`**, before calling `System.OpenExternal(url)` (blocking `file:`, `javascript:`, custom OS URI schemes, etc.).

### 6.5 Adding Comments
- A multiline text box and a **Comment** button come after the last comment, for PRs and Issues.
- The page is one `ui.virtualList` (description, comments, box), so long threads only draw the rows in view.
- The button is disabled while the text is empty or a comment is being posted.
- After posting, the box is cleared and the item reloads in place. On failure, the text stays and the error is shown.
- Drafts are kept per item while the panel is open, so switching items doesn't lose or misplace them.
- The user's own conversation comments have **Edit** and **Delete** icons. Edit opens the text in the same box with **Save** and **Cancel**, and the draft of a new comment comes back afterwards. Delete asks first, showing the start of the comment.

### 6.6 Merging & PR Status
One button between **Review in OpenCode** and **Open in Browser** merges the PR or changes its status. A small arrow opens a menu with the other actions:

| PR status | Main button | Menu |
| --- | --- | --- |
| Ready for review | The merge button | Merge methods, then **Convert to draft** and **Close PR** below a separator |
| Ready for review, but the user can't merge | **Convert to draft** | **Close PR** |
| Draft | **Ready for review** | **Close PR** |
| Closed | **Reopen PR** | None |
| Merged | None | None |

**Changing the status**
- **Who can**: only actions GitHub allows the user are shown, which includes authors without write access. GitHub also doesn't allow reopening a PR whose branch was deleted. If the first action isn't allowed, the next one takes its place.
- **Look**: the blue outline of the current branch's shortcut (`text-interactive`), so it is noticeable but isn't mistaken for merging.
- **Confirmation**: only closing asks first.
- **Afterwards**: the PR and the list reload. Only one merge or status change per PR runs at a time.

**Merging**
- **Who can**: users with write access (`WRITE`, `MAINTAIN` or `ADMIN`).
- **Look**: a soft green tint from the theme (`status-success-bg` fill with `status-success` text), the size of the buttons beside it, so it is noticeable but calm in light and dark themes. Never a hard-coded colour.
- **Method**: the button shows the method. If the repository allows more than one, the menu lists them: **Merge PR** (a merge commit), **Squash & Merge**, **Rebase & Merge**. The user's GitHub default for the repository is preselected. Picking one only changes the button.
- **Confirmation**: every merge asks first, showing the PR, the method and the target branch.
- **When it can't merge**: the merge part of the button is disabled, and a line below the buttons says why. The menu still works.

  | PR state | Shown as |
  | --- | --- |
  | `CONFLICTING` | "Has conflicts" |
  | `BEHIND` | "Branch is out of date" |
  | `BLOCKED` | "Blocked by required reviews or checks" |
  | `UNKNOWN` | "GitHub is still checking. Refresh in a moment." |

- **Resolve with OpenCode**: a button beside "Has conflicts" that adds a prompt to the composer, never sent and never replacing text the user typed. The prompt names the repository and asks for the latest base branch, as the local one can be old or belong to a fork, and asks the agent to show the result before pushing.
  - Shown only when the PR's branch is checked out, as the agent has to work on it, and when GitHub lets the user change the PR (`statusActions`).
  - Also shown on drafts, and to authors without write access, with "Has conflicts with <base>".
- `UNSTABLE` (optional checks failed or still running) can still merge, but the confirmation says so.
- **New commits**: if the branch changed since the PR was opened in the panel, GitHub refuses the merge and the panel asks the user to refresh.
- **Afterwards**: the PR reloads, and the panel reports it as merged only when GitHub does. In a repository with a merge queue, the PR may stay open for a while.

### 6.7 Links From the Chat
- **Which links**: `/pull/<n>` and `/issues/<n>`, also with a query or an anchor, and `/pull/<n>/files` or `/changes`, which open the Diff tab. The host and repository must match the session's repository. Everything else, such as `/commits` and `/checks`, opens as before. An anchor doesn't scroll to its comment.
- **Unknown repository**: until the panel has loaded the repository, it takes the link and compares it with the folder's Git remotes (`git remote -v`), which needs no network call. Only `owner/name` is compared, as an SSH alias can hide the host.
  - **No remote matches**: the link opens in the browser right away, and the repository is looked up in the background for later links. So the first link can open in the browser by mistake if the repository was renamed on GitHub, or if `gh repo set-default` points to one that isn't a remote.
  - **There are no remotes, or they can't be read**: the link opens in the browser, without a lookup, as that would fail too.
  - **A remote matches**: the panel shows "Opening link…" and looks the repository up first. If it differs or the lookup fails, the link opens in the browser.
  - A successful lookup is kept, so later links skip all this. A slow lookup never replaces an item that a later click opened.
  - These links open with `System.OpenExternal`. That is always the system browser, even if Desktop is set to open links in OpenCode.
- **An issue link with a PR's number** opens the PR, as on GitHub.
- **What Desktop passes on**: only the `href`, so the session comes from `Sessions.Routed()`, and clicks with Shift, Ctrl or Alt also open the panel. It never offers middle-clicks to plugins, so they open the browser. It also offers links in Markdown files shown in its file viewer.

### 6.8 Switching, Creating & Pulling Branches
- **Menu**: the branch button in the header lists the local branches from `listBranches`, read each time it opens. On a detached HEAD the button says "No branch" and still works. The items for new branches and deleting have an icon, to tell them apart from the branches, as a plugin can't set the colour of a menu item. **Remote branches** has one set too, but Desktop doesn't draw icons on items with a submenu yet.
- **Remote branches**: a submenu, left out when it would be empty. It hides pointers such as `origin/HEAD`, and branches whose name exists locally in any case. Branches deleted on the remote are hidden with `git ls-remote` instead of pruned, as pruning can remove the last reference to someone's commits.
- **Switching to a remote branch**: `git switch --no-overwrite-ignore --create <branch> --track <ref>`, behind the same checks. Git creates the branch last, so a refused switch leaves none behind, and it fails if the name is taken.
- **Switching**: `git switch --no-guess --no-overwrite-ignore <branch>` in `src/providers/git.ts`. Never `--force`, `--discard-changes` or `--merge`, and the panel never stashes.
- **New branches**: two items at the end of the menu, which only ask for a name. Both use `git switch --no-track --create`, so the new branch never pulls from or pushes to the one it started at. A name that is taken in any case is refused, as two such branches can hide each other where file names ignore case.
  - *From the current branch*: stays at the same commit, so no files change and it needs no `filesAtRisk`. Refused if another branch was checked out since the menu opened. It also works on a detached HEAD.
  - *From the latest default branch*: fetches that branch first, then switches to the fetched commit behind the same checks. The local default branch isn't changed, and a failed fetch creates nothing. With several remotes it uses the one that points to the panel's repository. Left out on the default branch itself, as **Pull** covers that.
- **Uncommitted changes**: Git keeps them if they don't clash with the other branch. Otherwise it refuses, and a dialog names the files (up to 10).
- **Safety**: nothing the user made may be lost, and when a check fails or can't run, nothing changes. Git's own checks trust its index, file times and settings, so `filesAtRisk` first compares the contents of every file that would be replaced or deleted. Both switching and pulling use it, through `updateFiles`. Keep any new command that changes files behind it.

  | Risk | Safeguard |
  | --- | --- |
  | Changed, staged or untracked files | Git and `filesAtRisk` both refuse |
  | Ignored files such as `.env`, which Git replaces without a word | `--no-overwrite-ignore` and `filesAtRisk` |
  | A change Git misses: a file monitor, or the same size and time | `filesAtRisk`, and `core.fsmonitor=false` |
  | A Git filter that hides changes, such as nbstripout | Refused if such a file would change. Git LFS is fine. |
  | Commits on a detached HEAD that no branch or tag has | Refused |
  | A merge, rebase or cherry-pick in progress | Refused |
  | Files in submodules | Left alone with `submodule.recurse=false` |
  | Settings that add options, such as `--squash` or autostash | Turned off by name |
  | A background fetch that deletes tags or overwrites branches | `SAFE_FETCH` ignores those settings. `fetchUpstream` and `fetchRemote` only pass refspecs that write to remote-tracking branches. |

  What can't be prevented: another program that writes a file in the moment between the check and Git replacing it, or an editor that later saves a file it still has open.
- **Ask OpenCode**: a button in that dialog adds a prompt to commit or stash the changes. As with notes (§6.4), it is never sent, and never replaces text the user typed.
- **Working sessions**: switching, creating and pulling are blocked while a session in the same working tree is busy or waiting for an answer, as its files would change. `Sessions.List()` gives the sessions, matched by folder with `isInFolder`. The branch menu doesn't open then, and a session that starts while it is open still blocks the switch. Terminals and other tools can't be detected.
- **Other refusals**, such as a branch open in another worktree or an unfinished merge, show Git's own message.
- **Afterwards**: the branch name changes and the list reloads quietly, with the shortcut to the branch's PR. An open item stays open.
- **New commits**: opening the panel, **Refresh** and switching fetch the current branch in the background, which changes no files. The first two then fetch all branches that the user's settings fetch, for the submenu. Git and its credential manager may not ask for a password (`GIT_TERMINAL_PROMPT`, `GCM_INTERACTIVE`), so the fetch fails quietly instead.

  | Branch | Shown after the branch button |
  | --- | --- |
  | Up to date, or without a remote branch | Nothing |
  | Behind | **Pull 3** |
  | Behind, with local commits too | A "Diverged" badge, as pulling would need a merge |

- **Pulling**: `git merge --ff-only --no-autostash --no-overwrite-ignore @{upstream}`, so it uses the commits already fetched and never creates a merge. Changes in the way are handled as when switching.

### 6.9 Starting a PR
- **When**: the current branch isn't the default one, has no open PR, and has commits that aren't on the default branch. After a squash merge the commits still look new, so a branch whose latest commit was already merged doesn't count.
- **Create with OpenCode**: suggests a prompt to commit, push and create the PR, and to show the title and description first. As with notes (§6.4), it is never sent, and never replaces text the user typed.
- **Push and create on GitHub**: pushes the branch, which does nothing if GitHub has it already, then opens `<repo>/compare/<default branch>...<branch>?expand=1` in the browser. The button shows a spinner until then. If the push is refused, nothing opens and the reason is shown. With uncommitted files, staged and untracked ones included, a dialog first says how many won't be in the PR, and nothing is pushed until the user confirms.
- **Pushing**: `git push --no-follow-tags --no-recurse-submodules <remote> <branch>:<branch>`, never with force, and nothing but this branch. Blocked while a session works in the same working tree, as its latest commits could be missing.
- **Forks**: it pushes to `branch.<name>.pushRemote` or `remote.pushDefault` if set, then to where the branch already is, then to `origin`. The page is always of the repository that the panel shows.
- **Afterwards**: once GitHub's page was opened, the panel looks for the PR each time Desktop's window gets focus, until it finds one or the user switches branches. A PR that OpenCode created shows after **Refresh**, or when the list reloads.

### 6.10 Deleting Branches
- **Dialog**: **Choose branches to delete…**, named so that it is clear that nothing is deleted yet, at the end of the branch menu, when there is a local branch besides the current and the default one, opens a dialog (`ctx.AddDialog`). It opens right away and asks GitHub while it is open, so the branch menu stays fast.
- **Which branches**:

  | Branch | Listed |
  | --- | --- |
  | A merged PR has its name, and its latest commit is the one that was merged | Yes, as "Merged in #18" |
  | All its commits are on the default branch, here or on GitHub as last fetched | Yes, as "No commits of its own" |
  | It has other commits, even if they are pushed or also on another branch | No |
  | The current branch, the default branch, or one open in another worktree | No |

- **Choosing**: a checkbox for each branch. Merged ones are ticked, and those without commits of their own aren't, as one may have just been created to start on. With more than 6, the list scrolls, and a line below it says how many are further down.
- **Confirmation**: the ticked list and the button, such as **Delete 2 branches**. There is no second dialog.
- **Safety**: the merged PRs are looked up again, and the local checks run again before each branch. A branch that changed since the dialog opened is kept. When the lookup fails, such as offline, nothing is deleted.
- **Deleting**: `git branch -D`, as `-d` doesn't recognise squash merges. It still refuses a branch that is being rebased. It changes no files, and nothing on GitHub.
- **Afterwards**: the same dialog lists the commit of each deleted branch, to restore it with `git branch <name> <commit>`, and why others were kept. If the user closed it meanwhile, a toast that stays open shows this instead.

---

## 7. Security, Performance & Edge Cases

- **Writes are always deliberate**: comments, merges, status changes, switching, creating or deleting branches, pulling and pushing only follow a click by the user, and merging, closing and deleting also need a confirmation. A write that fails or times out is never retried automatically, because it may have reached GitHub.
- **No shell injection**: Always call `execFile("gh", [...])` and `execFile("git", [...])` with argument arrays.
- **Diff limits**: Desktop's `Diff.FromPatch()` throws above 64 files, 10,000 lines in one file, or 2 MiB. The server drops whole files that would exceed these limits (with a 1.5 MB total) and returns `omittedFiles`, so the patch always stays valid. GitHub itself refuses diffs above 300 files, which the panel shows as an error.
- **Bounded composer notes**: Cap attached note payloads at ~12 KiB (up to 10 failed checks + body + up to 10 recent comments + changed file list). Failed checks come before the body, so a long one can't cut them off.
- **Subfolders & worktrees**: `gh repo view` and `git branch --show-current` work in nested directories and Git worktrees.
- **Offline server**: What failed to load is loaded again when the server reconnects.
