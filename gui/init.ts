import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import type { PullRequestDetail, PullRequestFilter, PullRequestList, RepoInfo } from "../src/types"
import { isWebUrl, pullRequestNote, reviewPrompt } from "./format"
import { filterBar, header, message, pullRequestDetail, pullRequestList } from "./views"

type Load<T> = { tag: "loading" } | { tag: "ready"; value: T } | { tag: "error"; message: string }

type DirectoryState = {
  /** Kept while the list reloads, so the header stays in place. */
  repo?: RepoInfo
  filter: PullRequestFilter
  list: Load<PullRequestList>
  /** The open pull request. Without one, the panel shows the list. */
  selected?: { number: number; detail: Load<PullRequestDetail> }
}

/**
 * The raw body of an RPC call: `{ output }` on success, or `{ type, message }` for an RPC error.
 * Transport failures have no body and only set `res.error`.
 */
type RpcBody<T> = { output?: T; type?: string; message?: string }

// The server allows 25 seconds per command and runs up to three in a row.
const RPC_TIMEOUT_SECONDS = 90
const LIST_LIMIT = 50

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Layout = ctx.GetService("Layout")
  const Composer = ctx.GetService("Composer")
  const System = ctx.GetService("System")
  const Toast = ctx.GetService("Toast")

  const changed = ctx.CreateSignal()
  const states = new Map<string, DirectoryState>()

  async function call<T>(directory: string, method: string, input: object): Promise<Load<T>> {
    const send = () =>
      Server.RpcAsync<RpcBody<T>>("git-panel", method, input, { directory, timeout: RPC_TIMEOUT_SECONDS })
    try {
      let res = await send()
      // The server part is still loading the first time a folder is used.
      for (let retry = 0; retry < 5 && res.json?.type === "rpc.unavailable"; retry++) {
        await task.wait(1)
        res = await send()
      }
      if (res.ok && res.json?.output) return { tag: "ready", value: res.json.output }
      return { tag: "error", message: res.json?.message ?? res.error ?? `Request failed (${res.status})` }
    } catch (error) {
      return { tag: "error", message: String(error) }
    }
  }

  function loadList(directory: string, state: DirectoryState, force = false) {
    const loading: Load<PullRequestList> = { tag: "loading" }
    state.list = loading
    task.spawn(async () => {
      const list = await call<PullRequestList>(directory, "listPullRequests", { state: state.filter, force })
      // A newer load replaced this one, so drop its result.
      if (state.list !== loading) return
      state.list = list
      if (list.tag === "ready") state.repo = list.value.repo
      changed.Fire()
    })
  }

  function loadDetail(directory: string, state: DirectoryState, number: number) {
    const selected: NonNullable<DirectoryState["selected"]> = { number, detail: { tag: "loading" } }
    state.selected = selected
    task.spawn(async () => {
      const result = await call<{ detail: PullRequestDetail }>(directory, "getPullRequest", { number })
      if (state.selected !== selected) return
      selected.detail = result.tag === "ready" ? { tag: "ready", value: result.value.detail } : result
      changed.Fire()
    })
  }

  function open(directory: string): DirectoryState {
    const state: DirectoryState = { filter: "open", list: { tag: "loading" } }
    states.set(directory, state)
    loadList(directory, state)
    return state
  }

  // Retry what failed while the server was unreachable.
  Server.Connected.Connect((connected) => {
    if (!connected) return
    states.forEach((state, directory) => {
      if (state.list.tag === "error") loadList(directory, state)
      if (state.selected?.detail.tag === "error") loadDetail(directory, state, state.selected.number)
    })
    changed.Fire()
  })

  function openUrl(url: string) {
    if (isWebUrl(url)) System.OpenExternal(url)
    else Toast.Info("Only web links can be opened")
  }

  function attach(repo: RepoInfo, pr: PullRequestDetail, prompt?: string) {
    const isEmpty = !Composer.Text().trim()
    const id = Composer.AttachNote({
      title: `PR #${pr.number}: ${pr.title}`,
      text: pullRequestNote(repo, pr),
      href: pr.url,
    })
    if (!id) {
      Toast.Error("Could not attach the pull request", "Open a session with a composer first.")
      return
    }
    // Never mix the prompt into something the user is already writing.
    if (prompt && isEmpty) Composer.InsertText(prompt)
    Composer.Focus()
  }

  function listView(view: View, directory: string, state: DirectoryState, version: number): (UiNode | null)[] {
    const { list } = state
    return [
      filterBar(view, state.filter, (filter) => {
        state.filter = filter
        loadList(directory, state)
        changed.Fire()
      }),
      list.tag === "loading" ? message("Loading pull requests…") : null,
      list.tag === "error" ? message(list.message) : null,
      list.tag === "ready" && list.value.items.length >= LIST_LIMIT ? message(`Showing the newest ${LIST_LIMIT}.`) : null,
      list.tag === "ready"
        ? pullRequestList(view, {
            items: list.value.items,
            filter: state.filter,
            version,
            onSelect: (number) => {
              loadDetail(directory, state, number)
              changed.Fire()
            },
          })
        : null,
    ]
  }

  function detailView(view: View, state: DirectoryState, detail: Load<PullRequestDetail>): (UiNode | null)[] {
    const { repo } = state
    return [
      ui.row({ w: "full", px: 16, pb: 8 }, [
        ui.button({
          text: "Back",
          icon: "arrow-left",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => {
            state.selected = undefined
            changed.Fire()
          }),
        }),
      ]),
      detail.tag === "loading" ? message("Loading pull request…") : null,
      detail.tag === "error" ? message(detail.message) : null,
      detail.tag === "ready" && repo
        ? pullRequestDetail(view, detail.value, {
            onAttach: () => attach(repo, detail.value),
            onReview: () => attach(repo, detail.value, reviewPrompt(repo, detail.value)),
            onOpen: openUrl,
          })
        : null,
    ]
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
      const state = states.get(directory) ?? open(directory)
      const { selected } = state
      return view.Memo("panel", `${directory}:${version}`, () =>
        ui.col({ w: "full", h: "full", fill: "bg-base" }, [
          header(view, {
            repo: state.repo,
            loading: (selected?.detail ?? state.list).tag === "loading",
            onRefresh: () => {
              if (selected) loadDetail(directory, state, selected.number)
              else loadList(directory, state, true)
              changed.Fire()
            },
            onOpen: openUrl,
          }),
          ...(selected ? detailView(view, state, selected.detail) : listView(view, directory, state, version)),
        ]),
      )
    },
  })
})
