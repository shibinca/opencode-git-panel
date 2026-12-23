# opencode-git-panel

An **OpenCode V2 Desktop** side panel for a project's GitHub **pull requests** and **issues**. Read them beside your session, send them to OpenCode as context, comment, and merge.

It uses the GitHub CLI (`gh`) you are already logged in to, so there are no tokens to set up.

## Features

- **Repository detection**: finds the session's repository by itself, including from subfolders and worktrees. On forks it follows `gh repo set-default`, or `upstream`.
- **Pull requests**: filter by Open, Closed, Merged or All. See the description, checks, labels, review decision, comments and the unified diff.
- **Issues**: filter by Open, Closed or All. See the description, labels, assignees and comments.
- **Search**: finds pull requests and issues of any age, and understands GitHub's search terms such as `author:` and `label:`.
- **Review or Investigate in OpenCode**: attaches the pull request or issue to the composer as a note marked as untrusted content, with a suggested prompt. Nothing is sent until you send it.
- **Comments**: add comments, and edit or delete your own.
- **Merge**: merge with any method the repository allows, after a confirmation.

### Good to know

- The lists and search show the newest 20 matches.
- Very large diffs are cut to what OpenCode Desktop can show. The panel says how many files are left out.
- Review summaries and comments on lines of code can be read, but not written, edited or replied to.

## Requirements

- **OpenCode V2** (`2.6.7+`) and **OpenCode Desktop** (GUI contract `1.22+`)
- **[GitHub CLI (`gh`)](https://cli.github.com/)** installed on `PATH` and authenticated (`gh auth status`)
- **Git** installed on `PATH`

## Local Development Setup

1. Install dependencies:
   ```sh
   bun install
   ```

2. Add this local folder to the `plugins` array in your global OpenCode config (`~/.config/opencode/opencode.json`):
   ```json
   {
     "plugins": [
       "C:/shibin/projects/opencode-git-panel"
     ]
   }
   ```

3. Launch OpenCode Desktop with hot reload enabled for GUI edits (Windows):
   ```powershell
   & "$env:LOCALAPPDATA\Programs\ai.opencode.desktop\opencode-desktop.exe" --plugin-hot
   ```
   *(To inspect loaded plugins and contributions, run with `--plugin-index` instead.)*

4. Open the **Git** side panel from a session's side region `+` menu or press `Mod+Shift+G` (`Git Panel: Toggle panel`).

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

- **v1** (done): everything listed under Features
- **v2+**: Comments on diff lines sent to OpenCode, split diff mode, fork repo switcher, GitLab (`glab`) provider, more write actions (review, inline replies, close and reopen, draft and ready for review, create issue, checkout PR branch), and optional OpenCode agent tools

## License

[MIT](LICENSE)
