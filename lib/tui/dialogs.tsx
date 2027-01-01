/** @jsxImportSource @opentui/solid */

import { createSignal, For, type JSX } from "solid-js"
import type { BoxRenderable, KeyEvent, ScrollBoxRenderable } from "@opentui/core"
import type { analyzeContextTokens } from "../commands/context"
import { formatTokenCount } from "../ui/utils"
import { formatDuration, formatRatio, pct } from "./format"
import { ActionRow, Card, DcpFrame, Metric, Progress, PromptRow, StatusPill } from "./ui"
import type { StatsReport, ViewApi } from "./types"

export function StatusDialog(props: {
    api: ViewApi
    title: string
    eyebrow: string
    message: string
}) {
    return (
        <DcpFrame api={props.api} title={props.title} eyebrow={props.eyebrow}>
            <box paddingTop={1} paddingBottom={1}>
                <text fg={props.api.theme.current.textMuted}>{props.message}</text>
            </box>
        </DcpFrame>
    )
}

function DetailFrame(props: {
    api: ViewApi
    title: string
    onBack: () => void
    children: JSX.Element
}) {
    const theme = props.api.theme.current
    let scroll: ScrollBoxRenderable | undefined
    function available() {
        const height = props.api.renderer.height
        return Math.max(8, height - Math.floor(height / 4) - 8)
    }
    const [scrollHeight, setScrollHeight] = createSignal(available())
    const onResize = () => setScrollHeight(available())
    props.api.renderer.on("resize", onResize)
    // Keys are handled via the scrollbox's onKeyDown (focus-gated) rather than a
    // global keypress subscription: on the 2.6.7 native host, raw keypress events
    // are only delivered to the focused renderable, so a global handler never fires
    // and arrows fall through to the host sidebar scrollbox. preventDefault stops
    // the scrollbox's own handleKeyPress from scrolling a second time.
    function handleKeyDown(evt: KeyEvent) {
        if (evt.name === "backspace" || evt.name === "left") {
            evt.preventDefault()
            props.onBack()
            return
        }
        if (evt.name === "up" || (evt.ctrl && evt.name === "p")) {
            evt.preventDefault()
            scroll?.scrollBy(-3)
        }
        if (evt.name === "down" || (evt.ctrl && evt.name === "n")) {
            evt.preventDefault()
            scroll?.scrollBy(3)
        }
        if (evt.name === "pageup") {
            evt.preventDefault()
            scroll?.scrollBy(-10)
        }
        if (evt.name === "pagedown") {
            evt.preventDefault()
            scroll?.scrollBy(10)
        }
    }
    return (
        <box paddingLeft={3} paddingRight={3} paddingTop={1} paddingBottom={1} gap={1}>
            <box flexDirection="row" justifyContent="space-between">
                <text fg={theme.text}>{props.title}</text>
                <text
                    fg={theme.textMuted}
                    flexShrink={0}
                    onMouseUp={() => props.api.ui.dialog.clear()}
                >
                    esc
                </text>
            </box>
            <scrollbox
                height={scrollHeight()}
                scrollY
                scrollbarOptions={{ visible: false }}
                onKeyDown={handleKeyDown}
                ref={(r: ScrollBoxRenderable) => {
                    scroll = r
                    r.focusable = true
                    r.focus()
                    r.once("destroyed", () => props.api.renderer.off("resize", onResize))
                }}
            >
                <box flexDirection="column">{props.children}</box>
            </scrollbox>
            <box>
                <text fg={theme.detailText ?? theme.textMuted}>
                    ↑↓ scroll · ←/backspace back · esc close
                </text>
            </box>
        </box>
    )
}

function DetailSection(props: {
    api: ViewApi
    title: string
    first?: boolean
    children: JSX.Element
}) {
    const theme = props.api.theme.current
    return (
        <box flexDirection="column">
            <box paddingTop={props.first ? 0 : 1}>
                <text fg={theme.textMuted}>
                    <b>{props.title}</b>
                </text>
            </box>
            {props.children}
        </box>
    )
}

function DetailRow(props: { api: ViewApi; label: string; value: string; hint?: string }) {
    const theme = props.api.theme.current
    return (
        <box flexDirection="row" gap={1}>
            <text fg={theme.text} overflow="hidden" wrapMode="none">
                {props.label}
            </text>
            <box flexGrow={1} />
            <text fg={theme.text} wrapMode="none">
                <b>{props.value}</b>
            </text>
            {props.hint ? (
                <text fg={theme.textMuted} wrapMode="none">
                    {props.hint}
                </text>
            ) : null}
        </box>
    )
}

function DetailProgress(props: { api: ViewApi; label: string; value: number; total: number }) {
    const theme = props.api.theme.current
    const width = 36
    const filled =
        props.total > 0
            ? Math.min(width, Math.max(0, Math.round((props.value / props.total) * width)))
            : 0
    const empty = Math.max(0, width - filled)
    return (
        <box flexDirection="column">
            <box flexDirection="row" gap={1}>
                <text fg={theme.text} overflow="hidden" wrapMode="none">
                    {props.label}
                </text>
                <box flexGrow={1} />
                <text fg={theme.text} wrapMode="none">
                    <b>{pct(props.value, props.total)}</b>
                </text>
                <text fg={theme.textMuted} wrapMode="none">
                    {`~${formatTokenCount(props.value)} tokens`}
                </text>
            </box>
            <box flexDirection="row">
                <text fg={theme.primary}>{"█".repeat(filled)}</text>
                <text fg={theme.borderSubtle}>{"░".repeat(empty)}</text>
            </box>
        </box>
    )
}

export function ContextDialog(props: {
    api: ViewApi
    breakdown: ReturnType<typeof analyzeContextTokens>
    onBack: () => void
}) {
    const breakdown = props.breakdown
    const total = Math.max(0, breakdown.total)
    const activePruned = breakdown.prunedToolCount + breakdown.prunedMessageCount
    return (
        <DetailFrame api={props.api} title="Context" onBack={props.onBack}>
            <DetailSection api={props.api} title="Current" first>
                <DetailRow
                    api={props.api}
                    label="Total in context"
                    value={`~${formatTokenCount(total)}`}
                    hint="tokens"
                />
                <DetailRow
                    api={props.api}
                    label="Tools in context"
                    value={`${breakdown.toolsInContextCount}`}
                />
                <DetailRow
                    api={props.api}
                    label="Active pruned targets"
                    value={`${activePruned}`}
                />
                <DetailRow
                    api={props.api}
                    label="Tokens pruned"
                    value={`~${formatTokenCount(breakdown.prunedTokens)}`}
                    hint="tokens"
                />
            </DetailSection>
            <DetailSection api={props.api} title="Breakdown">
                <DetailProgress
                    api={props.api}
                    label="System"
                    value={breakdown.system}
                    total={total}
                />
                <DetailProgress api={props.api} label="User" value={breakdown.user} total={total} />
                <DetailProgress
                    api={props.api}
                    label="Assistant"
                    value={breakdown.assistant}
                    total={total}
                />
                <DetailProgress
                    api={props.api}
                    label={`Tools (${breakdown.toolsInContextCount})`}
                    value={breakdown.tools}
                    total={total}
                />
            </DetailSection>
        </DetailFrame>
    )
}

export function StatsDialog(props: { api: ViewApi; report: StatsReport; onBack: () => void }) {
    const ratio = formatRatio(props.report.sessionTokens, props.report.sessionSummaryTokens)
    return (
        <DetailFrame api={props.api} title="Stats" onBack={props.onBack}>
            <DetailSection api={props.api} title="Session" first>
                <DetailRow
                    api={props.api}
                    label="Tokens saved"
                    value={`~${formatTokenCount(props.report.sessionTokens)}`}
                    hint="tokens"
                />
                <DetailRow
                    api={props.api}
                    label="Summary size"
                    value={`~${formatTokenCount(props.report.sessionSummaryTokens)}`}
                    hint="tokens"
                />
                <DetailRow api={props.api} label="Compression ratio" value={ratio} />
                <DetailRow
                    api={props.api}
                    label="Compression time"
                    value={formatDuration(props.report.sessionDurationMs)}
                />
                <DetailRow
                    api={props.api}
                    label="Tools pruned"
                    value={`${props.report.sessionTools}`}
                />
                <DetailRow
                    api={props.api}
                    label="Messages pruned"
                    value={`${props.report.sessionMessages}`}
                />
            </DetailSection>
            <DetailSection api={props.api} title="All time">
                <DetailRow
                    api={props.api}
                    label="Tokens saved"
                    value={`~${formatTokenCount(props.report.allTime.totalTokens)}`}
                    hint="tokens"
                />
                <DetailRow
                    api={props.api}
                    label="Tools pruned"
                    value={`${props.report.allTime.totalTools}`}
                />
                <DetailRow
                    api={props.api}
                    label="Messages pruned"
                    value={`${props.report.allTime.totalMessages}`}
                />
                <DetailRow
                    api={props.api}
                    label="Sessions"
                    value={`${props.report.allTime.sessionCount}`}
                />
            </DetailSection>
        </DetailFrame>
    )
}

type PanelSettings = {
    compressMode: "range" | "message"
    showCompression: boolean
    protectUserMessages: boolean
    turnProtection: boolean
    minContextLimit: number | string
    maxContextLimit: number | string
    nudgeFrequency: number
}

export function PanelDialog(props: {
    api: ViewApi
    manualMode: boolean
    canCompress: boolean
    blockedReason?: string
    settings: PanelSettings
    onContext: () => void
    onStats: () => void
    onManual: (enabled: boolean) => void
    onConfigure: (patch: {
        showCompression?: boolean
        protectUserMessages?: boolean
        turnProtection?: boolean
    }) => void
}) {
    const theme = props.api.theme.current
    const canCompress = props.canCompress
    const settings = props.settings
    return (
        <DcpFrame api={props.api} eyebrow="DCP">
            <Card theme={theme} title="Views">
                <box flexDirection="column" gap={1}>
                    <ActionRow
                        theme={theme}
                        title="Context"
                        detail="Token usage"
                        onClick={props.onContext}
                    />
                    <ActionRow
                        theme={theme}
                        title="Stats"
                        detail="Savings"
                        onClick={props.onStats}
                    />
                </box>
            </Card>
            <Card theme={theme} title="Prompt">
                {canCompress ? (
                    <PromptRow
                        theme={theme}
                        command="/dcp-compress [focus]"
                        description="Ask the model to compress"
                        accent="primary"
                    />
                ) : (
                    <text fg={theme.textMuted}>
                        {props.blockedReason ?? "Compression is denied by permissions."}
                    </text>
                )}
            </Card>
            <Card theme={theme} title="Settings">
                <Metric theme={theme} label="Mode" value={settings.compressMode} />
                <Metric
                    theme={theme}
                    label="Context limits"
                    value={`${String(settings.minContextLimit)} / ${String(settings.maxContextLimit)}`}
                    hint="min / max"
                />
                <Metric
                    theme={theme}
                    label="Nudge frequency"
                    value={`${settings.nudgeFrequency}`}
                    hint="message interval"
                />
                <ToggleRow
                    api={props.api}
                    label="Show compression summaries"
                    enabled={settings.showCompression}
                    onToggle={(enabled) => props.onConfigure({ showCompression: enabled })}
                />
                <ToggleRow
                    api={props.api}
                    label="Protect user messages"
                    enabled={settings.protectUserMessages}
                    onToggle={(enabled) => props.onConfigure({ protectUserMessages: enabled })}
                />
                <ToggleRow
                    api={props.api}
                    label="Turn protection"
                    enabled={settings.turnProtection}
                    onToggle={(enabled) => props.onConfigure({ turnProtection: enabled })}
                />
            </Card>
            <Card theme={theme} title="Session State">
                <ManualModeToggle
                    api={props.api}
                    enabled={props.manualMode}
                    onToggle={props.onManual}
                />
                <StatusPill
                    theme={theme}
                    label="Compression command"
                    value={canCompress ? "enabled" : "disabled"}
                    accent={canCompress ? "success" : "warning"}
                />
            </Card>
        </DcpFrame>
    )
}

function ToggleRow(props: {
    api: ViewApi
    label: string
    enabled: boolean
    onToggle: (enabled: boolean) => void
}) {
    const theme = props.api.theme.current
    const enabled = props.enabled
    const track = enabled ? theme.success : theme.textMuted
    return (
        <box flexDirection="row" justifyContent="space-between" paddingLeft={1} paddingRight={1}>
            <box width={28}>
                <text fg={theme.primary}>
                    <b>{props.label}</b>
                </text>
            </box>
            <box
                backgroundColor={track}
                paddingLeft={1}
                paddingRight={1}
                onMouseUp={() => props.onToggle(!enabled)}
            >
                <text fg={theme.background}>{enabled ? "   ■" : "■   "}</text>
            </box>
        </box>
    )
}

function ManualModeToggle(props: {
    api: ViewApi
    enabled: boolean
    onToggle: (enabled: boolean) => void
}) {
    return (
        <ToggleRow
            api={props.api}
            label="Manual mode"
            enabled={props.enabled}
            onToggle={props.onToggle}
        />
    )
}

export type DcpSetting =
    | {
          id: string
          title: string
          category: string
          description?: string
          kind: "toggle"
          value: boolean
          onChange: (value: boolean) => void
      }
    | {
          id: string
          title: string
          category: string
          description?: string
          kind: "cycle"
          value: string
          values: readonly string[]
          onChange: (value: string) => void
      }
    | {
          id: string
          title: string
          category: string
          description?: string
          kind: "action"
          value?: string
          onSelect: () => void
      }
    | {
          id: string
          title: string
          category: string
          description?: string
          kind: "info"
          value: string
      }

export function DcpSettingsDialog(props: {
    api: ViewApi
    settings: DcpSetting[] | (() => DcpSetting[])
}) {
    const theme = props.api.theme.current
    const [selected, setSelected] = createSignal(0)
    const rows = () => (typeof props.settings === "function" ? props.settings() : props.settings)
    const [descHeight, setDescHeight] = createSignal(2)
    let list: ScrollBoxRenderable | undefined

    // Fixed total dialog height: the panel stays centered/static like the
    // host settings panel. The list flex-grows; a taller description takes
    // space from the list instead of moving the whole panel.
    function availableHeight() {
        return Math.max(
            10,
            props.api.renderer.height - Math.floor(props.api.renderer.height / 4) - 9,
        )
    }
    const [dialogHeight, setDialogHeight] = createSignal(availableHeight())
    // Outer padding (2) + gaps (3) + header (1) + footer box (2) = 8.
    const viewportHeight = () => Math.max(1, dialogHeight() - descHeight() - 8)

    function resizeList() {
        setDialogHeight(availableHeight())
    }

    props.api.renderer.on("resize", resizeList)

    function active() {
        return rows()[Math.max(0, Math.min(selected(), rows().length - 1))]
    }

    function move(dir: -1 | 1) {
        const items = rows()
        const total = items.length
        if (total === 0) return
        const nextIndex = (selected() + dir + total) % total
        setSelected(nextIndex)
        const nextRow = items[nextIndex]
        if (nextRow) {
            list?.scrollChildIntoView(`dcp-setting-${nextRow.id}`)
        }
    }

    function applyRow(row: DcpSetting, dir?: -1 | 1) {
        if (row.kind === "info") return
        if (row.kind === "action") return row.onSelect()
        if (row.kind === "cycle") {
            const step = dir ?? 1
            const index = row.values.indexOf(row.value)
            // Clamp instead of wrapping: at 100% (last preset) right/enter
            // stays at 100% rather than rolling over to the first preset.
            const clamped =
                index === -1
                    ? step >= 0
                        ? 0
                        : row.values.length - 1
                    : Math.max(0, Math.min(row.values.length - 1, index + step))
            const next = row.values[clamped]
            if (next !== undefined && next !== row.value) row.onChange(next)
            return
        }
        if (dir === undefined) row.onChange(!row.value)
        else row.onChange(dir === 1 ? true : false)
    }
    function toggle(dir?: -1 | 1) {
        const row = active()
        if (row) applyRow(row, dir)
    }

    // See DetailFrame: focus-gated onKeyDown on the scrollbox, not a global
    // keypress subscription, so arrows reach this dialog on the 2.6.7 host.
    function handleKeyDown(evt: KeyEvent) {
        if (evt.name === "up" || (evt.ctrl && evt.name === "p")) {
            evt.preventDefault()
            move(-1)
        }
        if (evt.name === "down" || (evt.ctrl && evt.name === "n")) {
            evt.preventDefault()
            move(1)
        }
        if (evt.name === "pagedown") {
            evt.preventDefault()
            list?.scrollBy(Math.max(1, viewportHeight() - 2))
        }
        if (evt.name === "pageup") {
            evt.preventDefault()
            list?.scrollBy(-Math.max(1, viewportHeight() - 2))
        }
        if (evt.name === "left") {
            evt.preventDefault()
            toggle(-1)
        }
        if (evt.name === "right") {
            evt.preventDefault()
            toggle(1)
        }
        if (evt.name === "return" || evt.name === "enter") {
            evt.preventDefault()
            toggle()
        }
    }

    const categories = () => {
        const out: Array<{ name: string; items: Array<{ row: DcpSetting; index: number }> }> = []
        rows().forEach((row, index) => {
            const last = out[out.length - 1]
            if (!last || last.name !== row.category)
                out.push({ name: row.category, items: [{ row, index }] })
            else last.items.push({ row, index })
        })
        return out
    }

    return (
        <box
            height={dialogHeight()}
            flexDirection="column"
            paddingLeft={3}
            paddingRight={3}
            paddingTop={1}
            paddingBottom={1}
            gap={1}
        >
            <box flexDirection="row" justifyContent="space-between" flexShrink={0} minHeight={1}>
                <text fg={theme.text} wrapMode="none">
                    <b>Dynamic Context Compression</b>
                </text>
                <text
                    fg={theme.textMuted}
                    flexShrink={0}
                    wrapMode="none"
                    onMouseUp={() => props.api.ui.dialog.clear()}
                >
                    esc
                </text>
            </box>
            <scrollbox
                flexGrow={1}
                flexShrink={1}
                minHeight={0}
                scrollY
                scrollbarOptions={{ visible: false }}
                onKeyDown={handleKeyDown}
                ref={(renderable: ScrollBoxRenderable) => {
                    list = renderable
                    renderable.focusable = true
                    renderable.focus()
                    renderable.once("destroyed", () => props.api.renderer.off("resize", resizeList))
                }}
            >
                <box flexDirection="column">
                    <For each={categories()}>
                        {(group, gi) => (
                            <box flexDirection="column">
                                <box paddingTop={gi() === 0 ? 0 : 1}>
                                    <text fg={theme.textMuted}>
                                        <b>{group.name}</b>
                                    </text>
                                </box>
                                <For each={group.items}>
                                    {(item) => {
                                        const isActive = () => selected() === item.index
                                        const editable = () =>
                                            item.row.kind === "toggle" || item.row.kind === "cycle"
                                        const rawValue = () => {
                                            if (item.row.kind === "toggle")
                                                return item.row.value ? "on" : "off"
                                            if (item.row.kind === "action")
                                                return item.row.value ?? "Open"
                                            return item.row.value
                                        }
                                        const value = () => {
                                            if (editable())
                                                return isActive()
                                                    ? `‹ ${rawValue()} ›`
                                                    : `  ${rawValue()}  `
                                            if (item.row.kind === "action")
                                                return isActive()
                                                    ? `${rawValue()} ↵`
                                                    : `  ${rawValue()}  `
                                            return rawValue()
                                        }
                                        const valueColor = () =>
                                            isActive()
                                                ? (theme.rowActiveValue ?? theme.primary)
                                                : theme.textMuted
                                        return (
                                            <box
                                                id={`dcp-setting-${item.row.id}`}
                                                flexDirection="row"
                                                onMouseUp={() => {
                                                    setSelected(item.index)
                                                    applyRow(item.row)
                                                }}
                                            >
                                                <text
                                                    width={1}
                                                    flexShrink={0}
                                                    fg={theme.rowBar ?? theme.primary}
                                                >
                                                    {isActive() ? "┃" : " "}
                                                </text>
                                                <box
                                                    flexDirection="row"
                                                    flexGrow={1}
                                                    gap={1}
                                                    paddingLeft={1}
                                                    paddingRight={2}
                                                    backgroundColor={
                                                        isActive()
                                                            ? (theme.rowActiveBg ??
                                                              theme.backgroundElement)
                                                            : undefined
                                                    }
                                                >
                                                    <text
                                                        flexGrow={1}
                                                        fg={
                                                            isActive()
                                                                ? (theme.rowActiveText ??
                                                                  theme.text)
                                                                : theme.text
                                                        }
                                                        overflow="hidden"
                                                        wrapMode="none"
                                                    >
                                                        {item.row.title}
                                                    </text>
                                                    <box
                                                        flexShrink={0}
                                                        marginRight={editable() ? -2 : undefined}
                                                    >
                                                        <text fg={valueColor()} wrapMode="none">
                                                            {value()}
                                                        </text>
                                                    </box>
                                                </box>
                                            </box>
                                        )
                                    }}
                                </For>
                            </box>
                        )}
                    </For>
                </box>
            </scrollbox>
            <box
                paddingTop={1}
                flexShrink={0}
                maxHeight={4}
                onSizeChange={function (this: BoxRenderable) {
                    setDescHeight(this.height)
                }}
            >
                <text fg={theme.detailText ?? theme.textMuted} wrapMode="word">
                    {active()?.description ?? " "}
                </text>
            </box>
            <box paddingTop={1} flexShrink={0}>
                <text fg={theme.detailText ?? theme.textMuted}>
                    ↑↓ navigate · wheel/page up/down scroll · ←/→ change · enter select
                </text>
            </box>
        </box>
    )
}
