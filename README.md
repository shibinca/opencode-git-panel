# opencode-git-panel

An **OpenCode V2 Desktop** side panel for your repository's GitHub **pull requests** and **issues**: read them, comment, view diffs, merge, and send them to your OpenCode session.

> **Early release.** The OpenCode Desktop plugin API is experimental, so an OpenCode update may break the panel.

![The Git panel beside a session, listing open pull requests, with the branch menu open](docs/screen-1.png)

![An open pull request in the Git panel, with its merge button, description and comment box](docs/screen-2.png)

## Features

- **Finds your repository** from the active session, including subfolders and worktrees. On forks it follows `gh repo set-default`, and otherwise prefers `upstream`.
- **Pull requests**: list open, closed, merged or all, with review and check status. Open one to see its description, check counts, failed checks, comments (including reviews and inline code comments) and unified diff.
- **Current branch**: a shortcut above the list opens the pull request of the branch you are on. When it has commits but no pull request yet, **Create PR** suggests a prompt for OpenCode, or pushes the branch and opens GitHub's page for a new pull request.
- **Switch branches**: pick another local branch at the top of the panel, or a remote one to get a local copy of it. You can also create a branch there, from the current one or from the latest default branch on GitHub. Your uncommitted changes are never discarded, and switching is blocked while a session is working in the repository. A **Pull** button appears when the branch has new commits on GitHub.
- **Delete branches**: clean up local branches whose pull request is merged, or that have no commits of their own. Branches with other work are never offered, and you see the commit of each deleted branch, so you can restore it.
- **Issues**: list open, closed or all, and read descriptions, assignees, labels and comments.
- **Search**: find pull requests and issues of any age in the repository, with GitHub's search terms such as `author:` and `label:`.
- **Comments**: add comments to pull requests and issues, and edit or delete your own.
- **Merge**: merge commit, squash or rebase, as the repository allows, after a confirmation. If your current branch's pull request has conflicts, **Resolve with OpenCode** suggests a prompt to fix them.
- **Change status**: mark a draft as ready for review, convert a pull request to a draft, close it or reopen it. Issues can be closed, as completed or as not planned, and reopened.
- **Links from the chat**: clicking a link to a pull request or issue of the session's repository opens it in the panel. Middle-click opens the browser instead.
- **Send to OpenCode**: attach a pull request or issue to the composer as context marked untrusted, with a suggested prompt. For a pull request, that includes its failed checks. It is never sent for you.
- **No token setup**: uses your existing `gh` login.

### Current limits

- GitHub only for now. Other providers, such as GitLab, may be added later.
- Lists and searches show up to 20 items.
- Very large diffs are shown in part, or not at all.

## Requirements

- **OpenCode V2** (`2.6.7+`) and **OpenCode Desktop** (GUI contract `1.22+`)
- **[GitHub CLI (`gh`)](https://cli.github.com/)** installed on `PATH` and authenticated (`gh auth status`)
- **Git** installed on `PATH`

## Install

```sh
opencode plugin add opencode-git-panel@latest
```

OpenCode Desktop asks you to approve the plugin before it first runs. With `@latest`, OpenCode installs new versions automatically.

Open the **Git** side panel from a session's side region `+` menu, or press `Ctrl+Shift+H` (`Cmd+Shift+H` on a Mac).

## Local Development Setup

1. Install dependencies:
   ```sh
   bun install
   ```

2. Add this local folder to the `plugins` array in your global OpenCode config (`~/.config/opencode/opencode.json`), in place of the npm package if you installed it:
   ```json
   {
     "plugins": [
       "/path/to/opencode-git-panel"
     ]
   }
   ```

3. Launch OpenCode Desktop with hot reload enabled for GUI edits. Quit it first if it is already running.
   Windows (PowerShell):
   ```powershell
   & "$env:LOCALAPPDATA\Programs\ai.opencode.desktop\opencode-desktop.exe" --plugin-hot
   ```
   macOS:
   ```sh
   open -a OpenCode --args --plugin-hot
   ```
   Linux:
   ```sh
   opencode-desktop --plugin-hot
   ```
   *(To inspect loaded plugins and contributions, run with `--plugin-index` instead.)*

## Scripts

```sh
bun run typecheck       # Type-check server, RPC, and GUI
bun test                # Run unit tests
```

## Architecture

- `src/rpc.ts` — Forge-neutral typed RPC contract (`git-panel`)
- `src/index.ts` — Server plugin registering RPC handlers scoped to `ctx.location.directory`
- `src/providers/` — Fork-aware repo resolver and plain GitHub (`gh`) functions
- `gui/` — OpenCode Desktop side panel (`plugin.toml`, native `@opencode/ui` views)
- `docs/TDD.md` — Full [Technical Design Document](docs/TDD.md)

## Roadmap

Ideas under consideration, with no promised dates:

- Other providers, such as GitLab

Have another idea? [Open an issue](https://github.com/shibinca/opencode-git-panel/issues) first.

## Contributing

Bug fixes are welcome. For features, please open an issue first. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
