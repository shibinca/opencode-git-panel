import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import type { RepoInfo } from "../src/types"

type State = { tag: "loading" } | { tag: "ready"; repo: RepoInfo } | { tag: "error"; message: string }

// Spike only: proves that ui.diffView renders a patch. Replaced by real PR diffs in Slice 3.
const SAMPLE_PATCH = `diff --git a/hello.ts b/hello.ts
index 1111111..2222222 100644
--- a/hello.ts
+++ b/hello.ts
@@ -1,3 +1,3 @@
 export function hello(name: string) {
-  return "Hello " + name
+  return \`Hello, \${name}!\`
 }
diff --git a/notes.md b/notes.md
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/notes.md
@@ -0,0 +1,2 @@
+# Notes
+A second file, to check the file list.
`

/**
 * The raw body of an RPC call: `{ output }` on success, or `{ type, message }` for an RPC error.
 * Transport failures have no body and only set `res.error`.
 */
type RpcBody<T> = { output?: T; type?: string; message?: string }

function errorMessage(res: ServerResponse<RpcBody<unknown>>): string {
  return res.json?.message ?? res.error ?? `Request failed (${res.status})`
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Layout = ctx.GetService("Layout")
  const Composer = ctx.GetService("Composer")
  const Toast = ctx.GetService("Toast")
  const sampleDiff = ctx.GetService("Diff").FromPatch(SAMPLE_PATCH)

  const changed = ctx.CreateSignal()
  const states = new Map<string, State>()

  async function callRepoInfo(directory: string) {
    const call = () =>
      Server.RpcAsync<RpcBody<{ repo: RepoInfo }>>("git-panel", "getRepoInfo", {}, { directory, timeout: 60 })
    let res = await call()
    // The server part is still loading the first time a folder is used.
    for (let retry = 0; retry < 5 && res.json?.type === "rpc.unavailable"; retry++) {
      await task.wait(1)
      res = await call()
    }
    return res
  }

  async function load(directory: string, loading: State) {
    let next: State
    try {
      const res = await callRepoInfo(directory)
      const repo = res.ok ? res.json?.output?.repo : undefined
      next = repo ? { tag: "ready", repo } : { tag: "error", message: errorMessage(res) }
    } catch (error) {
      next = { tag: "error", message: String(error) }
    }
    // A newer load replaced this one, so drop its result.
    if (states.get(directory) !== loading) return
    states.set(directory, next)
    changed.Fire()
  }

  function start(directory: string): State {
    const loading: State = { tag: "loading" }
    states.set(directory, loading)
    task.spawn(() => load(directory, loading))
    return loading
  }

  // Load again after a reconnect, so an offline error doesn't stick.
  Server.Connected.Connect((connected) => {
    if (!connected) return
    states.clear()
    changed.Fire()
  })

  function attachTestNote(repo: RepoInfo) {
    const id = Composer.AttachNote({
      title: `Git Panel test: ${repo.nameWithOwner}`,
      text: `Test note from Git Panel for ${repo.nameWithOwner}.`,
      href: repo.url,
    })
    if (!id) {
      Toast.Error("Could not attach the note", "Open a session with a composer first.")
      return
    }
    Composer.Focus()
  }

  function repoView(view: View, repo: RepoInfo): UiNode {
    return ui.col({ w: "full", gap: 12 }, [
      ui.text(repo.nameWithOwner, { size: 16, weight: "semibold", color: "text-strong", selectable: true }),
      ui.text(`${repo.host} · ${repo.isPrivate ? "private" : "public"} · on ${repo.currentBranch ?? "detached HEAD"}`, {
        color: "text-weak",
      }),
      ui.button({ text: "Attach test note", size: "small", onPress: view.Handler(() => attachTestNote(repo)) }),
      ui.text("Sample diff", { size: 12, color: "text-weak" }),
      ui.diffView({ diff: sampleDiff, mode: "unified", list: true, w: "full", h: 320 }),
    ])
  }

  ctx.AddCommand({
    id: "toggle",
    title: "Git Panel: Toggle panel",
    bind: "mod+shift+g",
    run: () => Layout.TogglePanel("main"),
  })

  ctx.AddPanel({
    id: "main",
    title: "Git",
    icon: "branch",
    width: 420,
    render: (view, props) => {
      const { directory } = props
      const version = changed.Version()
      const state = states.get(directory) ?? start(directory)
      return view.Memo("panel", `${directory}:${state.tag}:${version}`, () =>
        ui.col({ w: "full", h: "full", pad: 16, gap: 12, fill: "bg-base", scrollY: true }, [
          ui.button({
            text: "Refresh",
            size: "small",
            loading: state.tag === "loading",
            onPress: view.Handler(() => {
              start(directory)
              changed.Fire()
            }),
          }),
          state.tag === "loading" ? ui.text("Loading repository…", { color: "text-weak" }) : null,
          state.tag === "error" ? ui.text(state.message, { wrap: true, selectable: true }) : null,
          state.tag === "ready" ? repoView(view, state.repo) : null,
        ]),
      )
    },
  })
})
