/** @jsxImportSource @opentui/solid */

import { createSignal, For } from "solid-js"
import { useKeyboard } from "@opentui/solid"
import type { analyzeContextTokens } from "../commands/context"
import { formatTokenCount } from "../ui/utils"
import { formatDuration, formatRatio } from "./format"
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

export function ContextDialog(props: {
    api: ViewApi
    breakdown: ReturnType<typeof analyzeContextTokens>
    onBack: () => void
}) {
    const theme = props.api.theme.current
    const breakdown = props.breakdown
    const total = Math.max(0, breakdown.total)
    const activePruned = breakdown.prunedToolCount + breakdown.prunedMessageCount

    return (
        <DcpFrame api={props.api} title="Context" eyebrow="DCP" onBack={props.onBack}>
            <Card theme={theme} title="Current">
                <Metric
                    theme={theme}
                    label="Total in context"
                    value={`~${formatTokenCount(total)}`}
                    hint="tokens"
                />
                <Metric
                    theme={theme}
                    label="Tools in context"
                    value={`${breakdown.toolsInContextCount}`}
                />
                <Metric theme={theme} label="Active pruned targets" value={`${activePruned}`} />
                <Metric
                    theme={theme}
                    label="Tokens pruned"
                    value={`~${formatTokenCount(breakdown.prunedTokens)}`}
                    hint="tokens"
                />
            </Card>
            <Card theme={theme} title="Breakdown">
                <Progress
                    theme={theme}
                    label="System"
                    value={breakdown.system}
                    total={total}
                    color="primary"
                    detail={`~${formatTokenCount(breakdown.system)} tokens`}
                />
                <Progress
                    theme={theme}
                    label="User"
                    value={breakdown.user}
                    total={total}
                    color="primary"
                    detail={`~${formatTokenCount(breakdown.user)} tokens`}
                />
                <Progress
                    theme={theme}
                    label="Assistant"
                    value={breakdown.assistant}
                    total={total}
                    color="primary"
                    detail={`~${formatTokenCount(breakdown.assistant)} tokens`}
                />
                <Progress
                    theme={theme}
                    label={`Tools (${breakdown.toolsInContextCount})`}
                    value={breakdown.tools}
                    total={total}
                    color="primary"
                    detail={`~${formatTokenCount(breakdown.tools)} tokens`}
                />
            </Card>
        </DcpFrame>
    )
}

export function StatsDialog(props: { api: ViewApi; report: StatsReport; onBack: () => void }) {
    const theme = props.api.theme.current
    const ratio = formatRatio(props.report.sessionTokens, props.report.sessionSummaryTokens)
    return (
        <DcpFrame api={props.api} title="Stats" eyebrow="DCP" onBack={props.onBack}>
            <Card theme={theme} title="Session">
                <Metric
                    theme={theme}
                    label="Tokens saved"
                    value={`~${formatTokenCount(props.report.sessionTokens)}`}
                    hint="tokens"
                />
                <Metric
                    theme={theme}
                    label="Summary size"
                    value={`~${formatTokenCount(props.report.sessionSummaryTokens)}`}
                    hint="tokens"
                />
                <Metric theme={theme} label="Compression ratio" value={ratio} />
                <Metric
                    theme={theme}
                    label="Compression time"
                    value={formatDuration(props.report.sessionDurationMs)}
                />
                <Metric theme={theme} label="Tools pruned" value={`${props.report.sessionTools}`} />
                <Metric
                    theme={theme}
                    label="Messages pruned"
                    value={`${props.report.sessionMessages}`}
                />
            </Card>
            <Card theme={theme} title="All time">
                <Metric
                    theme={theme}
                    label="Tokens saved"
                    value={`~${formatTokenCount(props.report.allTime.totalTokens)}`}
                    hint="tokens"
                />
                <Metric
                    theme={theme}
                    label="Tools pruned"
                    value={`${props.report.allTime.totalTools}`}
                />
                <Metric
                    theme={theme}
                    label="Messages pruned"
                    value={`${props.report.allTime.totalMessages}`}
                />
                <Metric
                    theme={theme}
                    label="Sessions with DCP history"
                    value={`${props.report.allTime.sessionCount}`}
                />
            </Card>
        </DcpFrame>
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
                    hint="msgs"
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
    const track = enabled ? theme.success : theme.error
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
          kind: "toggle"
          value: boolean
          onChange: (value: boolean) => void
      }
    | {
          id: string
          title: string
          category: string
          kind: "action"
          value?: string
          onSelect: () => void
      }
    | {
          id: string
          title: string
          category: string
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
    const labelWidth = 28
    const valueWidth = 10

    function active() {
        return rows()[Math.max(0, Math.min(selected(), rows().length - 1))]
    }

    function move(dir: -1 | 1) {
        const total = rows().length
        if (total === 0) return
        setSelected((i) => (i + dir + total) % total)
    }

    function toggle(dir?: -1 | 1) {
        const row = active()
        if (!row || row.kind === "info") return
        if (row.kind === "action") {
            row.onSelect()
            return
        }
        if (dir === undefined) row.onChange(!row.value)
        else row.onChange(dir === 1 ? true : false)
    }

    useKeyboard((evt) => {
        if (evt.name === "up" || (evt.ctrl && evt.name === "p")) {
            evt.preventDefault()
            move(-1)
        }
        if (evt.name === "down" || (evt.ctrl && evt.name === "n")) {
            evt.preventDefault()
            move(1)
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
    })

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
        <DcpFrame api={props.api} eyebrow="DCP" title="Settings">
            <box flexDirection="column" gap={1}>
                <For each={categories()}>
                    {(group) => (
                        <box flexDirection="column">
                            <text fg={theme.textMuted}>
                                <b>{group.name}</b>
                            </text>
                            <For each={group.items}>
                                {(item) => {
                                    const isActive = () => selected() === item.index
                                    const value = () => {
                                        if (item.row.kind === "toggle")
                                            return item.row.value ? "On" : "Off"
                                        if (item.row.kind === "action")
                                            return item.row.value ?? "Open"
                                        return item.row.value
                                    }
                                    const valueColor = () => {
                                        if (item.row.kind === "info") return theme.textMuted
                                        if (item.row.kind === "toggle")
                                            return item.row.value ? theme.success : theme.textMuted
                                        return theme.primary
                                    }
                                    return (
                                        <box
                                            flexDirection="row"
                                            backgroundColor={
                                                isActive() ? theme.backgroundElement : undefined
                                            }
                                            paddingLeft={1}
                                            paddingRight={1}
                                            onMouseUp={() => {
                                                setSelected(item.index)
                                                toggle()
                                            }}
                                        >
                                            <box width={labelWidth}>
                                                <text
                                                    fg={isActive() ? theme.text : theme.textMuted}
                                                >
                                                    {item.row.title}
                                                </text>
                                            </box>
                                            <box width={valueWidth}>
                                                <text fg={valueColor()}>
                                                    <b>{value()}</b>
                                                </text>
                                            </box>
                                        </box>
                                    )
                                }}
                            </For>
                        </box>
                    )}
                </For>
                <box paddingTop={1}>
                    <text fg={theme.textMuted}>↑↓ select · ←→/enter change · esc close</text>
                </box>
            </box>
        </DcpFrame>
    )
}
