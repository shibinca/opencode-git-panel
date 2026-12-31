import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import type {
  BranchList,
  BranchPullRequest,
  BranchStart,
  BranchStatus,
  DeletableBranches,
  DeleteResult,
  IssueAction,
  IssueDetail,
  IssueFilter,
  IssueList,
  MergeMethod,
  PullRequestDetail,
  PullRequestDiff,
  PullRequestFilter,
  PullRequestList,
  RepoInfo,
  StatusAction,
} from "../src/types"
import type { ActionChoices, DetailTab, ItemLink, PullRequestAction, Section } from "./format"
import { actionChoices, conflictPrompt, deleteReport, excerpt, isBranchOf, isInFolder, isInRepo, issueNote, isWebUrl, parseItemUrl, pullRequestNote } from "./format"
import {
  ACTION_MENU,
  BRANCH_MENU,
  CREATE_MENU,
  ISSUE_ACTION_LABELS,
  ISSUE_FILTERS,
  MERGE_LABELS,
  PULL_REQUEST_FILTERS,
  STATUS_LABELS,
  branchShortcut,
  conversation,
  createShortcut,
  deletionDialog,
  diffTab,
  filterBar,
  header,
  issueHeader,
  issueList,
  message,
  pullRequestHeader,
  pullRequestList,
  pullRequestSummary,
  searchField,
  sectionTabs,
} from "./views"
import type { DeletionView } from "./views"

type Load<T> = { tag: "loading" } | { tag: "ready"; value: T } | { tag: "error"; message: string }

type Selected = {
  number: number
  tab: DetailTab
  detail: Load<PullRequestDetail>
  /** Loaded when the Diff tab is first opened. */
  diff?: Load<{ document: DiffDocument; omittedFiles: number }>
  /** Set for a moment to scroll down to the comment box. */
  showComments?: boolean
  /** The user's comment that is open in the comment box. Without one, the box holds a new comment. */
  editing?: number
  /** Counts fetches of the detail, so an older one can't replace a newer one. */
  fetches?: number
}

type SelectedIssue = Pick<Selected, "number" | "showComments" | "editing" | "fetches"> & { detail: Load<IssueDetail> }

type ListLoad = { time: number; pending: boolean }

type DirectoryState = {
  /** Kept while the list reloads, so the header stays in place. */
  repo?: RepoInfo
  section: Section
  filter: PullRequestFilter
  search: string
  list: Load<PullRequestList>
  /** The latest load of the list. An older one drops its result. */
  listLoad?: ListLoad
  /** The current branch's open pull request. Loaded beside the list, as it takes longer. */
  branchPullRequest?: BranchPullRequest
  /** The current branch, when it has commits but no open pull request. */
  createFrom?: string
  /** That branch is being pushed, before GitHub's page opens. */
  pushing?: boolean
  /** The branch whose page was opened on GitHub, as the user may be creating its pull request there. */
  awaitingPullRequest?: string
  /** The latest lookup of the branch's pull request. An older one drops its result. */
  branchLoad?: object
  /** How the current branch compares with its remote branch. */
  branchStatus?: BranchStatus
  /** The latest fetch of it. An older one drops its result. */
  statusLoad?: object
  /** The open pull request. Without one, the panel shows the list. */
  selected?: Selected
  /** The merge method the user picked. Without one, their GitHub default is used. */
  mergeMethod?: MergeMethod
  issueFilter: IssueFilter
  issueSearch: string
  /** Loaded when the Issues section is first opened. */
  issues?: Load<IssueList>
  issuesLoad?: ListLoad
  /** The open issue. Only set in the Issues section. */
  selectedIssue?: SelectedIssue
}

/** What the dialog for deleting branches shows. Opening it again starts a new one, so an older load or deletion can't change it. */
type Deletion = { directory: string; view: DeletionView }

/**
 * The raw body of an RPC call: `{ output }` on success, or `{ type, message }` for an RPC error.
 * Transport failures have no body and only set `res.error`.
 */
type RpcBody<T> = { output?: T; type?: string; message?: string }

/** How a reload ended. "failed" was already reported, and "skipped" means the item is no longer open or a newer reload took over. */
type Reload = "ready" | "failed" | "skipped"

/** Coming back to a list older than this reloads it. */
const STALE_MS = 30_000

// The server allows 25 seconds per command and runs up to three in a row.
const RPC_TIMEOUT_SECONDS = 90

// A push first runs the user's own hooks, and the server gives it 5 minutes.
const PUSH_TIMEOUT_SECONDS = 6 * 60

const MAX_BLOCKING_FILES = 10
// Menu items. A branch name can't contain a colon.
const NEW_FROM_CURRENT = "new:current"
const NEW_FROM_LATEST = "new:latest"
const DELETE_BRANCHES = "delete:choose"

const DELETE_DIALOG = "delete-branches"

const STATUS_ACTIONS: StatusAction[] = ["ready", "draft", "close", "reopen"]

/** What to say after a status change. */
const STATUS_DONE: Record<StatusAction, (item: string) => string> = {
  ready: (item) => `Marked ${item} as ready for review`,
  draft: (item) => `Converted ${item} to a draft`,
  close: (item) => `Closed ${item}`,
  reopen: (item) => `Reopened ${item}`,
}

const ISSUE_ACTIONS: IssueAction[] = ["close", "close-not-planned", "reopen"]

const ISSUE_DONE: Record<IssueAction, (item: string) => string> = {
  close: (item) => `Closed ${item}`,
  "close-not-planned": (item) => `Closed ${item} as not planned`,
  reopen: (item) => `Reopened ${item}`,
}

/** Says that a list is cut short. Filtering a search can leave nothing to show, and then the list says so itself. */
function moreMessage({ items, hasMore }: PullRequestList | IssueList, search: string): UiNode | null {
  if (!hasMore || !items.length) return null
  return message(
    search
      ? `Showing the first ${items.length} matches. Narrow the search to find others.`
      : `Showing the newest ${items.length}. Search to find others.`,
  )
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Layout = ctx.GetService("Layout")
  const Composer = ctx.GetService("Composer")
  const System = ctx.GetService("System")
  const Toast = ctx.GetService("Toast")
  const Dialog = ctx.GetService("Dialog")
  const Menu = ctx.GetService("Menu")
  const Diff = ctx.GetService("Diff")

  const changed = ctx.CreateSignal()
  const states = new Map<string, DirectoryState>()
  /** Repositories looked up for a link, in folders where the panel wasn't opened yet. */
  const lookedUpRepos = new Map<string, RepoInfo>()
  /** Counts clicks on links from the chat, so a slow lookup can't replace what a later click opened. */
  let linkClicks = 0
  /** The latest of those clicks that opened in the panel. */
  let shownClick = 0
  /** Every prompt line the panel has added to a composer. */
  const suggestedPrompts = new Set<string>()

  /** The comment box. It holds one draft at a time; `drafts` keeps the others. */
  const commentEditor = ctx.CreateEditor()
  const drafts = new Map<string, string>()
  let activeDraft = ""
  /** Drafts, comments, merges and status changes on their way to GitHub. */
  const posting = new Set<string>()
  /** Folders where the branches are being read, switched, pulled, pushed or deleted. */
  const switching = new Set<string>()
  let deletion: Deletion | undefined

  async function call<T>(directory: string, method: string, input: object, timeout = RPC_TIMEOUT_SECONDS): Promise<Load<T>> {
    const send = () =>
      Server.RpcAsync<RpcBody<T>>("git-panel", method, input, { directory, timeout })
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

  /** It is only a shortcut, so when the lookup fails there is none. */
  function loadBranchPullRequest(directory: string, state: DirectoryState) {
    const load = {}
    state.branchLoad = load
    task.spawn(async () => {
      const result = await call<{ pullRequest?: BranchPullRequest; createFrom?: string }>(directory, "getBranchPullRequest", {})
      if (state.branchLoad !== load) return
      const { pullRequest, createFrom } = result.tag === "ready" ? result.value : {}
      state.branchPullRequest = pullRequest
      state.createFrom = createFrom
      // It was created, or the branch changed, also outside the panel.
      if (result.tag === "ready" && createFrom !== state.awaitingPullRequest) state.awaitingPullRequest = undefined
      changed.Fire()
    })
  }

  /**
   * Fetches the current branch, to see if there are commits to pull. When that fails there is just no button.
   * With `remotes`, then also fetches the other branches, for the next time the list of branches opens.
   */
  function loadBranchStatus(directory: string, state: DirectoryState, { remotes = false } = {}) {
    const load = {}
    state.statusLoad = load
    task.spawn(async () => {
      const result = await call<BranchStatus>(directory, "fetchBranch", {})
      if (state.statusLoad === load) {
        state.branchStatus = result.tag === "ready" ? result.value : undefined
        changed.Fire()
      }
      // One after the other, as two fetches can't update the same branch at once.
      if (remotes) await call(directory, "fetchRemoteBranches", {})
    })
  }

  /** A quiet load keeps the current list on screen until the new one arrives, and also if it fails. */
  function loadList(directory: string, state: DirectoryState, { force = false, quiet = false } = {}) {
    const load: ListLoad = { time: Date.now(), pending: true }
    state.listLoad = load
    if (!quiet) state.list = { tag: "loading" }
    loadBranchPullRequest(directory, state)
    task.spawn(async () => {
      const list = await call<PullRequestList>(directory, "listPullRequests", { state: state.filter, search: state.search, force })
      if (state.listLoad !== load) return
      load.pending = false
      // Try again on the next visit.
      if (list.tag === "error") load.time = 0
      if (quiet && list.tag === "error") Toast.Error("Could not update the list", list.message)
      else state.list = list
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

  /** Fetches an item's detail. When a reload fails, what is already on screen stays. */
  async function fetchInto<T>(
    directory: string,
    method: string,
    selected: { number: number; detail: Load<T>; fetches?: number },
    isOpen: () => boolean,
  ): Promise<Reload> {
    const fetch = (selected.fetches ?? 0) + 1
    selected.fetches = fetch
    const result = await call<{ detail: T }>(directory, method, { number: selected.number })
    if (!isOpen() || selected.fetches !== fetch) return "skipped"
    if (result.tag !== "ready" && selected.detail.tag === "ready") {
      Toast.Error("Your change was saved, but the page could not reload", "Click Refresh to see it.")
      return "failed"
    }
    selected.detail = result.tag === "ready" ? { tag: "ready", value: result.value.detail } : result
    changed.Fire()
    return result.tag === "ready" ? "ready" : "skipped"
  }

  function fetchDetail(directory: string, state: DirectoryState, selected: Selected) {
    return fetchInto<PullRequestDetail>(directory, "getPullRequest", selected, () => state.selected === selected)
  }

  function loadDetail(directory: string, state: DirectoryState, number: number, tab: DetailTab = "conversation") {
    closeDetail(state)
    const selected: Selected = { number, tab, detail: { tag: "loading" } }
    state.selected = selected
    if (tab === "diff") loadDiff(directory, state, selected)
    task.spawn(() => fetchDetail(directory, state, selected))
  }

  function loadIssues(directory: string, state: DirectoryState, { force = false, quiet = false } = {}) {
    const load: ListLoad = { time: Date.now(), pending: true }
    state.issuesLoad = load
    if (!quiet) state.issues = { tag: "loading" }
    task.spawn(async () => {
      const issues = await call<IssueList>(directory, "listIssues", { state: state.issueFilter, search: state.issueSearch, force })
      if (state.issuesLoad !== load) return
      load.pending = false
      if (issues.tag === "error") load.time = 0
      if (quiet && issues.tag === "error") Toast.Error("Could not update the list", issues.message)
      else state.issues = issues
      if (issues.tag === "ready") state.repo = issues.value.repo
      changed.Fire()
    })
  }

  function fetchIssue(directory: string, state: DirectoryState, selected: SelectedIssue) {
    return fetchInto<IssueDetail>(directory, "getIssue", selected, () => state.selectedIssue === selected)
  }

  function loadIssue(directory: string, state: DirectoryState, number: number) {
    const selected: SelectedIssue = { number, detail: { tag: "loading" } }
    state.selectedIssue = selected
    task.spawn(async () => {
      await fetchIssue(directory, state, selected)
      if (state.selectedIssue !== selected || selected.detail.tag !== "ready") return
      // An issue link can have the number of a pull request. GitHub then returns the pull request.
      const item = parseItemUrl(selected.detail.value.url)
      if (item?.section === "pull-requests") showItem(directory, state, item)
    })
  }

  /** Opens a pull request or issue in place of what the panel shows. */
  function showItem(directory: string, state: DirectoryState, { section, number, tab }: ItemLink) {
    closeDetail(state)
    state.selectedIssue = undefined
    state.section = section
    if (section === "issues") loadIssue(directory, state, number)
    else loadDetail(directory, state, number, tab)
    changed.Fire()
  }

  /** Brings the list up to date when the user comes back to it. */
  function revisitList(directory: string, state: DirectoryState) {
    const isIssues = state.section === "issues"
    const list = isIssues ? state.issues : state.list
    const load = isIssues ? state.issuesLoad : state.listLoad
    if (load?.pending) return
    const quiet = list?.tag === "ready"
    if (quiet && load && Date.now() - load.time < STALE_MS) return
    if (isIssues) loadIssues(directory, state, { quiet })
    else loadList(directory, state, { quiet })
  }

  function setSearch(directory: string, state: DirectoryState, section: Section, text: string) {
    const search = text.trim()
    if (section === "issues") {
      state.issueSearch = search
      loadIssues(directory, state)
    } else {
      state.search = search
      loadList(directory, state)
    }
    changed.Fire()
  }

  /** The search box. It is shared, so it shows the search of the list on screen. */
  const searchEditor = ctx.CreateEditor()
  let searchTarget: { directory: string; state: DirectoryState; section: Section } | undefined

  function showSearch(directory: string, state: DirectoryState) {
    const { section } = state
    if (searchTarget?.state === state && searchTarget.section === section) return
    searchTarget = { directory, state, section }
    searchEditor.SetText(section === "issues" ? state.issueSearch : state.search)
  }

  // Emptying the box brings the whole list back without pressing Enter.
  searchEditor.Changed.Connect(() => {
    if (!searchTarget || searchEditor.Text()) return
    const { directory, state, section } = searchTarget
    if (section === "issues" ? state.issueSearch : state.search) setSearch(directory, state, section, "")
  })

  /** Starts the state of a folder, with the list of open pull requests if it was just fetched. */
  function open(directory: string, list?: PullRequestList): DirectoryState {
    const state: DirectoryState = {
      repo: list?.repo,
      section: "pull-requests",
      filter: "open",
      search: "",
      list: list ? { tag: "ready", value: list } : { tag: "loading" },
      listLoad: list && { time: Date.now(), pending: false },
      issueFilter: "open",
      issueSearch: "",
    }
    states.set(directory, state)
    loadBranchStatus(directory, state, { remotes: true })
    if (list) loadBranchPullRequest(directory, state)
    else loadList(directory, state)
    return state
  }

  // Retry what failed while the server was unreachable.
  Server.Connected.Connect((connected) => {
    if (!connected) return
    states.forEach((state, directory) => {
      if (state.list.tag === "error") loadList(directory, state)
      if (state.issues?.tag === "error") loadIssues(directory, state)
      const { selected, selectedIssue } = state
      if (selectedIssue?.detail.tag === "error") loadIssue(directory, state, selectedIssue.number)
      if (selected?.detail.tag === "error" || selected?.diff?.tag === "error")
        loadDetail(directory, state, selected.number, selected.tab)
    })
    changed.Fire()
  })

  // Back from the browser, where the user may have created the pull request.
  ctx.FocusChanged.Connect((focused) => {
    if (!focused) return
    states.forEach((state, directory) => {
      if (state.awaitingPullRequest) loadList(directory, state, { quiet: state.list.tag === "ready" })
    })
  })

  // Another session may have changed the branch or its pull request. Behind an open item, the list waits until the user goes back.
  Sessions.RoutedChanged.Connect((session) => {
    const state = session && states.get(session.directory)
    if (!state || state.selected || state.selectedIssue || Layout.PanelState("main", session.id) === "closed") return
    revisitList(session.directory, state)
    changed.Fire()
  })

  function openUrl(url: string) {
    if (isWebUrl(url)) System.OpenExternal(url)
    else Toast.Info("Only web links can be opened")
  }

  function knownRepo(directory: string): RepoInfo | undefined {
    return states.get(directory)?.repo ?? lookedUpRepos.get(directory)
  }

  /** Asks GitHub for the folder's repository and remembers it. */
  async function lookUpRepo(directory: string): Promise<PullRequestList | undefined> {
    const result = await call<PullRequestList>(directory, "listPullRequests", { state: "open" })
    if (result.tag !== "ready") return
    lookedUpRepos.set(directory, result.value.repo)
    return result.value
  }

  /** Opens a link from the chat in the panel, or in the browser if it belongs to another repository. */
  async function openItemLink(session: { id: string; directory: string }, link: ItemLink, href: string) {
    const { id: sessionId, directory } = session
    const click = ++linkClicks
    let repo = knownRepo(directory)
    let list: PullRequestList | undefined
    if (!repo) {
      const remotes = await call<{ names: string[] }>(directory, "getRemotes", {})
      // When this fails, such as outside a Git repository, the full lookup would fail too.
      const names = remotes.tag === "ready" ? remotes.value.names : []
      if (!names.includes(link.nameWithOwner.toLowerCase())) {
        openUrl(href)
        // The repository can still match, such as after a rename on GitHub. Look it up for the next link.
        if (names.length) await lookUpRepo(directory)
        return
      }
      Toast.Info("Opening link…")
      list = await lookUpRepo(directory)
      repo = list?.repo
    }
    if (!repo || !isInRepo(link, repo)) return openUrl(href)
    if (click < shownClick) return
    shownClick = click
    const state = states.get(directory) ?? open(directory, list)
    state.repo ??= repo
    showItem(directory, state, link)
    Layout.OpenPanel("main", { sessionId })
  }

  /** Attaches a note and suggests a prompt. The user edits and sends it. */
  function attach(note: { title: string; text: string; href: string }, prompt: string) {
    if (!Composer.AttachNote(note)) {
      Toast.Error("Could not attach the note", "Open a session with a composer first.")
      return
    }
    suggestPrompt(prompt)
  }

  /** Adds a prompt to an empty composer or below our own lines, never to what the user wrote. Returns whether it is there. */
  function suggestPrompt(prompt: string): boolean {
    const lines = Composer.Text().split("\n").map((line) => line.trim()).filter(Boolean)
    const canAdd = lines.every((line) => suggestedPrompts.has(line))
    if (canAdd && !lines.includes(prompt)) {
      Composer.SetText([...lines, prompt].join("\n"))
      suggestedPrompts.add(prompt)
    }
    Composer.Focus()
    return canAdd
  }

  /** Shows the folder as busy while a branch command runs. */
  async function branchCall<T>(directory: string, method: string, input: object, timeout?: number): Promise<Load<T>> {
    switching.add(directory)
    changed.Fire()
    const result = await call<T>(directory, method, input, timeout)
    switching.delete(directory)
    changed.Fire()
    return result
  }

  async function chooseBranch(directory: string, state: DirectoryState) {
    if (switching.has(directory)) return
    if (isAgentActive(directory, state.branchStatus?.root ?? directory, "Can't switch branches now")) return
    const list = await branchCall<BranchList>(directory, "listBranches", {})
    if (list.tag === "error") Toast.Error("Could not list the branches", list.message)
    if (list.tag !== "ready") return
    const { root, branches, current, hasMore, hasMoreRemote } = list.value
    // A branch name can't contain a colon, so these can't be mistaken for a local branch.
    const remoteBranches = list.value.remoteBranches.map((item) => ({ ...item, id: `remote:${item.remote}/${item.branch}` }))
    const { repo } = state
    const latest: BranchStart | undefined =
      repo?.defaultBranch && repo.defaultBranch !== current ? { from: "latest", repository: repo.nameWithOwner, branch: repo.defaultBranch } : undefined
    if (isAgentActive(directory, root, "Can't switch branches now")) return
    const picked = await Menu.OpenAsync({
      anchorKey: BRANCH_MENU,
      align: "end",
      label: "Switch branch",
      items: [
        ...branches.map((branch) => ({ id: branch, title: branch, checked: branch === current })),
        ...(branches.length ? [] : [{ title: "No local branches", enabled: false }]),
        ...(hasMore ? [{ title: `Only ${branches.length} branches are shown`, enabled: false }] : []),
        ...(remoteBranches.length
          ? [
              { kind: "separator" } as const,
              {
                title: "Remote branches",
                // Desktop doesn't draw the icon of an item with a submenu yet (contract 1.22).
                icon: "branch" as const,
                children: [
                  ...remoteBranches.map(({ id, remote, branch }) => ({ id, title: `${remote}/${branch}` })),
                  ...(hasMoreRemote ? [{ title: `Only ${remoteBranches.length} branches are shown`, enabled: false }] : []),
                ],
              },
            ]
          : []),
        { kind: "separator" },
        { id: NEW_FROM_CURRENT, icon: "plus", title: `New branch from ${current ?? "current commit"}…` },
        // On the default branch, Pull already gets the latest commits.
        ...(latest ? [{ id: NEW_FROM_LATEST, icon: "plus", title: `New branch from latest ${latest.branch}…` }] : []),
        ...(branches.some((branch) => branch !== current && branch !== repo?.defaultBranch) ? [{ kind: "separator" } as const, { id: DELETE_BRANCHES, icon: "trash", title: "Choose branches to delete…" }] : []),
      ],
    })
    if (picked === DELETE_BRANCHES) return openDeletion(directory)
    if (picked === NEW_FROM_CURRENT) return createBranch(directory, state, root, current ?? "the current commit", { from: "current", ...(current ? { branch: current } : {}) })
    if (picked === NEW_FROM_LATEST && latest) return createBranch(directory, state, root, `the latest ${latest.branch}`, latest)
    const remoteBranch = remoteBranches.find(({ id }) => id === picked)
    if (remoteBranch) await switchBranch(directory, state, root, remoteBranch.branch, remoteBranch.remote)
    else if (picked && picked !== current && branches.includes(picked)) await switchBranch(directory, state, root, picked)
  }

  /** Opens right away and loads inside, as it has to ask GitHub which branches were merged. */
  function openDeletion(directory: string) {
    const opened: Deletion = { directory, view: { tag: "loading" } }
    deletion = opened
    Dialog.Open(DELETE_DIALOG)
    changed.Fire()
    task.spawn(async () => {
      const list = await call<DeletableBranches>(directory, "listDeletableBranches", {})
      // Don't tick the ones without commits of their own, as one may have just been created to start on.
      if (list.tag === "ready")
        opened.view = {
          tag: "ready",
          ...list.value,
          selected: new Set(list.value.branches.filter(({ pullRequest }) => pullRequest).map(({ branch }) => branch)),
          deleting: false,
        }
      else if (list.tag === "error") opened.view = list
      changed.Fire()
    })
  }

  /** The list with its ticks and the button is the confirmation. */
  async function deleteSelected(opened: Deletion) {
    const { directory, view } = opened
    if (view.tag !== "ready" || view.deleting || !view.selected.size) return
    // A pull can start just before the dialog opens.
    if (switching.has(directory)) return void Toast.Info("Another branch command is still running", "Try again in a moment.")
    view.deleting = true
    const branches = view.branches.filter(({ branch }) => view.selected.has(branch)).map(({ branch, commit }) => ({ branch, commit }))
    const result = await branchCall<DeleteResult>(directory, "deleteBranches", { branches })
    if (result.tag === "loading") return
    const report =
      result.tag === "ready"
        ? deleteReport(result.value)
        : { title: "Could not delete the branches", body: `${result.message}\n\nOpen this again to see which ones are left.` }
    opened.view = { tag: "done", ...report }
    changed.Fire()
    // The user closed the dialog meanwhile, but still needs the commits to restore a branch.
    if (deletion !== opened || !Dialog.IsOpen(DELETE_DIALOG)) Toast.Show({ title: report.title, description: report.body, persistent: true })
  }

  /** Whether an agent works in this folder, as its files would change underneath it. Says so if there is one. */
  function isAgentActive(directory: string, root: string, failure: string): boolean {
    const active = Sessions.List().find(
      (session) =>
        (session.busy || session.status === "waiting-permission" || session.status === "waiting-question") &&
        (session.directory === directory || isInFolder(session.directory, root)),
    )
    if (active) Toast.Error(failure, `“${active.title}” is still working or waiting for an answer in this repository.`)
    return active !== undefined
  }

  /** With `remote`, creates the local branch from the remote's one. */
  async function switchBranch(directory: string, state: DirectoryState, root: string, branch: string, remote?: string) {
    // A pull can start while the list of branches is open.
    if (switching.has(directory) || isAgentActive(directory, root, "Can't switch branches now")) return
    const result = await branchCall<{ blockedBy: string[] }>(directory, "switchBranch", remote ? { branch, remote } : { branch })
    if (result.tag === "error") Toast.Error(`Could not switch to ${branch}`, result.message)
    if (result.tag !== "ready") return
    const { blockedBy } = result.value
    if (blockedBy.length)
      return offerHelp(`Can't switch to ${branch} yet`, blockedBy, `Commit or stash my changes so I can switch to \`${branch}\`.`)
    showSwitched(directory, state, branch)
  }

  /** Asks for a name, then creates a branch there and switches to it. Asks again, with the reason, when that fails. */
  async function createBranch(directory: string, state: DirectoryState, root: string, origin: string, start: BranchStart) {
    let name = ""
    let problem = ""
    while (true) {
      const entered = await Dialog.PromptAsync({
        title: "New branch",
        body: problem || `Starts from ${origin}. Your uncommitted changes come along.`,
        initial: name,
        placeholder: "my-new-branch",
        confirmLabel: "Create branch",
      })
      // Cancelled. Without a name it is an empty text instead.
      if (typeof entered !== "string") return
      name = entered.trim()
      if (!name) {
        problem = "Enter a name for the new branch."
        continue
      }
      // Another branch command or a session can start while the dialog is open.
      if (switching.has(directory) || isAgentActive(directory, root, "Can't create a branch now")) return
      const result = await branchCall<{ blockedBy: string[] }>(directory, "createBranch", { name, start })
      if (result.tag === "ready") {
        const { blockedBy } = result.value
        if (!blockedBy.length) return showSwitched(directory, state, name)
        return offerHelp(`Can't create ${name} yet`, blockedBy, `Commit or stash my changes so I can create \`${name}\` from ${origin}.`)
      }
      if (result.tag !== "error") return
      problem = result.message
    }
  }

  function showSwitched(directory: string, state: DirectoryState, branch: string) {
    state.branchStatus = undefined
    loadBranchStatus(directory, state)
    if (state.repo) state.repo = { ...state.repo, currentBranch: branch }
    // Also replaces a load that may have read the old branch.
    loadList(directory, state, { quiet: state.list.tag === "ready" })
    if (state.issuesLoad?.pending) loadIssues(directory, state, { quiet: state.issues?.tag === "ready" })
    changed.Fire()
  }

  async function pullBranch(directory: string, state: DirectoryState) {
    const { branchStatus } = state
    if (!branchStatus?.branch || switching.has(directory)) return
    const { root, branch, behind } = branchStatus
    if (isAgentActive(directory, root, "Can't pull now")) return
    const result = await branchCall<{ blockedBy: string[] }>(directory, "pullBranch", { branch })
    if (result.tag === "error") Toast.Error(`Could not pull ${branch}`, result.message)
    if (result.tag !== "ready") return
    const { blockedBy } = result.value
    if (blockedBy.length) return offerHelp(`Can't pull ${branch} yet`, blockedBy, `Commit or stash my changes so I can pull \`${branch}\`.`)
    state.branchStatus = undefined
    // Also replaces a fetch that may have read the old commits.
    loadBranchStatus(directory, state)
    changed.Fire()
    Toast.Success(`Pulled ${behind} new ${behind === 1 ? "commit" : "commits"} into ${branch}`)
  }

  /** OpenCode or GitHub's own page creates the pull request, so the panel needs no form. */
  async function chooseCreate(directory: string, state: DirectoryState, repo: RepoInfo, branch: string) {
    const picked = await Menu.OpenAsync({
      anchorKey: CREATE_MENU,
      label: "Create pull request",
      items: [
        { id: "opencode", title: "Create with OpenCode" },
        { id: "github", title: "Push and create on GitHub" },
      ],
    })
    if (picked === "opencode")
      askOpenCode(
        `Commit any changes on \`${branch}\`, push it and create a pull request into \`${repo.defaultBranch}\` of ${repo.nameWithOwner}. Show me the title and description before creating it.`,
      )
    if (picked === "github") await pushAndCreate(directory, state, branch)
  }

  /** Asks first when there are uncommitted files, as they won't be in the pull request. */
  async function pushAndCreate(directory: string, state: DirectoryState, branch: string, skipUncommitted = false) {
    if (switching.has(directory) || isAgentActive(directory, state.branchStatus?.root ?? directory, "Can't push now")) return
    state.pushing = true
    const result = await branchCall<{ url?: string; uncommittedFiles: number }>(directory, "pushBranch", { branch, skipUncommitted }, PUSH_TIMEOUT_SECONDS)
    state.pushing = false
    changed.Fire()
    if (result.tag === "error") Toast.Error(`Could not push ${branch}`, result.message)
    if (result.tag !== "ready") return
    const { url, uncommittedFiles } = result.value
    if (!url) {
      const isOne = uncommittedFiles === 1
      const confirmed = await Dialog.ConfirmAsync({
        title: isOne ? "1 file isn't committed" : `${uncommittedFiles} files aren't committed`,
        body: `${isOne ? "It" : "They"} won't be in the pull request. To include ${isOne ? "it" : "them"}, commit first, or choose Create with OpenCode instead.`,
        confirmLabel: "Push anyway",
      })
      if (confirmed) await pushAndCreate(directory, state, branch, true)
      return
    }
    state.awaitingPullRequest = branch
    openUrl(url)
    loadBranchStatus(directory, state)
  }

  /** Says which changes are in the way. OpenCode can help, but the user edits and sends the prompt. */
  async function offerHelp(title: string, files: string[], prompt: string) {
    const hidden = files.length - MAX_BLOCKING_FILES
    const names = [...files.slice(0, MAX_BLOCKING_FILES), ...(hidden > 0 ? [`and ${hidden} more`] : [])]
    const confirmed = await Dialog.ConfirmAsync({
      title,
      body: `These files have changes that would be overwritten:\n\n${names.join("\n")}\n\nCommit or stash them first.`,
      confirmLabel: "Ask OpenCode",
    })
    if (confirmed) askOpenCode(prompt)
  }

  /** Adds a prompt to the composer, or says why it can't. The user edits and sends it. */
  function askOpenCode(prompt: string) {
    if (!Composer.Active()) Toast.Error("Could not add the prompt", "Open a session with a composer first.")
    else if (!suggestPrompt(prompt))
      Toast.Info("The composer already has text", "Send or clear it, then try again.")
  }

  function attachPullRequest(repo: RepoInfo, pr: PullRequestDetail) {
    attach(
      { title: `PR #${pr.number}: ${pr.title}`, text: pullRequestNote(repo, pr), href: pr.url },
      `Review pull request #${pr.number} for bugs, risky changes and missing tests.`,
    )
  }

  function attachIssue(repo: RepoInfo, issue: IssueDetail) {
    attach(
      { title: `Issue #${issue.number}: ${issue.title}`, text: issueNote(repo, issue), href: issue.url },
      `Investigate issue #${issue.number}, find the likely cause and suggest a fix.`,
    )
  }

  /** Each item has a draft for a new comment, and one for every comment being edited. */
  function draftKey(directory: string, number: number, editing?: number): string {
    // Pull requests and issues never share a number.
    return editing ? `${directory}#${number}/${editing}` : `${directory}#${number}`
  }

  /** Puts a draft in the comment box and keeps the previous one. */
  function showDraft(key: string) {
    if (activeDraft === key) return
    drafts.set(activeDraft, commentEditor.Text())
    activeDraft = key
    commentEditor.SetText(drafts.get(key) ?? "")
  }

  /** Ends an edit, if that comment is still open in the box, and brings back the new comment's draft. */
  function closeEdit(directory: string, selected: Selected | SelectedIssue, id: number) {
    const key = draftKey(directory, selected.number, id)
    if (selected.editing === id) selected.editing = undefined
    if (activeDraft === key) showDraft(draftKey(directory, selected.number))
    drafts.delete(key)
  }

  /** Reloads the open item in place, so the page doesn't jump back to the top. */
  async function reload(directory: string, state: DirectoryState, number: number): Promise<Reload> {
    const { selectedIssue, selected } = state
    if (selectedIssue?.number === number) return fetchIssue(directory, state, selectedIssue)
    if (selected?.number === number) return fetchDetail(directory, state, selected)
    return "skipped"
  }

  /** Sends one change to GitHub and reloads the item. A failed change may still have reached GitHub, so it is never retried. */
  async function sendChange(
    directory: string,
    state: DirectoryState,
    change: { number: number; key: string; method: string; input: object; failure: string; onDone: (reload: Reload) => void },
  ) {
    posting.add(change.key)
    changed.Fire()
    const result = await call<object>(directory, change.method, change.input)
    if (result.tag === "ready") {
      // The lists show comment counts and states, so reload them on the next visit.
      if (state.listLoad) state.listLoad.time = 0
      if (state.issuesLoad) state.issuesLoad.time = 0
      change.onDone(await reload(directory, state, change.number))
    } else if (result.tag === "error") {
      // Some messages already say when to refresh.
      const hint = /refresh/i.test(result.message) ? "" : " Refresh before trying again, in case it went through."
      Toast.Error(change.failure, result.message + hint)
    }
    posting.delete(change.key)
    changed.Fire()
  }

  function submitComment(directory: string, state: DirectoryState, selected: Selected | SelectedIssue) {
    const { number, editing } = selected
    const key = draftKey(directory, number, editing)
    // Leading spaces matter in Markdown: four of them start a code block.
    const body = commentEditor.Text().trimEnd()
    if (!body || posting.has(key)) return
    task.spawn(() =>
      sendChange(directory, state, {
        number,
        key,
        method: editing ? "updateComment" : "addComment",
        input: editing ? { id: editing, body } : { number, body },
        failure: editing ? "Could not save the comment" : "Could not post the comment",
        onDone: () => {
          if (editing) return closeEdit(directory, selected, editing)
          drafts.delete(key)
          if (activeDraft === key) commentEditor.SetText("")
        },
      }),
    )
  }

  async function deleteComment(
    directory: string,
    state: DirectoryState,
    selected: Selected | SelectedIssue,
    id: number,
    body: string,
  ) {
    const preview = excerpt(body)
    const confirmed = await Dialog.ConfirmAsync({
      title: "Delete this comment?",
      body: `${preview ? `“${preview}”\n\n` : ""}This can't be undone.`,
      confirmLabel: "Delete",
      destructive: true,
    })
    const key = draftKey(directory, selected.number, id)
    if (!confirmed || posting.has(key)) return
    await sendChange(directory, state, {
      number: selected.number,
      key,
      method: "deleteComment",
      input: { id },
      failure: "Could not delete the comment",
      onDone: () => closeEdit(directory, selected, id),
    })
  }

  function actionKey(directory: string, number: number, action: PullRequestAction | IssueAction): string {
    return `${directory}#${number}/${action}`
  }

  /** The merge or status change of a pull request that is on its way to GitHub. Only one runs at a time. */
  function runningAction(directory: string, number: number): PullRequestAction | undefined {
    return (["merge", ...STATUS_ACTIONS] as const).find((action) => posting.has(actionKey(directory, number, action)))
  }

  function mergeMethod(state: DirectoryState, repo: RepoInfo): MergeMethod | undefined {
    return state.mergeMethod && repo.mergeMethods.includes(state.mergeMethod) ? state.mergeMethod : repo.mergeMethods[0]
  }

  /** Picking a merge method only changes the button. Picking a status change runs it. */
  async function openActionMenu(
    directory: string,
    state: DirectoryState,
    pr: PullRequestDetail,
    { methods, statuses }: ActionChoices,
    current?: MergeMethod,
  ) {
    const picked = await Menu.OpenAsync({
      anchorKey: ACTION_MENU,
      align: "end",
      label: "More actions",
      items: [
        ...methods.map((method) => ({ id: method, title: MERGE_LABELS[method], checked: method === current })),
        ...(methods.length && statuses.length ? [{ kind: "separator" } as const] : []),
        ...statuses.map((action) => ({ id: action, title: STATUS_LABELS[action], danger: action === "close" })),
      ],
    })
    const status = statuses.find((action) => action === picked)
    if (status) return changeStatus(directory, state, pr, status)
    const method = methods.find((method) => method === picked)
    if (!method) return
    state.mergeMethod = method
    changed.Fire()
  }

  async function changeStatus(directory: string, state: DirectoryState, pr: PullRequestDetail, action: StatusAction) {
    const item = `pull request #${pr.number}`
    if (action === "close") {
      const confirmed = await Dialog.ConfirmAsync({
        title: `Close ${item}?`,
        body: `${pr.title}\n\nThis closes it without merging.`,
        confirmLabel: STATUS_LABELS.close,
        destructive: true,
      })
      if (!confirmed) return
    }
    if (runningAction(directory, pr.number)) return
    await sendChange(directory, state, {
      number: pr.number,
      key: actionKey(directory, pr.number, action),
      method: "changePullRequestStatus",
      input: { number: pr.number, action },
      failure: "Could not change the pull request's status",
      onDone: (reload) => {
        loadList(directory, state, { quiet: state.list.tag === "ready" })
        if (reload !== "failed") Toast.Success(STATUS_DONE[action](item))
      },
    })
  }

  /** The status change of an issue that is on its way to GitHub. Only one runs at a time. */
  function runningIssueAction(directory: string, number: number): IssueAction | undefined {
    return ISSUE_ACTIONS.find((action) => posting.has(actionKey(directory, number, action)))
  }

  async function openIssueMenu(directory: string, state: DirectoryState, issue: IssueDetail, actions: IssueAction[]) {
    const picked = await Menu.OpenAsync({
      anchorKey: ACTION_MENU,
      align: "end",
      label: "More actions",
      items: actions.map((action) => ({ id: action, title: ISSUE_ACTION_LABELS[action], danger: action !== "reopen" })),
    })
    const action = actions.find((action) => action === picked)
    if (action) return changeIssueStatus(directory, state, issue, action)
  }

  async function changeIssueStatus(directory: string, state: DirectoryState, issue: IssueDetail, action: IssueAction) {
    const item = `issue #${issue.number}`
    if (action !== "reopen") {
      const confirmed = await Dialog.ConfirmAsync({
        title: `Close ${item}?`,
        body: `${issue.title}\n\nThis closes it as ${action === "close" ? "completed" : "not planned"}.`,
        confirmLabel: ISSUE_ACTION_LABELS[action],
        destructive: true,
      })
      if (!confirmed) return
    }
    if (runningIssueAction(directory, issue.number)) return
    await sendChange(directory, state, {
      number: issue.number,
      key: actionKey(directory, issue.number, action),
      method: "changeIssueStatus",
      input: { number: issue.number, action },
      failure: "Could not change the issue's status",
      onDone: (reload) => {
        loadIssues(directory, state, { quiet: state.issues?.tag === "ready" })
        if (reload !== "failed") Toast.Success(ISSUE_DONE[action](item))
      },
    })
  }

  async function merge(directory: string, state: DirectoryState, pr: PullRequestDetail, method: MergeMethod) {
    const { failed, pending } = pr.checks
    const checks = failed.length || pending ? `\n\nChecks: ${failed.length} failed, ${pending} still running.` : ""
    const confirmed = await Dialog.ConfirmAsync({
      title: `Merge pull request #${pr.number}?`,
      body: `${pr.title}\n\n${MERGE_LABELS[method]} into ${pr.baseRefName}.${checks}`,
      confirmLabel: MERGE_LABELS[method],
    })
    if (!confirmed || runningAction(directory, pr.number)) return
    await sendChange(directory, state, {
      number: pr.number,
      key: actionKey(directory, pr.number, "merge"),
      method: "mergePullRequest",
      input: { number: pr.number, method, headSha: pr.headSha },
      failure: "Could not merge the pull request",
      onDone: (reload) => {
        loadList(directory, state, { quiet: state.list.tag === "ready" })
        if (reload === "failed") return
        // Only a fresh page can tell whether it is merged. The user may also have opened something else.
        const { selected } = state
        const detail = reload === "ready" && selected?.number === pr.number ? selected.detail : undefined
        const accepted = `GitHub accepted the merge of pull request #${pr.number}`
        if (detail?.tag !== "ready") Toast.Info(accepted)
        else if (detail.value.state === "MERGED") Toast.Success(`Merged pull request #${pr.number}`)
        // A merge queue merges later.
        else Toast.Info(accepted, "It is not merged yet. Refresh in a moment.")
      },
    })
  }

  async function scrollToCommentBox(selected: Selected | SelectedIssue) {
    selected.showComments = true
    changed.Fire()
    // The list scrolls when this changes, so reset it for the next click.
    await task.wait(0.2)
    selected.showComments = false
    changed.Fire()
  }

  function conversationView(
    view: View,
    directory: string,
    state: DirectoryState,
    selected: Selected | SelectedIssue,
    item: PullRequestDetail | IssueDetail,
    summary: () => UiNode[],
    version: number,
  ): UiNode {
    const { number, editing } = selected
    return conversation(view, item, {
      summary,
      version,
      editor: commentEditor,
      editing: editing !== undefined,
      posting: posting.has(draftKey(directory, number, editing)),
      isBusy: (id) => posting.has(draftKey(directory, number, id)),
      showComments: selected.showComments ?? false,
      onShowComments: () => scrollToCommentBox(selected),
      onSubmit: () => submitComment(directory, state, selected),
      onCancelEdit: () => {
        if (selected.editing) closeEdit(directory, selected, selected.editing)
        changed.Fire()
      },
      onEdit: async (id, body) => {
        const key = draftKey(directory, number, id)
        // Keep an edit that was already started.
        if (activeDraft !== key && !drafts.has(key)) drafts.set(key, body)
        selected.editing = id
        await scrollToCommentBox(selected)
        // The user may have moved on while the page scrolled.
        const isOpen = state.selectedIssue === selected || (state.selected === selected && state.selected.tab === "conversation")
        if (isOpen && activeDraft === key) commentEditor.Focus()
      },
      onDelete: (id, body) => deleteComment(directory, state, selected, id, body),
      onOpen: openUrl,
    })
  }

  function backButton(view: View, onBack: () => void): UiNode {
    return ui.row({ w: "full", px: 16, pb: 8 }, [
      ui.button({
        text: "Back",
        icon: "arrow-left",
        size: "small",
        variant: "ghost",
        onPress: view.Handler(() => {
          onBack()
          changed.Fire()
        }),
      }),
    ])
  }

  function sections(view: View, directory: string, state: DirectoryState): UiNode {
    return sectionTabs(view, state.section, (section) => {
      state.section = section
      revisitList(directory, state)
      changed.Fire()
    })
  }

  function issuesView(view: View, directory: string, state: DirectoryState, version: number): (UiNode | null)[] {
    const { issues } = state
    if (state.repo && !state.repo.issuesEnabled)
      return [sections(view, directory, state), message("Issues are turned off for this repository.")]
    return [
      sections(view, directory, state),
      searchField(view, searchEditor, "Search issues", (text) => setSearch(directory, state, "issues", text)),
      filterBar(view, ISSUE_FILTERS, state.issueFilter, (filter) => {
        state.issueFilter = filter
        loadIssues(directory, state)
        changed.Fire()
      }),
      issues?.tag === "loading" ? message("Loading issues…") : null,
      issues?.tag === "error" ? message(issues.message) : null,
      issues?.tag === "ready" ? moreMessage(issues.value, state.issueSearch) : null,
      issues?.tag === "ready"
        ? issueList(view, {
            items: issues.value.items,
            filter: state.issueFilter,
            search: state.issueSearch,
            version,
            onSelect: (number) => {
              loadIssue(directory, state, number)
              changed.Fire()
            },
          })
        : null,
    ]
  }

  function issueView(
    view: View,
    directory: string,
    state: DirectoryState,
    selected: SelectedIssue,
    version: number,
  ): (UiNode | null)[] {
    const { repo } = state
    const { detail } = selected
    const [main, ...others] = detail.tag === "ready" ? detail.value.statusActions : []
    return [
      backButton(view, () => {
        state.selectedIssue = undefined
        revisitList(directory, state)
      }),
      detail.tag === "loading" ? message("Loading issue…") : null,
      detail.tag === "error" ? message(detail.message) : null,
      ...(detail.tag === "ready" && repo
        ? [
            issueHeader(view, detail.value, {
              action: main && {
                main,
                hasMenu: others.length > 0,
                running: runningIssueAction(directory, selected.number),
                onMain: () => changeIssueStatus(directory, state, detail.value, main),
                onMenu: () => openIssueMenu(directory, state, detail.value, others),
              },
              onAttach: () => attachIssue(repo, detail.value),
              onOpen: openUrl,
            }),
            conversationView(view, directory, state, selected, detail.value, () => [], version),
          ]
        : []),
    ]
  }

  function listView(view: View, directory: string, state: DirectoryState, version: number): (UiNode | null)[] {
    const { list, repo, branchPullRequest, createFrom } = state
    const onSelect = (number: number) => {
      loadDetail(directory, state, number)
      changed.Fire()
    }
    return [
      sections(view, directory, state),
      searchField(view, searchEditor, "Search pull requests", (text) => setSearch(directory, state, "pull-requests", text)),
      filterBar(view, PULL_REQUEST_FILTERS, state.filter, (filter) => {
        state.filter = filter
        loadList(directory, state)
        changed.Fire()
      }),
      repo && branchPullRequest && isBranchOf(branchPullRequest, repo) ? branchShortcut(view, branchPullRequest, onSelect) : null,
      repo && createFrom && createFrom === repo.currentBranch
        ? createShortcut(view, createFrom, state.pushing ?? false, () => chooseCreate(directory, state, repo, createFrom))
        : null,
      list.tag === "loading" ? message("Loading pull requests…") : null,
      list.tag === "error" ? message(list.message) : null,
      list.tag === "ready" ? moreMessage(list.value, state.search) : null,
      list.tag === "ready"
        ? pullRequestList(view, {
            items: list.value.items,
            filter: state.filter,
            search: state.search,
            version,
            onSelect,
          })
        : null,
    ]
  }

  function tabView(
    view: View,
    directory: string,
    state: DirectoryState,
    selected: Selected,
    pr: PullRequestDetail,
    version: number,
  ): (UiNode | null)[] {
    if (selected.tab === "conversation")
      return [conversationView(view, directory, state, selected, pr, () => pullRequestSummary(view, pr, openUrl), version)]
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
    const method = repo && mergeMethod(state, repo)
    const choices = detail.tag === "ready" && repo ? actionChoices(detail.value, repo.mergeMethods) : undefined
    const main = choices?.main
    const resolvePrompt = detail.tag === "ready" && repo ? conflictPrompt(detail.value, repo, state.branchPullRequest) : undefined
    return [
      backButton(view, () => {
        closeDetail(state)
        revisitList(directory, state)
      }),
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
              action: choices && main && {
                main,
                method,
                hasMenu: choices.methods.length + choices.statuses.length > 0,
                running: runningAction(directory, selected.number),
                onMain: () => {
                  if (main !== "merge") return changeStatus(directory, state, detail.value, main)
                  if (method) return merge(directory, state, detail.value, method)
                },
                onMenu: () => openActionMenu(directory, state, detail.value, choices, method),
              },
              onResolve: resolvePrompt ? () => askOpenCode(resolvePrompt) : undefined,
              onAttach: () => attachPullRequest(repo, detail.value),
              onOpen: openUrl,
            }),
            ...tabView(view, directory, state, selected, detail.value, version),
          ]
        : []),
    ]
  }

  function content(view: View, directory: string, state: DirectoryState, version: number): (UiNode | null)[] {
    if (state.selectedIssue) return issueView(view, directory, state, state.selectedIssue, version)
    if (state.selected) return detailView(view, directory, state, state.selected, version)
    if (state.section === "issues") return issuesView(view, directory, state, version)
    return listView(view, directory, state, version)
  }

  function isLoading({ selectedIssue, selected, section, issuesLoad, listLoad }: DirectoryState): boolean {
    if (selectedIssue) return selectedIssue.detail.tag === "loading"
    if (selected) return selected.detail.tag === "loading" || selected.diff?.tag === "loading"
    return (section === "issues" ? issuesLoad : listLoad)?.pending ?? false
  }

  /** Always reloads the list too, as that also looks up the repository again. Behind an open item it does so quietly. */
  function refresh(directory: string, state: DirectoryState) {
    loadBranchStatus(directory, state, { remotes: true })
    const { selectedIssue, selected } = state
    const hasItem = Boolean(selectedIssue ?? selected)
    if (selectedIssue) loadIssue(directory, state, selectedIssue.number)
    else if (selected) loadDetail(directory, state, selected.number, selected.tab)
    if (state.section === "issues") {
      loadIssues(directory, state, { force: true, quiet: hasItem && state.issues?.tag === "ready" })
      // This can show a new current branch, and going back to the pull requests may not reload them.
      loadBranchPullRequest(directory, state)
    } else loadList(directory, state, { force: true, quiet: hasItem && state.list.tag === "ready" })
    changed.Fire()
  }

  ctx.AddCommand({
    id: "toggle",
    title: "Git Panel: Toggle panel",
    // Desktop already uses mod+shift+g and mod+alt+g.
    bind: "mod+shift+h",
    // Works while typing in the composer too.
    editable: true,
    run: () => Layout.TogglePanel("main"),
  })

  // Opens the panel. Unlike the panel's own launcher, a menu item can show the shortcut.
  ctx.AddMenuItem({
    menu: "session.panel",
    id: "open",
    title: "Git",
    description: "PRs and Issues",
    icon: "branch",
    keybind: "git-panel.toggle",
    opened: (sessionId) => Layout.PanelState("main", sessionId) !== "closed",
    run: (sessionId) => Layout.OpenPanel("main", { sessionId }),
  })

  // Desktop never offers middle clicks to link handlers, so those still open the browser.
  ctx.AddLinkHandler({
    id: "item",
    match: ({ href }) => {
      const link = parseItemUrl(href)
      const session = link && Sessions.Routed()
      if (!session) return false
      const repo = knownRepo(session.directory)
      // Until the repository is known, take the link and look it up in `open`.
      return !repo || isInRepo(link, repo)
    },
    open: ({ href }) => {
      const link = parseItemUrl(href)
      const session = Sessions.Routed()
      if (link && session) task.spawn(() => openItemLink(session, link, href))
      else openUrl(href)
    },
  })

  ctx.AddDialog({
    id: DELETE_DIALOG,
    title: "Delete branches",
    render: (view) => {
      // Also redraws when only the ticks change.
      changed.Version()
      const opened = deletion
      if (!opened) return null
      return deletionDialog(view, opened.view, {
        onToggle: (branch) => {
          if (opened.view.tag !== "ready" || opened.view.deleting) return
          const { selected } = opened.view
          if (!selected.delete(branch)) selected.add(branch)
          changed.Fire()
        },
        onVisible: (last) => {
          if (opened.view.tag !== "ready" || opened.view.lastVisible === last) return
          opened.view.lastVisible = last
          changed.Fire()
        },
        onScroll: (atEnd) => {
          if (opened.view.tag !== "ready" || (opened.view.atEnd ?? false) === atEnd) return
          opened.view.atEnd = atEnd
          changed.Fire()
        },
        onDelete: () => deleteSelected(opened),
        onClose: () => Dialog.Close(),
      })
    },
  })

  ctx.AddPanel({
    id: "main",
    title: "Git",
    icon: "branch",
    launcher: false,
    width: 420,
    render: (view, props) => {
      const { directory } = props
      const version = changed.Version()
      const state = states.get(directory) ?? open(directory)
      const selected = state.selectedIssue ?? state.selected
      if (selected) showDraft(draftKey(directory, selected.number, selected.editing))
      else showSearch(directory, state)
      const editor = selected ? commentEditor : searchEditor
      const build = () =>
        ui.col({ w: "full", h: "full", fill: "bg-base" }, [
          header(view, {
            repo: state.repo,
            status: state.branchStatus,
            loading: isLoading(state),
            switching: switching.has(directory),
            onBranch: () => chooseBranch(directory, state),
            onPull: () => pullBranch(directory, state),
            onRefresh: () => refresh(directory, state),
            onOpen: openUrl,
          }),
          ...content(view, directory, state, version),
        ])
      // Desktop crashes when a memo keeps a diff after a file is collapsed. Remove this once the oldest
      // version we support has the fix: https://github.com/anomalyco/opencode/issues/76242
      const showsDiff = !state.selectedIssue && state.selected?.tab === "diff"
      return showsDiff ? build() : view.Memo("panel", `${directory}:${version}:${editor.Version()}`, build)
    },
  })
})
