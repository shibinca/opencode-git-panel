# Contributing

Thanks for helping. Git Panel aims to stay small and simple. It is not meant to be a full Git client.

## What to send

- **Bug fixes and docs:** open a pull request directly.
- **Features:** open an issue first and wait for agreement. This includes new panels, tabs, buttons, links and settings. Pull requests for features that weren't agreed may be closed.

## Pull requests

- Fork the repository, create a branch and open a pull request against `main`.
- Keep it small, with one change per pull request.
- Run `bun run typecheck` and `bun test` first. The tests need [`gh`](https://cli.github.com/) installed and logged in.
- Say what you tested, and add screenshots for UI changes.

To run the plugin from your clone, see [Local Development Setup](README.md#local-development-setup). The design is in [`docs/TDD.md`](docs/TDD.md).

## Releasing (maintainers)

1. In a pull request, set the same new version in `package.json` and `gui/plugin.toml`.
2. After merging, publish a GitHub release on `main` with the tag `v<version>`.

The `Publish` workflow checks the versions, runs the checks and stages the package on npm.

3. On npmjs.com, approve it under **Staged Packages**. It isn't live until you do.

Contributions are licensed under the [MIT License](LICENSE).
