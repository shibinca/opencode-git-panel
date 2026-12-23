import ui from "@opencode/ui"
import type { CheckState, PullRequestDetail, PullRequestFilter, PullRequestSummary, RepoInfo } from "../src/types"
import { relativeTime } from "./format"

const MAX_ROW_LABELS = 3

const FILTERS: { id: PullRequestFilter; label: string }[] = [
  { id: "open", label: "Open" },
  { id: "closed", label: "Closed" },
  { id: "merged", label: "Merged" },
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

export function filterBar(view: View, value: PullRequestFilter, onChange: (filter: PullRequestFilter) => void): UiNode {
  return ui.row({ w: "full", px: 16, pb: 8 }, [
    ui.segmented({
      items: FILTERS,
      value,
      showLabels: true,
      onChange: view.Handler((event) => {
        const next = FILTERS.find((filter) => filter.id === event.value)
        if (next) onChange(next.id)
      }),
    }),
  ])
}

function stateBadge(pr: { state: string; isDraft: boolean }): UiNode {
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

function pullRequestRow(view: View, pr: PullRequestSummary, onSelect: (number: number) => void): UiNode {
  const extraLabels = pr.labels.length - MAX_ROW_LABELS
  return ui.col(
    {
      w: "full",
      px: 16,
      py: 10,
      gap: 6,
      hover: "surface-hover",
      focusable: true,
      role: "button",
      label: `#${pr.number} ${pr.title}`,
      onPress: view.Handler(() => onSelect(pr.number)),
    },
    [
      ui.text(`#${pr.number} ${pr.title}`, { w: "full", color: "text-strong", truncate: true }),
      ui.row({ w: "full", gap: 4, wrap: true }, [
        stateBadge(pr),
        reviewBadge(pr.reviewDecision),
        checksBadge(pr.checkState),
        ...pr.labels.slice(0, MAX_ROW_LABELS).map((label) => ui.badge({ text: label, variant: "subtle" })),
        extraLabels > 0 ? ui.badge({ text: `+${extraLabels}`, variant: "subtle" }) : null,
      ]),
      ui.text(`@${pr.author} · ${pr.headRefName} → ${pr.baseRefName}`, { w: "full", size: 12, color: "text-weak", truncate: true }),
      ui.text(
        `+${pr.additions} -${pr.deletions} · ${pr.commentCount} comments · updated ${relativeTime(pr.updatedAt, Date.now())}`,
        { w: "full", size: 12, color: "text-weaker", truncate: true },
      ),
    ],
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

export function pullRequestDetail(
  view: View,
  pr: PullRequestDetail,
  props: { onAttach: () => void; onReview: () => void; onOpen: (url: string) => void },
): UiNode {
  const { checks } = pr
  const hiddenFiles = pr.changedFiles - pr.files.length
  return ui.col({ w: "full", grow: 1, minH: 0, px: 16, pb: 16, gap: 12, scrollY: true }, [
    ui.text(`#${pr.number} ${pr.title}`, { w: "full", size: 16, weight: "semibold", color: "text-strong", wrap: true, selectable: true }),
    ui.row({ w: "full", gap: 4, wrap: true }, [
      stateBadge(pr),
      reviewBadge(pr.reviewDecision),
      pr.mergeable === "CONFLICTING" ? ui.badge({ text: "Conflicts", variant: "danger" }) : null,
      ...pr.labels.map((label) => ui.badge({ text: label, variant: "subtle" })),
    ]),
    ui.text(`@${pr.author} · ${pr.headRefName} → ${pr.baseRefName} · updated ${relativeTime(pr.updatedAt, Date.now())}`, {
      w: "full",
      size: 12,
      color: "text-weak",
      wrap: true,
    }),
    ui.text(
      checks.state === "none"
        ? "No checks"
        : `Checks: ${checks.passed} passed, ${checks.failed} failed, ${checks.pending} running`,
      { size: 12, color: "text-weak" },
    ),
    ui.row({ w: "full", gap: 8, wrap: true }, [
      ui.button({ text: "Send to OpenCode", variant: "primary", size: "small", onPress: view.Handler(props.onAttach) }),
      ui.button({ text: "Ask to Review", size: "small", onPress: view.Handler(props.onReview) }),
      ui.button({ text: "Open in Browser", size: "small", variant: "ghost", onPress: view.Handler(() => props.onOpen(pr.url)) }),
    ]),
    ui.divider(),
    pr.body.trim()
      ? ui.markdown({ source: pr.body, w: "full", selectable: true, onLink: view.Handler((event) => props.onOpen(event.href ?? "")) })
      : ui.text("No description.", { color: "text-weak" }),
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
