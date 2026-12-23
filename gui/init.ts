import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import type { PullRequestDetail, PullRequestDiff, PullRequestFilter, PullRequestList, RepoInfo } from "../src/types"
import { isWebUrl, pullRequestNote, reviewPrompt } from "./format"
import type { DetailTab } from "./views"
import {
  commentsTab,
  diffTab,
  filterBar,
  header,
  message,
  overviewTab,
  pullRequestHeader,
  pullRequestList,
} from "./views"

type Load<T> = { tag: "loading" } | { tag: "ready"; value: T } | { tag: "error"; message: string }

type Selected = {
  number: number
  tab: DetailTab
  detail: Load<PullRequestDetail>
  /** Loaded when the Diff tab is first opened. */
  diff?: Load<{ document: DiffDocument; omittedFiles: number }>
}

type DirectoryState = {
  /** Kept while the list reloads, so the header stays in place. */
  repo?: RepoInfo
  filter: PullRequestFilter
  list: Load<PullRequestList>
  /** The open pull request. Without one, the panel shows the list. */
  selected?: Selected
}

/**
 * The raw body of an RPC call: `{ output }` on success, or `{ type, message }` for an RPC error.
 * Transport failures have no body and only set `res.error`.
 */
type RpcBody<T> = { output?: T; type?: string; message?: string }

// The server allows 25 seconds per command and runs up to three in a row.
const RPC_TIMEOUT_SECONDS = 90

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Layout = ctx.GetService("Layout")
  const Composer = ctx.GetService("Composer")
  const System = ctx.GetService("System")
  const Toast = ctx.GetService("Toast")
  const Diff = ctx.GetService("Diff")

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

  /** Leaves the open pull request and frees its diff. */
  function closeDetail(state: DirectoryState) {
    if (state.selected?.diff?.tag === "ready") state.selected.diff.value.document.Close()
    state.selected = undefined
  }

  function loadDiff(directory: string, state: DirectoryState, selected: Selected) {
    selected.diff = { tag: "loading" }
    task.spawn(async () => {
      const result = await call<PullRequestDiff>(directory, "getPullRequestDiff", { number: selected.number })
      if (state.selected !== selected) return
      try {
        selected.diff =
          result.tag === "ready"
            ? {
                tag: "ready",
                value: { document: Diff.FromPatch(result.value.patch), omittedFiles: result.value.omittedFiles },
              }
            : result
      } catch (error) {
        selected.diff = { tag: "error", message: `Could not show this diff. ${error}` }
      }
      changed.Fire()
    })
  }

  function loadDetail(directory: string, state: DirectoryState, number: number, tab: DetailTab = "overview") {
    closeDetail(state)
    const selected: Selected = { number, tab, detail: { tag: "loading" } }
    state.selected = selected
    if (tab === "diff") loadDiff(directory, state, selected)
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
      const { selected } = state
      if (selected?.detail.tag === "error" || selected?.diff?.tag === "error")
        loadDetail(directory, state, selected.number, selected.tab)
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
      list.tag === "ready" && list.value.hasMore ? message(`Showing the newest ${list.value.items.length}.`) : null,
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

  function tabView(view: View, selected: Selected, pr: PullRequestDetail, version: number): (UiNode | null)[] {
    if (selected.tab === "overview") return [overviewTab(view, pr, openUrl)]
    if (selected.tab === "comments") return [commentsTab(view, pr.comments, version, openUrl)]
    const { diff } = selected
    if (diff?.tag === "ready") return diffTab(diff.value.document, diff.value.omittedFiles)
    return [message(diff?.tag === "error" ? diff.message : "Loading diff…")]
  }

  function detailView(
    view: View,
    directory: string,
    state: DirectoryState,
    selected: Selected,
    version: number,
  ): (UiNode | null)[] {
    const { repo } = state
    const { detail } = selected
    return [
      ui.row({ w: "full", px: 16, pb: 8 }, [
        ui.button({
          text: "Back",
          icon: "arrow-left",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => {
            closeDetail(state)
            changed.Fire()
          }),
        }),
      ]),
      detail.tag === "loading" ? message("Loading pull request…") : null,
      detail.tag === "error" ? message(detail.message) : null,
      ...(detail.tag === "ready" && repo
        ? [
            pullRequestHeader(view, detail.value, {
              tab: selected.tab,
              onTab: (tab) => {
                selected.tab = tab
                if (tab === "diff" && !selected.diff) loadDiff(directory, state, selected)
                changed.Fire()
              },
              onAttach: () => attach(repo, detail.value),
              onReview: () => attach(repo, detail.value, reviewPrompt(repo, detail.value)),
              onOpen: openUrl,
            }),
            ...tabView(view, selected, detail.value, version),
          ]
        : []),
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
            loading: selected
              ? selected.detail.tag === "loading" || selected.diff?.tag === "loading"
              : state.list.tag === "loading",
            onRefresh: () => {
              if (selected) loadDetail(directory, state, selected.number, selected.tab)
              else loadList(directory, state, true)
              changed.Fire()
            },
            onOpen: openUrl,
          }),
          ...(selected ? detailView(view, directory, state, selected, version) : listView(view, directory, state, version)),
        ]),
      )
    },
  })
})
