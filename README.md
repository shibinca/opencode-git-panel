# opencode-git-panel

> **Status: In development** — Currently in early implementation. Features listed below describe the planned v1 design documented in [`docs/TDD.md`](docs/TDD.md).

An **OpenCode V2 Desktop** side-panel plugin for browsing and inspecting a project's **Pull Requests**, **Issues**, **comments**, and **unified diffs**, and sending them to your active OpenCode session as structured context.

Built with a **Server + RPC + Desktop GUI** architecture — powered by the GitHub CLI (`gh`) in v1, with GitLab (`glab`) and other Git forges planned.

## Planned Features (v1)

- **Automatic repository detection**: Detects the active session's Git repository automatically (respecting `gh repo set-default` / `upstream` on forks, including subfolders and worktrees).
- **Pull Requests**:
  - Fast PR listing (`Open`, `Closed`, `Merged`, `All`) with search and overall CI rollup indicator.
  - Inspect metadata, labels, review decision, detailed CI check counts, Markdown description, and conversation & inline code review comments.
  - Built-in OpenCode Desktop unified diff viewer (`Diff.FromPatch` → `ui.diffView`).
- **Issues**:
  - List and filter Issues (`Open`, `Closed`, `All`) with search, plus clean handling when Issues are disabled on a repo.
  - Inspect metadata, labels, assignees, Markdown description, and comments.
- **Send to OpenCode**:
  - Attach any PR or Issue into the active session composer as an explicitly quoted untrusted context note (`Composer.AttachNote`) — never auto-sent.
- **Zero token setup**: Uses your existing local `gh` authentication (`gh auth login` / `gh auth switch`).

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

- **v1**: GitHub PRs, Issues, Comments, Native Unified Diffs, sending them to OpenCode, adding comments, and merging PRs
- **v2+**: Comments on diff lines sent to OpenCode, split diff mode, fork repo switcher, GitLab (`glab`) provider, more write actions (review, inline replies, create issue, checkout PR branch), and optional OpenCode agent tools

## License

[MIT](LICENSE)
