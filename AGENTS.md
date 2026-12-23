# AGENTS.md

Guidance for AI agents working in this repo. The design is in `docs/TDD.md`.

## Keep it simple

- Choose the simplest solution that fully meets the goals in `docs/TDD.md`.
  Simple means less code and fewer moving parts, not dropped goals.
- Do not over-engineer. Add abstractions, caching, config options or
  dependencies only when something needs them now.
- Don't build for rare edge cases yet, but they must not crash the panel or
  show wrong data. A clear error message is enough.
- Stay within the current slice of the TDD. Suggest extra work instead of
  adding it.

## Ask before going big

If a task needs a much larger or more complex change than expected, or you are
unsure whether it does, stop and ask the user before writing it:

1. Warn them, and say what makes it large or complex.
2. Suggest at least one simpler alternative and what it gives up.
3. Recommend one, then wait for their decision.

Small, clear changes don't need approval.

## Commits and pull requests

- Always use the GitHub user `shibinca` for this repo. Before committing or
  using `gh`, check that `git config user.email` is the `shibinca` address
  (set in the repo's local Git config) and that `gh api user --jq .login`
  prints `shibinca`. If either is wrong, stop and tell the user.
- Do not mention Claude or any other AI agent in commit messages, PR titles or
  PR descriptions. That includes "Generated with" lines and `Co-Authored-By`
  trailers.
