import ui from "@opencode/ui"
import type {
  CheckState,
  Comment,
  IssueDetail,
  IssueFilter,
  IssueSummary,
  PullRequestDetail,
  PullRequestFilter,
  PullRequestSummary,
  RepoInfo,
} from "../src/types"
import { commentContext, relativeTime } from "./format"

export type Section = "pull-requests" | "issues"
export type IssueTab = "overview" | "comments"
export type DetailTab = IssueTab | "diff"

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

export function message(text: string): UiNode {
  return ui.text(text, { w: "full", px: 16, py: 12, color: "text-weak", wrap: true, selectable: true })
}

export function header(
  view: View,
  props: { repo?: RepoInfo; loading: boolean; onRefresh: () => void; onOpen: (url: string) => void },
): UiNode {
  const { repo } = props
  return ui.row({ w: "full", px: 16, py: 10, gap: 8, align: "center" }, [
    ui.text(repo?.nameWithOwner ?? "Git", { grow: 1, shrink: true, weight: "semibold", color: "text-strong", truncate: true }),
    repo?.currentBranch ? ui.badge({ text: repo.currentBranch, icon: "branch" }) : null,
    ui.iconButton({
      icon: "refresh",
      label: "Refresh",
      variant: "ghost",
      size: "small",
      disabled: props.loading,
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

export function pullRequestList(
  view: View,
  props: { items: PullRequestSummary[]; filter: PullRequestFilter; version: number; onSelect: (number: number) => void },
): UiNode {
  const { items, filter } = props
  if (!items.length) return message(filter === "all" ? "No pull requests." : `No ${filter} pull requests.`)
  return ui.virtualList({
    key: `pull-requests-${filter}`,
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
  props: { items: IssueSummary[]; filter: IssueFilter; version: number; onSelect: (number: number) => void },
): UiNode {
  const { items, filter } = props
  if (!items.length) return message(filter === "all" ? "No issues." : `No ${filter} issues.`)
  return ui.virtualList({
    key: `issues-${filter}`,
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

type HeaderProps<T> = {
  tab: T
  onTab: (tab: T) => void
  onAttach: () => void
  onOpen: (url: string) => void
}

/** The part of a pull request or issue that stays above its tabs. */
function detailHeader<T extends DetailTab>(
  view: View,
  item: { number: number; title: string; url: string; labels: string[] },
  content: { badges: (UiNode | null)[]; info: string; sendLabel: string; tabs: UiTabItem[] },
  props: HeaderProps<T>,
): UiNode {
  return ui.col({ w: "full", px: 16, pb: 8, gap: 10 }, [
    ui.text(`#${item.number} ${item.title}`, { w: "full", size: 16, weight: "semibold", color: "text-strong", wrap: true, selectable: true }),
    ui.row({ w: "full", gap: 4, wrap: true }, [
      ...content.badges,
      ...item.labels.map((label) => ui.badge({ text: label, variant: "subtle" })),
    ]),
    ui.text(content.info, { w: "full", size: 12, color: "text-weak", wrap: true }),
    ui.row({ w: "full", gap: 8, wrap: true }, [
      ui.button({ text: content.sendLabel, variant: "primary", size: "small", onPress: view.Handler(props.onAttach) }),
      ui.button({
        text: "Open in Browser",
        icon: "square-arrow-top-right",
        size: "small",
        variant: "ghost",
        onPress: view.Handler(() => props.onOpen(item.url)),
      }),
    ]),
    ui.tabs({
      value: props.tab,
      variant: "underline",
      items: content.tabs,
      onChange: view.Handler((event) => props.onTab(event.value as T)),
    }),
  ])
}

export function pullRequestHeader(view: View, pr: PullRequestDetail, props: HeaderProps<DetailTab>): UiNode {
  return detailHeader(
    view,
    pr,
    {
      badges: [
        stateBadge(pr),
        reviewBadge(pr.reviewDecision),
        pr.mergeable === "CONFLICTING" ? ui.badge({ text: "Conflicts", variant: "danger" }) : null,
      ],
      info: `@${pr.author} · ${pr.headRefName} → ${pr.baseRefName} · updated ${relativeTime(pr.updatedAt, Date.now())}`,
      sendLabel: "Review in OpenCode",
      tabs: [
        { id: "overview", label: "Overview" },
        { id: "comments", label: "Comments", badge: String(pr.comments.length) },
        { id: "diff", label: "Diff", badge: String(pr.changedFiles) },
      ],
    },
    props,
  )
}

export function issueHeader(view: View, issue: IssueDetail, props: HeaderProps<IssueTab>): UiNode {
  const assignees = issue.assignees.map((login) => `@${login}`).join(", ") || "nobody"
  return detailHeader(
    view,
    issue,
    {
      badges: [stateBadge(issue)],
      info: `@${issue.author} · assigned to ${assignees} · updated ${relativeTime(issue.updatedAt, Date.now())}`,
      sendLabel: "Investigate in OpenCode",
      tabs: [
        { id: "overview", label: "Overview" },
        { id: "comments", label: "Comments", badge: String(issue.comments.length) },
      ],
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

export function issueOverviewTab(view: View, issue: IssueDetail, onOpen: (url: string) => void): UiNode {
  return ui.col({ key: "overview", w: "full", grow: 1, minH: 0, px: 16, py: 8, scrollY: true }, [
    description(view, issue.body, onOpen),
  ])
}

export function overviewTab(view: View, pr: PullRequestDetail, onOpen: (url: string) => void): UiNode {
  const { checks } = pr
  const hiddenFiles = pr.changedFiles - pr.files.length
  return ui.col({ key: "overview", w: "full", grow: 1, minH: 0, px: 16, py: 8, gap: 12, scrollY: true }, [
    ui.text(
      checks.state === "none"
        ? "No checks"
        : `Checks: ${checks.passed} passed, ${checks.failed} failed, ${checks.pending} running`,
      { size: 12, color: "text-weak" },
    ),
    description(view, pr.body, onOpen),
    ui.divider(),
    ui.text(`${pr.changedFiles} changed files · +${pr.additions} -${pr.deletions}`, { weight: "semibold" }),
    ...pr.files.map((file) =>
      ui.row({ w: "full", gap: 8 }, [
        ui.text(file.path, { grow: 1, shrink: true, size: 12, mono: true, truncate: true }),
        ui.text(`+${file.additions} -${file.deletions}`, { size: 12, color: "text-weak" }),
      ]),
    ),
    hiddenFiles > 0 ? ui.text(`and ${hiddenFiles} more`, { size: 12, color: "text-weak" }) : null,
  ])
}

function commentRow(view: View, comment: Comment, onOpen: (url: string) => void): UiNode {
  return ui.col({ w: "full", px: 16, py: 10, gap: 6 }, [
    ui.row({ w: "full", gap: 8 }, [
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
    ]),
    comment.body.trim() ? markdown(view, comment.body, onOpen) : null,
  ])
}

export function commentsTab(view: View, comments: Comment[], version: number, onOpen: (url: string) => void): UiNode {
  if (!comments.length) return message("No comments.")
  return ui.virtualList({
    key: "comments",
    w: "full",
    grow: 1,
    minH: 0,
    count: comments.length,
    estimatedRowHeight: 120,
    version,
    renderRow: (index) => commentRow(view, comments[index], onOpen),
  })
}

export function commentBox(view: View, editor: Editor, posting: boolean, onSubmit: () => void): UiNode {
  return ui.col({ w: "full", px: 16, py: 12, gap: 8 }, [
    ui.field({
      key: "comment",
      editor,
      label: "Comment",
      placeholder: "Add a comment…",
      multiline: true,
      readOnly: posting,
      w: "full",
      minH: 64,
      maxH: 200,
      onSubmit: view.Handler(onSubmit),
    }),
    ui.row({ w: "full" }, [
      ui.button({
        text: "Comment",
        size: "small",
        variant: "primary",
        loading: posting,
        disabled: !editor.Text().trim(),
        onPress: view.Handler(onSubmit),
      }),
    ]),
  ])
}

export function diffTab(diff: DiffDocument, omittedFiles: number): (UiNode | null)[] {
  return [
    omittedFiles > 0 ? message(`${omittedFiles} files are too large or too many to show here. Open the pull request in the browser to see them.`) : null,
    ui.diffView({ key: "diff", diff, mode: "unified", list: true, w: "full", grow: 1, minH: 0 }),
  ]
}
