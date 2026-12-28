import { execFile } from "node:child_process"
import type { ErrorCode } from "../types.js"

export class GitPanelError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    /** All of the command's error output, when `message` is only its start. */
    readonly stderr = "",
  ) {
    super(message)
  }
}

/** Maps the stderr of a failed `git` or `gh` command to an error the panel can explain. */
export function classifyError(stderr: string): GitPanelError {
  if (/not a git repository/i.test(stderr))
    return new GitPanelError("not_a_git_repo", "This folder is not a Git repository.")
  // This message also mentions `gh auth login`, so check it first.
  if (/no git remotes found|none of the git remotes/i.test(stderr))
    return new GitPanelError("command_failed", "This repository has no GitHub remote.")
  if (/Could not resolve to a Repository/i.test(stderr))
    return new GitPanelError(
      "repo_inaccessible",
      "The active `gh` account can't access this repository. Run `gh auth switch` in your terminal, then click Refresh.",
    )
  if (/gh auth login|not logged into any|HTTP 401/i.test(stderr))
    return new GitPanelError("not_authenticated", "Run `gh auth login` in your terminal, then click Refresh.")
  if (/Could not resolve to (a PullRequest|an issue)/i.test(stderr))
    return new GitPanelError("not_found", "This pull request or issue does not exist.")
  const refused = /pull request create failed: (?:GraphQL: )?(.+)/.exec(stderr)?.[1]
  if (refused) return new GitPanelError("command_failed", refused.replace(/ \(createPullRequest\)\s*$/, ""))
  if (/head branch was modified|head sha/i.test(stderr))
    return new GitPanelError("command_failed", "New commits were pushed since you opened this pull request. Refresh and check them before merging.")
  if (/diff exceeded the maximum/i.test(stderr))
    return new GitPanelError("command_failed", "GitHub cannot return a diff this large. Open the pull request in the browser instead.")
  return new GitPanelError("command_failed", stderr.trim().slice(0, 500) || "The command failed.", stderr)
}

/** Runs a command without a shell, passing it `stdin` if given, and returns its stdout. */
export function run(command: "git" | "gh", args: string[], cwd: string, stdin?: string, timeout = 25_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        cwd,
        timeout,
        maxBuffer: 20 * 1024 * 1024,
        windowsHide: true,
        // English messages, so classifyError can match them.
        // Nobody can answer a prompt here, so fail instead of waiting for a password.
        env: { ...process.env, LC_ALL: "C", GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
      },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout)
        if (error.code === "ENOENT")
          return reject(new GitPanelError("cli_not_found", `Could not run \`${command}\`. Check that it is installed and on PATH.`))
        if (error.killed) return reject(new GitPanelError("command_failed", `\`${command}\` timed out or returned too much output.`))
        reject(classifyError(stderr || error.message))
      },
    )
    if (stdin === undefined) return
    // A command that exits early closes its stdin. The callback above reports why.
    child.stdin?.on("error", () => {})
    child.stdin?.end(stdin)
  })
}
