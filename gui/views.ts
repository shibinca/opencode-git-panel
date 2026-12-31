import ui from "@opencode/ui"
import type {
  BranchPullRequest,
  BranchStatus,
  CheckState,
  Comment,
  DeletableBranch,
  FailedCheck,
  IssueAction,
  IssueDetail,
  IssueFilter,
  IssueSummary,
  MergeMethod,
  PullRequestDetail,
  PullRequestFilter,
  PullRequestSummary,
  RepoInfo,
  StatusAction,
} from "../src/types"
import type { DetailTab, PullRequestAction, Section } from "./format"
import { MAX_FAILED_CHECKS, commentContext, hasConflicts, isWebUrl, mergeBlocker, relativeTime, rowsBelow } from "./format"

const MAX_ROW_LABELS = 3

type Filter<T> = { id: T; label: string }

export const PULL_REQUEST_FILTERS: Filter<PullRequestFilter>[] = [
  { id: "open", label: "Open" },
  { id: "closed", label: "Closed" },
  { id: "merged", label: "Merged" },
  { id: "all", label: "All" },
]

export const ISSUE_FILTERS: Filter<IssueFilter>[] = [
  { id: "open", label: "Open" },
  { id: "closed", label: "Closed" },
  { id: "all", label: "All" },
]

export const MERGE_LABELS: Record<MergeMethod, string> = {
  merge: "Merge PR",
  squash: "Squash & Merge",
  rebase: "Rebase & Merge",
}

export const STATUS_LABELS: Record<StatusAction, string> = {
  ready: "Ready for review",
  draft: "Convert to draft",
  close: "Close PR",
  reopen: "Reopen PR",
}

export const ISSUE_ACTION_LABELS: Record<IssueAction, string> = {
  close: "Close issue",
  "close-not-planned": "Close as not planned",
  reopen: "Reopen issue",
}

/** The key of the arrow that opens the menu of the action button. */
export const ACTION_MENU = "action-menu"

/** The key of the branch button, which opens the list of branches. */
export const BRANCH_MENU = "branch-menu"

/** The key of the button that creates a pull request, which opens a menu. */
export const CREATE_MENU = "create-menu"

export function message(text: string): UiNode {
  return ui.text(text, { w: "full", px: 16, py: 12, color: "text-weak", wrap: true, selectable: true })
}

function branchButton(view: View, branch: string, disabled: boolean, onPress: () => void): UiNode {
  return ui.row(
    {
      key: BRANCH_MENU,
      h: 24,
      maxW: 160,
      shrink: true,
      px: 8,
      gap: 4,
      align: "center",
      radius: 6,
      border: "border-strong",
      hover: disabled ? undefined : "surface-hover",
      opacity: disabled ? 0.5 : 1,
      role: "button",
      label: `Switch branch, now on ${branch}`,
      help: branch,
      menuTrigger: true,
      focusable: !disabled,
      disabled,
      onPress: view.Handler(onPress),
    },
    [
      ui.icon("branch", { size: 14, color: "text-weak" }),
      ui.text(branch, { shrink: true, size: 12, color: "text-base", truncate: true }),
      ui.icon("chevron-down", { size: 14, color: "text-weak" }),
    ],
  )
}

function count(number: number, thing: string, plural = `${thing}s`): string {
  return number === 1 ? `1 ${thing}` : `${number} ${plural}`
}

/** Shown when the branch is behind its remote branch. With local commits too, a pull would need a merge, so it only says so. */
function pullButton(view: View, { ahead, behind }: BranchStatus, disabled: boolean, onPress: () => void): UiNode {
  if (ahead)
    return ui.badge({ text: "Diverged", variant: "warning", help: `${count(ahead, "local commit")} and ${count(behind, "remote commit")} to combine` })
  const label = `Pull ${count(behind, "new commit")}`
  return ui.row(
    {
      h: 24,
      shrink: false,
      px: 8,
      align: "center",
      radius: 6,
      border: "text-interactive",
      hover: disabled ? undefined : "surface-hover",
      opacity: disabled ? 0.5 : 1,
      role: "button",
      label,
      help: label,
      focusable: !disabled,
      disabled,
      onPress: view.Handler(onPress),
    },
    [ui.text(`Pull ${behind}`, { size: 12, weight: "medium", color: "text-strong" })],
  )
}

export function header(
  view: View,
  props: {
    repo?: RepoInfo
    status?: BranchStatus
    loading: boolean
    /** Whether the branch is being switched or pulled. */
    switching: boolean
    onBranch: () => void
    onPull: () => void
    onRefresh: () => void
    onOpen: (url: string) => void
  },
): UiNode {
  const { repo, status, switching } = props
  return ui.row({ w: "full", px: 16, py: 10, gap: 8, align: "center" }, [
    ui.text(repo?.nameWithOwner ?? "Git", { grow: 1, shrink: true, weight: "semibold", color: "text-strong", truncate: true }),
    repo ? branchButton(view, repo.currentBranch ?? "No branch", switching, props.onBranch) : null,
    status?.behind && status.branch === repo?.currentBranch ? pullButton(view, status, switching, props.onPull) : null,
    // The same size as the button, so nothing moves.
    props.loading || switching
      ? ui.row({ w: 24, h: 24, shrink: false, align: "center", justify: "center" }, [ui.loader({ size: 14, label: "Loading" })])
      : ui.iconButton({
          icon: "refresh",
          label: "Refresh",
          variant: "ghost",
          size: "small",
          onPress: view.Handler(props.onRefresh),
        }),
    repo
      ? ui.iconButton({
          icon: "square-arrow-top-right",
          label: "Open repository in browser",
          variant: "ghost",
          size: "small",
          onPress: view.Handler(() => props.onOpen(repo.url)),
        })
      : null,
  ])
}

export function sectionTabs(view: View, value: Section, onChange: (section: Section) => void): UiNode {
  return ui.row({ w: "full", px: 16, pb: 8 }, [
    ui.tabs({
      value,
      variant: "underline",
      items: [
        { id: "pull-requests", label: "Pull Requests" },
        { id: "issues", label: "Issues" },
      ],
      onChange: view.Handler((event) => onChange(event.value as Section)),
    }),
  ])
}

export function searchField(view: View, editor: Editor, placeholder: string, onSearch: (text: string) => void): UiNode {
  return ui.row({ w: "full", px: 16, pb: 8 }, [
    ui.field({
      key: "search",
      editor,
      label: placeholder,
      placeholder,
      icon: "magnifying-glass",
      size: "small",
      clearable: editor.Text() !== "",
      w: "full",
      onSubmit: view.Handler(() => onSearch(editor.Text())),
    }),
  ])
}

/** What to show for an empty list. */
function nothingFound(things: string, filter: string, search: string): UiNode {
  const which = filter === "all" ? things : `${filter} ${things}`
  return message(search ? `No ${which} match “${search}”.` : `No ${which}.`)
}

export function filterBar<T extends string>(
  view: View,
  filters: Filter<T>[],
  value: T,
  onChange: (filter: T) => void,
): UiNode {
  return ui.row({ w: "full", px: 16, pb: 8 }, [
    ui.segmented({
      items: filters,
      value,
      showLabels: true,
      onChange: view.Handler((event) => {
        const next = filters.find((filter) => filter.id === event.value)
        if (next) onChange(next.id)
      }),
    }),
  ])
}

function stateBadge(pr: { state: string; isDraft?: boolean }): UiNode {
  if (pr.state === "MERGED") return ui.badge({ text: "Merged", variant: "accent" })
  if (pr.state === "CLOSED") return ui.badge({ text: "Closed", variant: "danger" })
  if (pr.isDraft) return ui.badge({ text: "Draft", variant: "neutral" })
  return ui.badge({ text: "Open", variant: "success" })
}

function reviewBadge(decision: string): UiNode | null {
  if (decision === "APPROVED") return ui.badge({ text: "Approved", variant: "success" })
  if (decision === "CHANGES_REQUESTED") return ui.badge({ text: "Changes requested", variant: "warning" })
  return null
}

function checksBadge(state: CheckState): UiNode | null {
  if (state === "success") return ui.badge({ text: "Checks passed", variant: "success" })
  if (state === "failure") return ui.badge({ text: "Checks failed", variant: "danger" })
  if (state === "pending") return ui.badge({ text: "Checks running", variant: "warning" })
  return null
}

/** A list row: title, badges with the first labels, then small lines of text. */
function itemRow(
  view: View,
  item: { number: number; title: string; labels: string[] },
  badges: (UiNode | null)[],
  lines: string[],
  onSelect: (number: number) => void,
): UiNode {
  const extraLabels = item.labels.length - MAX_ROW_LABELS
  return ui.col(
    {
      w: "full",
      px: 16,
      py: 10,
      gap: 6,
      hover: "surface-hover",
      focusable: true,
      role: "button",
      label: `#${item.number} ${item.title}`,
      onPress: view.Handler(() => onSelect(item.number)),
    },
    [
      ui.text(`#${item.number} ${item.title}`, { w: "full", color: "text-strong", truncate: true }),
      ui.row({ w: "full", gap: 4, wrap: true }, [
        ...badges,
        ...item.labels.slice(0, MAX_ROW_LABELS).map((label) => ui.badge({ text: label, variant: "subtle" })),
        extraLabels > 0 ? ui.badge({ text: `+${extraLabels}`, variant: "subtle" }) : null,
      ]),
      ...lines.map((line, index) =>
        ui.text(line, { w: "full", size: 12, color: index ? "text-weaker" : "text-weak", truncate: true }),
      ),
    ],
  )
}

function pullRequestRow(view: View, pr: PullRequestSummary, onSelect: (number: number) => void): UiNode {
  return itemRow(
    view,
    pr,
    [stateBadge(pr), reviewBadge(pr.reviewDecision), checksBadge(pr.checkState)],
    [
      `@${pr.author} · ${pr.headRefName} → ${pr.baseRefName}`,
      `+${pr.additions} -${pr.deletions} · ${pr.commentCount} comments · updated ${relativeTime(pr.updatedAt, Date.now())}`,
    ],
    onSelect,
  )
}

function issueRow(view: View, issue: IssueSummary, onSelect: (number: number) => void): UiNode {
  return itemRow(
    view,
    issue,
    [stateBadge(issue)],
    [`@${issue.author} · ${issue.commentCount} comments · updated ${relativeTime(issue.updatedAt, Date.now())}`],
    onSelect,
  )
}

/** A button above the list for the current branch, in the blue of the selected tab's line. With `menu`, the key of the menu it opens. While `busy`, it shows a spinner and can't be clicked. */
function shortcut(view: View, text: string, help: string, onPress: () => void, { menu, busy = false }: { menu?: string; busy?: boolean } = {}): UiNode {
  return ui.row({ w: "full", px: 16, pb: 8 }, [
    ui.row(
      {
        key: menu,
        menuTrigger: menu !== undefined,
        shrink: true,
        maxW: 425,
        px: 10,
        py: 6,
        gap: 6,
        align: "center",
        radius: 6,
        border: "text-interactive",
        hover: busy ? undefined : "surface-hover",
        focusable: !busy,
        disabled: busy,
        role: "button",
        label: text,
        help,
        onPress: view.Handler(onPress),
      },
      [
        ui.icon("branch", { size: 14, color: "text-interactive" }),
        ui.text(text, { shrink: true, weight: "medium", color: "text-strong", truncate: true }),
        busy ? ui.loader({ size: 14, label: "Loading" }) : ui.icon(menu ? "chevron-down" : "chevron-right", { size: 14, color: "text-interactive" }),
      ],
    ),
  ])
}

export function branchShortcut(view: View, { number, title }: BranchPullRequest, onSelect: (number: number) => void): UiNode {
  return shortcut(view, `This branch: #${number} ${title}`, title, () => onSelect(number))
}

/** Takes the place of `branchShortcut` when the branch has no pull request yet. */
export function createShortcut(view: View, branch: string, pushing: boolean, onMenu: () => void): UiNode {
  return shortcut(view, pushing ? `Pushing branch: ${branch}` : `Create PR from branch: ${branch}`, branch, onMenu, { menu: CREATE_MENU, busy: pushing })
}

export function pullRequestList(
  view: View,
  props: { items: PullRequestSummary[]; filter: PullRequestFilter; search: string; version: number; onSelect: (number: number) => void },
): UiNode {
  const { items, filter, search } = props
  if (!items.length) return nothingFound("pull requests", filter, search)
  return ui.virtualList({
    key: `pull-requests-${filter}-${search}`,
    w: "full",
    grow: 1,
    minH: 0,
    count: items.length,
    estimatedRowHeight: 96,
    version: props.version,
    rowKey: (index) => String(items[index].number),
    renderRow: (index) => pullRequestRow(view, items[index], props.onSelect),
  })
}

export function issueList(
  view: View,
  props: { items: IssueSummary[]; filter: IssueFilter; search: string; version: number; onSelect: (number: number) => void },
): UiNode {
  const { items, filter, search } = props
  if (!items.length) return nothingFound("issues", filter, search)
  return ui.virtualList({
    key: `issues-${filter}-${search}`,
    w: "full",
    grow: 1,
    minH: 0,
    count: items.length,
    estimatedRowHeight: 80,
    version: props.version,
    rowKey: (index) => String(items[index].number),
    renderRow: (index) => issueRow(view, items[index], props.onSelect),
  })
}

type HeaderProps = {
  onAttach: () => void
  onOpen: (url: string) => void
}

/** The part of a pull request or issue that stays in place while the rest scrolls. */
function detailHeader(
  view: View,
  item: { number: number; title: string; url: string; labels: string[] },
  content: { badges: (UiNode | null)[]; info: string; actionButton?: UiNode | null; note?: string; noteColor?: Color; noteButton?: UiNode | null; sendLabel: string; tabs?: UiNode },
  props: HeaderProps,
): UiNode {
  return ui.col({ w: "full", px: 16, pb: 8, gap: 10 }, [
    ui.text(`#${item.number} ${item.title}`, { w: "full", size: 16, weight: "semibold", color: "text-strong", wrap: true, selectable: true }),
    ui.row({ w: "full", gap: 4, wrap: true }, [
      ...content.badges,
      ...item.labels.map((label) => ui.badge({ text: label, variant: "subtle" })),
    ]),
    ui.text(content.info, { w: "full", size: 12, color: "text-weak", wrap: true }),
    ui.row({ w: "full", gap: 8, wrap: true, align: "center" }, [
      ui.button({ text: content.sendLabel, variant: "outline", size: "small", onPress: view.Handler(props.onAttach) }),
      content.actionButton ?? null,
      ui.button({
        text: "Open in Browser",
        icon: "square-arrow-top-right",
        size: "small",
        variant: "ghost",
        onPress: view.Handler(() => props.onOpen(item.url)),
      }),
    ]),
    content.note
      ? ui.row({ w: "full", gap: 8, wrap: true, align: "center" }, [
          ui.text(content.note, { size: 12, color: content.noteColor ?? "text-weak", wrap: true }),
          content.noteButton ?? null,
        ])
      : null,
    content.tabs ?? null,
  ])
}

type ActionProps<Action> = {
  main: Action
  hasMenu: boolean
  /** The action on its way to GitHub. */
  running?: Action
  onMain: () => void
  onMenu: () => void
}

/** A button the height of a small `ui.button`, with an arrow for other actions. Merging is soft green, a status change has a blue outline. */
function actionButton<Action extends string>(
  view: View,
  props: ActionProps<Action> & { label: (action: Action) => string; blocked?: boolean },
): UiNode {
  const { main, label, hasMenu, running, blocked = false } = props
  if (running) return ui.button({ text: label(running), icon: running === "merge" ? "branch" : undefined, size: "small", loading: true })
  const isGreen = main === "merge" && !blocked
  const color = isGreen ? "status-success" : blocked ? "text-base" : "text-strong"
  const border = isGreen ? "status-success" : blocked ? "border-base" : "text-interactive"
  const part = { align: "center", justify: "center", role: "button" } as const
  const press = blocked
    ? ({ disabled: true, opacity: 0.5 } as const)
    : ({ hover: "surface-hover", focusable: true, onPress: view.Handler(props.onMain) } as const)
  return ui.row({ h: 24, shrink: false, align: "stretch", radius: 6, clip: 6, fill: isGreen ? "status-success-bg" : undefined, border }, [
    ui.row({ ...part, ...press, px: 10, gap: 6, label: label(main) }, [
      main === "merge" ? ui.icon("branch", { size: 14, color }) : null,
      ui.text(label(main), { weight: "medium", color }),
    ]),
    hasMenu ? ui.box({ w: 1, fill: border, opacity: blocked ? 1 : 0.4 }) : null,
    hasMenu
      ? ui.row(
          {
            ...part,
            key: ACTION_MENU,
            w: 24,
            shrink: false,
            hover: "surface-hover",
            focusable: true,
            label: "More actions",
            help: "More actions",
            menuTrigger: true,
            onPress: view.Handler(props.onMenu),
          },
          [ui.icon("chevron-down", { size: 14, color: blocked ? color : border })],
        )
      : null,
  ])
}

export function pullRequestHeader(
  view: View,
  pr: PullRequestDetail,
  props: HeaderProps & {
    /** Missing when the user can't change this pull request. */
    action?: ActionProps<PullRequestAction> & {
      /** The merge method the button uses. Missing when the user can't merge in this repository. */
      method?: MergeMethod
    }
    /** Missing when OpenCode can't resolve the conflicts here, or there are none. */
    onResolve?: () => void
    tab: DetailTab
    onTab: (tab: DetailTab) => void
  },
): UiNode {
  const { action, onResolve } = props
  const blocker = action?.main === "merge" ? mergeBlocker(pr) : undefined
  const label = (name: PullRequestAction) => (name === "merge" ? (action?.method ? MERGE_LABELS[action.method] : "") : STATUS_LABELS[name])
  return detailHeader(
    view,
    pr,
    {
      badges: [
        stateBadge(pr),
        reviewBadge(pr.reviewDecision),
        hasConflicts(pr) ? ui.badge({ text: "Conflicts", variant: "danger" }) : null,
      ],
      info: `@${pr.author} · ${pr.headRefName} → ${pr.baseRefName} · updated ${relativeTime(pr.updatedAt, Date.now())}`,
      actionButton: action ? actionButton(view, { ...action, label, blocked: blocker !== undefined }) : null,
      // A draft, or a pull request the user can't merge, has no blocker but can have conflicts.
      note: blocker ? `Can't merge: ${blocker}` : onResolve && `Has conflicts with ${pr.baseRefName}`,
      // Like the badge. Other reasons, such as running checks, are less serious.
      noteColor: hasConflicts(pr) ? "status-danger" : undefined,
      noteButton: onResolve ? ui.button({ text: "Resolve with OpenCode", variant: "outline", size: "small", onPress: view.Handler(onResolve) }) : null,
      sendLabel: "Review in OpenCode",
      tabs: ui.tabs({
        value: props.tab,
        variant: "underline",
        items: [
          { id: "conversation", label: "Conversation" },
          { id: "diff", label: "Diff", badge: String(pr.changedFiles) },
        ],
        onChange: view.Handler((event) => props.onTab(event.value as DetailTab)),
      }),
    },
    props,
  )
}

export function issueHeader(
  view: View,
  issue: IssueDetail,
  props: HeaderProps & {
    /** Missing when the user can't change this issue. */
    action?: ActionProps<IssueAction>
  },
): UiNode {
  const { action } = props
  const assignees = issue.assignees.map((login) => `@${login}`).join(", ") || "nobody"
  return detailHeader(
    view,
    issue,
    {
      badges: [stateBadge(issue)],
      info: `@${issue.author} · assigned to ${assignees} · updated ${relativeTime(issue.updatedAt, Date.now())}`,
      actionButton: action ? actionButton(view, { ...action, label: (name) => ISSUE_ACTION_LABELS[name] }) : null,
      sendLabel: "Investigate in OpenCode",
    },
    props,
  )
}

function markdown(view: View, source: string, onOpen: (url: string) => void): UiNode {
  return ui.markdown({ source, w: "full", selectable: true, onLink: view.Handler((event) => onOpen(event.href ?? "")) })
}

function description(view: View, body: string, onOpen: (url: string) => void): UiNode {
  return body.trim() ? markdown(view, body, onOpen) : ui.text("No description.", { color: "text-weak" })
}

function summaryLine(text: string): UiNode {
  return ui.text(text, { w: "full", size: 12, color: "text-weak" })
}

/** The name of a failed check. Clicking it opens the check's page. */
function failedCheckRow(view: View, { name, url }: FailedCheck, onOpen: (url: string) => void): UiNode {
  const link = isWebUrl(url)
    ? ({ hover: "surface-hover", focusable: true, role: "button", label: `Open failed check ${name}`, onPress: view.Handler(() => onOpen(url)) } as const)
    : {}
  return ui.row({ w: "full", py: 2, gap: 6, align: "center", radius: 4, help: name, ...link }, [
    ui.icon("circle-x", { size: 14, color: "status-danger" }),
    ui.text(name, { grow: 1, shrink: true, size: 12, color: "text-strong", truncate: true }),
  ])
}

/** What comes above a pull request's description: the checks and the size of the change. */
export function pullRequestSummary(view: View, pr: PullRequestDetail, onOpen: (url: string) => void): UiNode[] {
  const { state, passed, failed, pending } = pr.checks
  const hidden = failed.length - MAX_FAILED_CHECKS
  return [
    summaryLine(state === "none" ? "No checks" : `Checks: ${passed} passed, ${failed.length} failed, ${pending} running`),
    ...failed.slice(0, MAX_FAILED_CHECKS).map((check) => failedCheckRow(view, check, onOpen)),
    ...(hidden > 0 ? [summaryLine(`and ${hidden} more failed`)] : []),
    summaryLine(`${pr.changedFiles} changed files · +${pr.additions} -${pr.deletions}`),
  ]
}

function commentCount(count: number): string {
  return count === 1 ? "1 comment" : `${count} comments`
}

type CommentActions = {
  /** Whether a change to this comment is on its way to GitHub. */
  isBusy: (id: number) => boolean
  onEdit: (id: number, body: string) => void
  onDelete: (id: number, body: string) => void
  onOpen: (url: string) => void
}

/** A small icon button. `ui.iconButton` can't change the icon's color on hover. */
function commentAction(
  view: View,
  props: { icon: IconName; label: string; hoverColor: Color; disabled: boolean; onPress: () => void },
): UiNode {
  const { icon, label, hoverColor, disabled } = props
  return ui.row(
    {
      w: 24,
      h: 24,
      shrink: false,
      align: "center",
      justify: "center",
      radius: 4,
      hover: disabled ? undefined : "surface-hover",
      hoverGroup: true,
      opacity: disabled ? 0.5 : 1,
      role: "button",
      label,
      help: label,
      focusable: !disabled,
      disabled,
      onPress: view.Handler(props.onPress),
    },
    [ui.icon(icon, { size: 14, color: "text-weak", hoverGroupColor: disabled ? undefined : hoverColor })],
  )
}

function commentRow(view: View, comment: Comment, actions: CommentActions): UiNode {
  const { ownId, body } = comment
  const disabled = ownId !== undefined && actions.isBusy(ownId)
  return ui.col({ w: "full", px: 16, py: 10, gap: 6 }, [
    ui.row({ w: "full", gap: 8, align: "center" }, [
      ui.text(`@${comment.author}`, { size: 12, weight: "semibold", color: "text-strong" }),
      ui.text(commentContext(comment), {
        grow: 1,
        shrink: true,
        size: 12,
        color: "text-weak",
        mono: comment.kind === "inline",
        truncate: true,
      }),
      ui.text(relativeTime(comment.createdAt, Date.now()), { size: 12, color: "text-weaker" }),
      ...(ownId === undefined
        ? []
        : [
            commentAction(view, {
              icon: "pencil-line",
              label: "Edit comment",
              hoverColor: "status-info",
              disabled,
              onPress: () => actions.onEdit(ownId, body),
            }),
            commentAction(view, {
              icon: "trash",
              label: "Delete comment",
              hoverColor: "status-danger",
              disabled,
              onPress: () => actions.onDelete(ownId, body),
            }),
          ]),
    ]),
    body.trim() ? markdown(view, body, actions.onOpen) : null,
  ])
}

type CommentBoxProps = {
  editor: Editor
  /** The box holds one of the user's comments instead of a new one. */
  editing: boolean
  posting: boolean
  onSubmit: () => void
  onCancelEdit: () => void
}

function commentBox(view: View, props: CommentBoxProps): UiNode {
  const { editor, editing, posting } = props
  return ui.col({ w: "full", px: 16, py: 12, gap: 8 }, [
    editing ? ui.text("Editing your comment", { size: 12, weight: "semibold", color: "status-info" }) : null,
    ui.field({
      key: "comment",
      editor,
      label: editing ? "Edit comment" : "Comment",
      placeholder: editing ? "Edit your comment…" : "Add a comment…",
      multiline: true,
      readOnly: posting,
      w: "full",
      minH: 64,
      maxH: 200,
      onSubmit: view.Handler(props.onSubmit),
    }),
    ui.row({ w: "full", gap: 8 }, [
      ui.button({
        text: editing ? "Save" : "Comment",
        size: "small",
        variant: "primary",
        loading: posting,
        disabled: !editor.Text().trim(),
        onPress: view.Handler(props.onSubmit),
      }),
      editing
        ? ui.button({
            text: "Cancel",
            size: "small",
            variant: "ghost",
            disabled: posting,
            onPress: view.Handler(props.onCancelEdit),
          })
        : null,
    ]),
  ])
}

/**
 * The description, the comments and the comment box on one page, as on GitHub.
 * It is a single list, so only the rows in view are drawn.
 */
export function conversation(
  view: View,
  item: { number: number; body: string; comments: Comment[] },
  props: CommentBoxProps & CommentActions & {
    summary: () => UiNode[]
    version: number
    /** Set for a moment to scroll down to the comment box. */
    showComments: boolean
    onShowComments: () => void
  },
): UiNode {
  const { comments } = item
  const boxIndex = comments.length + 1

  const top = () =>
    ui.col({ w: "full", px: 16, py: 8, gap: 8 }, [
      ...props.summary(),
      ui.row({ w: "full" }, [
        ui.button({
          text: commentCount(comments.length),
          icon: "speech-bubble",
          size: "small",
          variant: "outline",
          help: "Go to the latest comments",
          onPress: view.Handler(props.onShowComments),
        }),
      ]),
      description(view, item.body, props.onOpen),
    ])

  const row = (index: number) =>
    index === boxIndex
      ? commentBox(view, props)
      : commentRow(view, comments[index - 1], props)

  return ui.virtualList({
    key: `conversation-${item.number}`,
    w: "full",
    grow: 1,
    minH: 0,
    count: comments.length + 2,
    estimatedRowHeight: 120,
    version: props.version,
    // Typing only redraws the comment box.
    rowVersions: Array.from({ length: comments.length + 2 }, (_, index) => (index === boxIndex ? props.editor.Version() : 0)),
    scrollToIndex: props.showComments ? boxIndex : undefined,
    renderRow: (index) => {
      if (index === 0) return top()
      if (index > 1) return row(index)
      // The heading shares a row with the first comment, or with the box when there are none.
      return ui.col({ w: "full" }, [
        ui.divider(),
        ui.text(commentCount(comments.length), { px: 16, pt: 12, weight: "semibold", color: "text-strong" }),
        row(index),
      ])
    },
  })
}

export function diffTab(diff: DiffDocument, omittedFiles: number): (UiNode | null)[] {
  return [
    omittedFiles > 0 ? message(`${omittedFiles} files are too large or too many to show here. Open the pull request in the browser to see them.`) : null,
    ui.text("Click a file name to collapse or expand it.", { w: "full", px: 16, py: 4, size: 12, color: "text-weaker" }),
    ui.diffView({ key: "diff", diff, mode: "unified", w: "full", grow: 1, minH: 0 }),
  ]
}

export type DeletionView =
  | { tag: "loading" }
  | { tag: "error"; message: string }
  /** `selected` has the names of the ticked branches. `lastVisible` is the index of the last row in view, also when it is cut off, once the list has reported it. */
  | { tag: "ready"; branches: DeletableBranch[]; hasMore: boolean; selected: Set<string>; deleting: boolean; lastVisible?: number; atEnd?: boolean }
  | { tag: "done"; title: string; body: string }

type DeletionActions = { onToggle: (branch: string) => void; onVisible: (last: number) => void; onScroll: (atEnd: boolean) => void; onDelete: () => void; onClose: () => void }

const DELETION_ROW_HEIGHT = 44
const MAX_DELETION_ROWS = 6

/** A long list ends in half a row, with a line below that counts the rest, as nothing else shows that it scrolls. */
function deletionList(view: View, state: Extract<DeletionView, { tag: "ready" }>, { onToggle, onVisible, onScroll }: DeletionActions): UiNode[] {
  const { branches, selected, deleting, lastVisible = MAX_DELETION_ROWS, atEnd = false } = state
  const scrolls = branches.length > MAX_DELETION_ROWS
  const below = rowsBelow(branches.length, lastVisible, atEnd)
  return [
    ui.virtualList({
      key: "branches",
      w: "full",
      h: (scrolls ? MAX_DELETION_ROWS + 0.5 : branches.length) * DELETION_ROW_HEIGHT,
      count: branches.length,
      estimatedRowHeight: DELETION_ROW_HEIGHT,
      version: `${deleting}:${[...selected].join(" ")}`,
      rowKey: (index) => branches[index].branch,
      onVisibleRows: view.Handler((event) => {
        if (event.last !== undefined) onVisible(event.last)
      }),
      onScroll: view.Handler((event) => {
        // Before the list is laid out, both can be 0.
        if (event.y !== undefined && event.maxY) onScroll(event.y >= event.maxY - 1)
      }),
      renderRow: (index) => {
        const { branch, pullRequest } = branches[index]
        return ui.col({ w: "full", minH: DELETION_ROW_HEIGHT, justify: "center" }, [
          ui.checkbox({
            w: "full",
            text: branch,
            description: pullRequest ? `Merged in #${pullRequest}` : "No commits of its own",
            surface: "layer-1",
            checked: selected.has(branch),
            disabled: deleting,
            onChange: view.Handler(() => onToggle(branch)),
          }),
        ])
      },
    }),
    // Stays at the end of the list, so the buttons don't move.
    ...(scrolls
      ? [
          ui.row({ w: "full", gap: 4, align: "center" }, [
            below > 0 ? ui.icon("chevron-down", { size: 14, color: "text-weak" }) : null,
            ui.text(below > 0 ? `${below} more below. Scroll to see ${below === 1 ? "it" : "them"}.` : "End of the list", { size: 12, color: "text-weak" }),
          ]),
        ]
      : []),
  ]
}

function deletionBody(view: View, state: DeletionView, actions: DeletionActions): UiNode[] {
  const text = (content: string) => ui.text(content, { w: "full", size: 12, color: "text-weak", wrap: true, selectable: true })
  if (state.tag === "loading") return [ui.row({ w: "full", gap: 8, align: "center" }, [ui.loader({ size: 14, label: "Loading" }), ui.text("Checking which branches are merged…", { grow: 1, shrink: true, size: 12, color: "text-weak" })])]
  if (state.tag === "error") return [text(state.message)]
  if (state.tag === "done") return [ui.col({ w: "full", maxH: 320, scrollY: true }, [text(state.body)])]
  const { branches, hasMore } = state
  if (!branches.length) return [text("No branches to delete. The others are in use, or have commits that aren't merged.")]
  return [
    text("These local branches can be deleted without losing commits. Nothing on GitHub is deleted."),
    ...deletionList(view, state, actions),
    ...(hasMore ? [text(`Only ${branches.length} branches are shown. Delete some to see the others.`)] : []),
  ]
}

/** One dialog from loading to the result, so choosing, confirming and reading the commits happen in one place. */
export function deletionDialog(view: View, state: DeletionView, props: DeletionActions): UiNode {
  const canDelete = state.tag === "ready" && state.branches.length > 0
  const size = canDelete ? state.selected.size : 0
  return ui.col({ w: "full" }, [
    ui.dialogHeader({ title: state.tag === "done" ? state.title : "Delete branches" }),
    ui.col({ w: "full", px: 16, py: 8, gap: 12 }, deletionBody(view, state, props)),
    ui.row({ w: "full", pad: 16, gap: 8 }, [
      ui.spacer(),
      ui.button({ key: "close", text: canDelete ? "Cancel" : "Close", variant: "neutral", autofocus: true, disabled: canDelete && state.deleting, onPress: view.Handler(props.onClose) }),
      canDelete
        ? ui.button({
            key: "delete",
            text: size ? `Delete ${count(size, "branch", "branches")}` : "Delete",
            variant: "danger",
            loading: state.deleting,
            disabled: !size,
            onPress: view.Handler(props.onDelete),
          })
        : null,
    ]),
  ])
}
