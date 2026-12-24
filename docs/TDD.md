# Technical Design Document: `opencode-git-panel`

- **Platform**: OpenCode V2 Desktop, GUI contract `1.22`
- **Provider**: GitHub through the local `gh` CLI (`2.87+`)

This records the goals, the decisions and the things that are easy to get wrong. For details, read the code.

## 1. Goals

A side panel next to a coding session for a repository's **pull requests** and **issues**:

- **Find the repository** from the session's folder, and use that same repository in every view (§4.1).
- **List, filter and search** pull requests and issues.
- **Inspect** them: metadata, description, comments, and for pull requests the check counts and unified diff.
- **Send to OpenCode**: attach a pull request or issue to the composer as context. Never send it automatically.
- **Comment**: add comments, and edit or delete your own.
- **Merge** a pull request after a confirmation.
- **No token setup**: use the existing `gh` login and never store tokens.
- **Stay provider-neutral** in names and the RPC contract, so other providers can be added without renaming the plugin or rewriting the GUI.

### Non-goals

Don't add these without an agreed issue:

- Split diff mode. A unified diff fits the narrow panel.
- A repository switcher for forks.
- Other writes: replying on a line of code, reviews and approvals, editing review summaries or inline comments, closing or reopening, draft or ready for review, creating issues and checking out branches.
- Auto-merge, admin override and editing the commit message.
- Comments on diff lines sent to OpenCode. `ui.diffView` can't pick a line in a diff made with `Diff.FromPatch`. Revisit when Desktop can, rather than building our own diff view.
- An inbox across repositories, other providers, and a terminal UI.

## 2. Architecture

```text
gui/  (Desktop panel)  ──RPC "git-panel"──►  src/  (OpenCode server)  ──►  gh, git
```

All commands run on the **server**. The GUI only displays results and calls typed RPC methods, because:

- it needs only the `server-rpc` capability, not `process`, `network` or `workspace-write`;
- `gh` runs where the repository is, also with a remote server;
- other clients can reuse the `./rpc` contract.

The contract is in `src/rpc.ts` and the types in `src/types.ts`. The types hold only what the panel shows or needs for an action. `src/providers/github.ts` exports plain functions. Add a provider interface only when there is a second provider.

`@opencode/plugin` is pinned to `2.6.6`, the newest version with contract `1.22` types. `2.6.7` ships `1.23`.

## 3. RPC Behavior

A successful call has the result in `res.json.output`, not in `res.json`. A declared error is HTTP 400 with `{ type, message }` in `res.json`. A transport failure has no `json`, only `res.error`.

The first call for a newly opened folder can fail with `rpc.unavailable` while the server part loads, so the GUI retries for a few seconds.

| Error | Meaning |
| --- | --- |
| `not_a_git_repo` | The folder is not a Git working tree |
| `cli_not_found` | `gh` or `git` could not be run |
| `not_authenticated` | `gh` is not logged in |
| `repo_inaccessible` | The active `gh` account can't access the repository |
| `not_found` | The pull request or issue does not exist |
| `command_failed` | Anything else, such as no GitHub remote or a timeout |

The message says what to do, such as running `gh auth switch`. It replaces the list or page, or shows as a toast when a change fails.

## 4. GitHub

### 4.1 Which repository

On forks, `origin` is the user's fork and `upstream` the base repository. `gh repo view` picks one, honoring `gh repo set-default` and otherwise preferring `upstream`.

**Every later command names that repository**: `-R <host>/<owner>/<repo>` for `gh pr` and `gh issue`, and `--hostname` with the owner and name for `gh api`.

### 4.2 Using `gh`

- Lists use one `gh api graphql` query, which is much smaller and faster than `gh pr list --json`. They return up to 20 items, as load time grows with the number.
- With `gh api graphql`, pass strings with `-f`, because `-F` turns a repository named `123` into a number. Name the search variable `searchQuery`, because `query` holds the GraphQL query.
- Users can type any search qualifier, so keep only results of this repository and type.
- "Closed" pull requests in a search include merged ones, so leave those out.
- With Issues turned off, don't list them. GitHub still keeps the old ones.
- Use `gh pr diff` **without `--patch`**, which outputs a patch per commit instead of the net diff.
- Inline code comments need a separate `gh api` call.
- Send comment text through stdin (`-F body=@-`), so length and special characters are safe on Windows.
- A comment's ID is the end of its URL, and `viewerDidAuthor` says whether it is the user's.

### 4.3 Caching and timeouts

- Only the repository lookup is cached (5 minutes). **Refresh** skips the cache.
- A list older than 30 seconds reloads when the user returns to it, and after a change on GitHub. The old one stays on screen meanwhile.
- Each command has 25 seconds and each RPC call 90, as one call can run several commands in a row.
- A response that arrives after a newer request is dropped.

## 5. Panel

The panel has **Pull Requests** and **Issues** sections, each with a state filter and search. Opening an item shows its header and actions, then one page with the description, comments and comment box. Pull requests also have a **Diff** tab, loaded on first use.

- **Opening it**: a `session.panel` menu item, because a panel's own launcher can't show a shortcut. The shortcut is `mod+shift+h`, as Desktop uses `mod+shift+g` and `mod+alt+g`.
- **State** is kept per folder. Fire the `changed` signal after every update.

### 5.1 Send to OpenCode

Titles, descriptions and comments are written by others and may contain prompt injection.

- Mark them in the note as **untrusted data**, and stop the content from closing that block early.
- **Never send automatically.** Only attach the note, add a short prompt if the user hasn't typed anything, and focus the composer.
- Keep notes bounded: about 12,000 characters of content, with the 10 latest comments.

### 5.2 Comments

- Only the user's own conversation comments can be edited or deleted. Deleting asks first.
- A failed post keeps the text. Drafts are kept per item while the panel is open.

### 5.3 Merging

- The button shows only for open pull requests when the user has write access.
- Offer only the methods the repository allows, with the user's GitHub default preselected.
- Every merge asks first, showing the method and target branch.
- The button is disabled, with the reason, for a draft, conflicts, an outdated branch, a block by reviews or checks, or while GitHub is still checking.
- `UNSTABLE` (optional checks failed or running) can merge, and the confirmation says so.
- Pass `--match-head-commit`, so commits pushed since the page loaded stop the merge.
- Never pass `--admin`, `--auto` or `--delete-branch`. The repository decides whether the branch is deleted.
- Report "merged" only when GitHub does. A merge queue merges later.

## 6. Security and Limits

- **Writes are always deliberate**: only after a click, and merges and deletions also after a confirmation. Never retry a write automatically, because it may have reached GitHub.
- **No shell**: run `gh` and `git` with `execFile` and argument arrays.
- **Links**: open only `http:` and `https:` URLs.
- **Diffs**: `Diff.FromPatch` throws above 64 files, 10,000 lines in a file or 2 MiB. The server drops whole files to stay within these (1.5 MB in total) and returns how many it left out. GitHub refuses diffs above 300 files.
