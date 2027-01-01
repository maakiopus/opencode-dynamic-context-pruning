/** @jsxImportSource @opentui/solid */
import type { Plugin } from "@opencode/plugin/tui"
import type { BoxRenderable } from "@opentui/core"
import { For, Show, createEffect, createSignal, onCleanup } from "solid-js"
import { formatTokenCount } from "../ui/utils"
import { formatRatio } from "../tui/format"
import {
    ContextDialog,
    DcpSettingsDialog,
    type DcpSetting,
    StatsDialog,
    StatusDialog,
} from "../tui/dialogs"
import type { Theme, ViewApi } from "../tui/types"
import { rpc } from "./rpc"
import { panelTheme } from "./theme"

export async function setup(ctx: Plugin.Context) {
    const client = ctx.client.rpc(rpc)
    const options = () => ({ location: ctx.location ?? ctx.data.location.default() })
    async function pluginStatus(): Promise<{ enabled: boolean; commands: boolean }> {
        try {
            const res = await client.status({}, options())
            return { enabled: res.enabled, commands: res.commands ?? res.enabled }
        } catch {
            // A live plugin reload can reconcile the TUI before the server
            // registers this RPC; keep the UI registered for when it is ready.
            return { enabled: true, commands: true }
        }
    }
    const status = await pluginStatus()
    if (!status.enabled) return
    const api: ViewApi = {
        renderer: ctx.renderer,
        theme: {
            get current() {
                return panelTheme(ctx.theme)
            },
        },
        ui: { dialog: { clear: () => ctx.ui.dialog.clear() } },
    }
    function show(render: Parameters<typeof ctx.ui.dialog.show>[0]) {
        // show() replaces the dialog with default size "medium"; resize afterwards.
        ctx.ui.dialog.show(render)
        ctx.ui.dialog.set({ size: "xlarge", centered: true })
    }
    function showMedium(render: Parameters<typeof ctx.ui.dialog.show>[0]) {
        ctx.ui.dialog.show(render)
        ctx.ui.dialog.set({ size: "medium", centered: true })
    }
    async function open(page: "panel" | "context" | "stats" = "panel") {
        const route = ctx.ui.router.current()
        if (route.type !== "session") {
            show(() => (
                <StatusDialog
                    api={api}
                    title="DCP"
                    eyebrow="No session"
                    message="Open a session first."
                />
            ))
            return
        }
        const sessionID = route.sessionID
        try {
            const data = await client.snapshot({ sessionID }, options())
            const back = () => {
                void open()
            }
            if (page === "context") {
                showMedium(() => <ContextDialog api={api} breakdown={data.context} onBack={back} />)
                return
            }
            if (page === "stats") {
                showMedium(() => <StatsDialog api={api} report={data.stats} onBack={back} />)
                return
            }
            openSettings(sessionID, data)
        } catch (cause) {
            error(cause)
        }
    }
    function formatError(cause: unknown): string {
        return cause instanceof Error
            ? cause.message
            : typeof cause === "object" && cause && "message" in cause
              ? String(cause.message)
              : String(cause)
    }
    function error(cause: unknown) {
        show(() => (
            <StatusDialog api={api} title="DCP" eyebrow="DCP Error" message={formatError(cause)} />
        ))
    }
    function errorToast(cause: unknown) {
        toast({
            title: "DCP Error",
            message: formatError(cause),
            variant: "error",
            duration: 5000,
        })
    }
    function presets(current: string, list: string[]): string[] {
        return list.includes(current) ? list : [current, ...list]
    }
    type Snapshot = Awaited<ReturnType<typeof client.snapshot>>
    function openSettings(sessionID: string, snap: Snapshot) {
        const [manual, setManual] = createSignal(snap.manualMode)
        const [cfg, setCfg] = createSignal(snap.settings)
        const settings = (): DcpSetting[] => [
            {
                id: "manual",
                title: "Manual mode",
                description:
                    "This session only, saved with the session. When on, DCP never compresses on its own — compression runs only when you invoke /dcp-compress.",
                category: "Session",
                kind: "toggle",
                value: manual(),
                onChange: (v) => {
                    void client
                        .manual({ sessionID, enabled: v }, options())
                        .then(() => setManual(v))
                        .catch(errorToast)
                },
            },
            {
                id: "showCompression",
                title: "Show compression summaries",
                description:
                    "This session only. Include the generated summary text in DCP notices after a compression, instead of only token counts.",
                category: "Session",
                kind: "toggle",
                value: cfg().showCompression,
                onChange: (v) => {
                    void client
                        .configureSession({ sessionID, showCompression: v }, options())
                        .then(() => setCfg((s) => ({ ...s, showCompression: v })))
                        .catch(errorToast)
                },
            },
            {
                id: "protectUserMessages",
                title: "Protect user messages",
                description:
                    "This session only. Your messages are never compressed away; only assistant and tool content is summarized.",
                category: "Session",
                kind: "toggle",
                value: cfg().protectUserMessages,
                onChange: (v) => {
                    void client
                        .configureSession({ sessionID, protectUserMessages: v }, options())
                        .then(() => setCfg((s) => ({ ...s, protectUserMessages: v })))
                        .catch(errorToast)
                },
            },
            {
                id: "turnProtection",
                title: "Turn protection",
                description:
                    "This session only. Tool outputs from the most recent turns are never pruned, so fresh work stays verbatim.",
                category: "Session",
                kind: "toggle",
                value: cfg().turnProtection,
                onChange: (v) => {
                    void client
                        .configureSession({ sessionID, turnProtection: v }, options())
                        .then(() => setCfg((s) => ({ ...s, turnProtection: v })))
                        .catch(errorToast)
                },
            },
            {
                id: "footerIndicator",
                title: "Footer indicator",
                description:
                    "This session only. Show a context-usage reminder in the prompt footer while a compression nudge is active.",
                category: "Session",
                kind: "toggle",
                value: cfg().footerIndicator,
                onChange: (v) => {
                    void client
                        .configureSession({ sessionID, footerIndicator: v }, options())
                        .then(() => setCfg((s) => ({ ...s, footerIndicator: v })))
                        .catch(errorToast)
                },
            },
            {
                id: "mode",
                title: "Mode",
                description:
                    "'range' compresses spans of messages into one summary; 'message' compresses individual messages with priority labels.",
                category: "Global",
                kind: "cycle",
                value: cfg().compressMode,
                values: ["range", "message"],
                onChange: (v) => {
                    void client
                        .configure({ sessionID, mode: v as "range" | "message" }, options())
                        .then(() =>
                            setCfg((s) => ({ ...s, compressMode: v as "range" | "message" })),
                        )
                        .catch(errorToast)
                },
            },
            {
                id: "min",
                title: "Min context limit",
                description:
                    "At or above this usage DCP starts sending gentle compression reminders. Percentage = share of the model's window.",
                category: "Global",
                kind: "cycle",
                value: String(cfg().minContextLimit),
                values: presets(String(cfg().minContextLimit), [
                    "40%",
                    "50%",
                    "60%",
                    "70%",
                    "80%",
                    "90%",
                    "100%",
                ]),
                onChange: (v) => {
                    void client
                        .configure({ sessionID, minContextLimit: v }, options())
                        .then(() => setCfg((s) => ({ ...s, minContextLimit: v })))
                        .catch(errorToast)
                },
            },
            {
                id: "max",
                title: "Max context limit",
                description:
                    "Above this usage DCP sends strong compression reminders every nudge cycle until compression runs. Percentage = share of the model's window.",
                category: "Global",
                kind: "cycle",
                value: String(cfg().maxContextLimit),
                values: presets(String(cfg().maxContextLimit), [
                    "50%",
                    "60%",
                    "70%",
                    "80%",
                    "90%",
                    "100%",
                ]),
                onChange: (v) => {
                    void client
                        .configure({ sessionID, maxContextLimit: v }, options())
                        .then(() => setCfg((s) => ({ ...s, maxContextLimit: v })))
                        .catch(errorToast)
                },
            },
            {
                id: "nudge",
                title: "Nudge frequency",
                description:
                    "Messages between strong reminders while over the max limit. 1 = remind on every message.",
                category: "Global",
                kind: "cycle",
                value: String(cfg().nudgeFrequency),
                values: presets(String(cfg().nudgeFrequency), ["5", "10", "15", "20", "30", "50"]),
                onChange: (v) => {
                    void client
                        .configure({ sessionID, nudgeFrequency: Number(v) }, options())
                        .then(() => setCfg((s) => ({ ...s, nudgeFrequency: Number(v) })))
                        .catch(errorToast)
                },
            },
            {
                id: "modelInfo",
                title: "Model override",
                description: cfg().modelKey
                    ? `The min/max below apply only to ${cfg().modelKey}, saved under compress.modelMinLimits/modelMaxLimits in dcp.jsonc. Global limits above are unchanged.`
                    : "No model detected for this session yet. Send a message first, then reopen this panel to add a per-model override.",
                category: "Model override",
                kind: "info",
                value: cfg().modelKey
                    ? cfg().modelMinContextLimit !== undefined ||
                      cfg().modelMaxContextLimit !== undefined
                        ? "active"
                        : "not set (using global)"
                    : "no model",
            },
            ...(cfg().modelKey
                ? [
                      {
                          id: "modelMin",
                          title: "Model min context limit",
                          description: `Model override for ${cfg().modelKey} — replaces the global min limit only for this model.`,
                          category: "Model override",
                          kind: "cycle" as const,
                          value: String(cfg().modelMinContextLimit ?? cfg().minContextLimit),
                          values: presets(
                              String(cfg().modelMinContextLimit ?? cfg().minContextLimit),
                              ["40%", "50%", "60%", "70%", "80%", "90%", "100%"],
                          ),
                          onChange: (v: string) => {
                              void client
                                  .configure(
                                      {
                                          sessionID,
                                          modelKey: cfg().modelKey ?? undefined,
                                          modelMinContextLimit: v,
                                      },
                                      options(),
                                  )
                                  .then(() => setCfg((s) => ({ ...s, modelMinContextLimit: v })))
                                  .catch(errorToast)
                          },
                      },
                      {
                          id: "modelMax",
                          title: "Model max context limit",
                          description: `Model override for ${cfg().modelKey} — replaces the global max limit only for this model.`,
                          category: "Model override",
                          kind: "cycle" as const,
                          value: String(cfg().modelMaxContextLimit ?? cfg().maxContextLimit),
                          values: presets(
                              String(cfg().modelMaxContextLimit ?? cfg().maxContextLimit),
                              ["50%", "60%", "70%", "80%", "90%", "100%"],
                          ),
                          onChange: (v: string) => {
                              void client
                                  .configure(
                                      {
                                          sessionID,
                                          modelKey: cfg().modelKey ?? undefined,
                                          modelMaxContextLimit: v,
                                      },
                                      options(),
                                  )
                                  .then(() => setCfg((s) => ({ ...s, modelMaxContextLimit: v })))
                                  .catch(errorToast)
                          },
                      },
                  ]
                : []),
            ...(cfg().modelKey &&
            (cfg().modelMinContextLimit !== undefined || cfg().modelMaxContextLimit !== undefined)
                ? [
                      {
                          id: "modelRemove",
                          title: "Remove model override",
                          description:
                              "Deletes this model's min/max overrides from dcp.jsonc; the global limits apply again. Global settings are not changed.",
                          category: "Model override",
                          kind: "action" as const,
                          value: "Remove",
                          onSelect: () => {
                              void client
                                  .configure(
                                      {
                                          sessionID,
                                          modelKey: cfg().modelKey ?? undefined,
                                          modelMinContextLimit: null,
                                          modelMaxContextLimit: null,
                                      },
                                      options(),
                                  )
                                  .then(() =>
                                      setCfg((s) => ({
                                          ...s,
                                          modelMinContextLimit: undefined,
                                          modelMaxContextLimit: undefined,
                                      })),
                                  )
                                  .catch(errorToast)
                          },
                      },
                  ]
                : []),
            ...(snap.canCompress
                ? [
                      {
                          id: "recover",
                          title: "Recover context",
                          description:
                              "Self-compress older content immediately without waiting for the model; falls back to native /compact if self-compress finds no savings.",
                          category: "Session" as const,
                          kind: "action" as const,
                          value: "Run",
                          onSelect: () => {
                              void client
                                  .recover({ sessionID }, options())
                                  .then((res) => {
                                      toast({
                                          title: "DCP",
                                          message:
                                              res.blocksCreated > 0
                                                  ? `Recovered ~${formatTokenCount(res.savedTokens, true)} tokens across ${res.blocksCreated} block(s)`
                                                  : res.nativeCompaction
                                                    ? "Native compaction started"
                                                    : "No compressible context found",
                                          variant:
                                              res.blocksCreated > 0 || res.nativeCompaction
                                                  ? "success"
                                                  : "warning",
                                          duration: 5000,
                                      })
                                  })
                                  .catch(errorToast)
                          },
                      },
                  ]
                : []),
            {
                id: "context",
                title: "Context",
                description: "Open token usage breakdown for this session",
                category: "Views",
                kind: "action",
                value: "Open",
                onSelect: () => void open("context"),
            },
            {
                id: "statsRow",
                title: "Stats",
                description: "Open compression savings for this session",
                category: "Views",
                kind: "action",
                value: "Open",
                onSelect: () => void open("stats"),
            },
            {
                id: "savedSession",
                title: "Saved this session",
                description: "Tokens saved by compression in this session",
                category: "Info",
                kind: "info",
                value: formatTokenCount(snap.stats.sessionTokens, true),
            },
            {
                id: "savedAllTime",
                title: "Saved all-time",
                description: "Tokens saved across all DCP sessions",
                category: "Info",
                kind: "info",
                value: formatTokenCount(snap.stats.allTime.totalTokens, true),
            },
            {
                id: "command",
                title: "Compression command",
                description: snap.blockedReason ?? "Use /dcp-compress [focus] to compress now",
                category: "Info",
                kind: "info",
                value: snap.canCompress ? "enabled" : "disabled",
            },
        ]
        showMedium(() => <DcpSettingsDialog api={api} settings={settings} />)
    }
    const [sidebarSnapshots, setSidebarSnapshots] = createSignal<Record<string, Snapshot>>({})
    const [sidebarErrors, setSidebarErrors] = createSignal<Record<string, string>>({})
    const sidebarSessionIds = new Set<string>()
    const sidebarCachedSessions = new Set<string>()
    const sidebarLastFetch = new Map<string, number>()
    const sidebarInFlight = new Set<string>()
    const sidebarRequestToken = new Map<string, number>()
    let disposed = false
    function dropSidebarSession(sessionID: string) {
        sidebarSessionIds.delete(sessionID)
        sidebarCachedSessions.delete(sessionID)
        sidebarLastFetch.delete(sessionID)
        sidebarRequestToken.delete(sessionID)
        setSidebarSnapshots((previous) => {
            if (!(sessionID in previous)) return previous
            const next = { ...previous }
            delete next[sessionID]
            return next
        })
        setSidebarErrors((previous) => {
            if (!(sessionID in previous)) return previous
            const next = { ...previous }
            delete next[sessionID]
            return next
        })
    }
    const refreshSidebar = (sessionID: string) => {
        if (disposed || !sidebarSessionIds.has(sessionID) || sidebarInFlight.has(sessionID)) return
        const now = Date.now()
        if (now - (sidebarLastFetch.get(sessionID) ?? 0) < 2000) return
        sidebarLastFetch.set(sessionID, now)
        const token = (sidebarRequestToken.get(sessionID) ?? 0) + 1
        sidebarRequestToken.set(sessionID, token)
        sidebarInFlight.add(sessionID)
        void client
            .snapshot({ sessionID }, options())
            .then((data) => {
                if (disposed || sidebarRequestToken.get(sessionID) !== token) return
                sidebarCachedSessions.add(sessionID)
                setSidebarSnapshots((previous) => ({ ...previous, [sessionID]: data }))
                setSidebarErrors((previous) => {
                    if (!(sessionID in previous)) return previous
                    const next = { ...previous }
                    delete next[sessionID]
                    return next
                })
            })
            .catch((cause) => {
                if (disposed || sidebarRequestToken.get(sessionID) !== token) return
                sidebarCachedSessions.add(sessionID)
                setSidebarErrors((previous) => ({
                    ...previous,
                    [sessionID]: formatError(cause),
                }))
            })
            .finally(() => {
                sidebarInFlight.delete(sessionID)
            })
    }
    const sidebarRefreshTimer = setInterval(() => {
        if (disposed) return
        for (const sessionID of [...sidebarSessionIds]) refreshSidebar(sessionID)
    }, 2500)
    function SidebarStats(props: { sessionID: string }) {
        const [expanded, setExpanded] = createSignal(false)
        const [width, setWidth] = createSignal(24)
        let downHandled = false
        const toggleExpanded = () => setExpanded(!expanded())
        let tracked: string | undefined
        const snap = () => sidebarSnapshots()[props.sessionID] ?? null
        const error = () => sidebarErrors()[props.sessionID]
        const theme = () => panelTheme(ctx.theme)
        const barWidth = () => Math.max(1, Math.floor(width()))
        createEffect(() => {
            const sessionID = props.sessionID
            const isOpen = expanded()
            if (tracked && tracked !== sessionID) {
                dropSidebarSession(tracked)
            } else if (!tracked) {
                for (const cachedID of [...sidebarCachedSessions]) {
                    if (cachedID !== sessionID) dropSidebarSession(cachedID)
                }
                for (const inflightID of [...sidebarRequestToken.keys()]) {
                    if (inflightID !== sessionID) dropSidebarSession(inflightID)
                }
            }
            tracked = sessionID
            if (!isOpen) {
                sidebarSessionIds.delete(sessionID)
                return
            }
            sidebarSessionIds.add(sessionID)
            refreshSidebar(sessionID)
            onCleanup(() => {
                sidebarSessionIds.delete(sessionID)
            })
        })
        const total = () => Math.max(0, snap()?.context.total ?? 0)
        const bar = () => {
            const context = snap()?.context
            const columns = barWidth()
            if (!context || total() <= 0) {
                return [{ text: "░".repeat(columns), color: theme().borderSubtle }]
            }
            const entries = [
                { key: "system", value: context.system, color: theme().accent },
                { key: "user", value: context.user, color: theme().primary },
                { key: "assistant", value: context.assistant, color: theme().success },
                { key: "tools", value: context.tools, color: theme().warning },
            ]
            let remaining = columns
            const parts: Array<{ key: string; text: string; color: Theme["text"] }> = []
            for (const [index, entry] of entries.entries()) {
                const isLast = index === entries.length - 1
                const segmentWidth = isLast
                    ? remaining
                    : Math.min(
                          remaining,
                          Math.round((Math.max(0, entry.value) / total()) * columns),
                      )
                if (segmentWidth > 0) {
                    parts.push({
                        key: entry.key,
                        text: "█".repeat(segmentWidth),
                        color: entry.color,
                    })
                    remaining -= segmentWidth
                }
            }
            if (remaining > 0) {
                parts.push({
                    key: "empty",
                    text: "░".repeat(remaining),
                    color: theme().borderSubtle,
                })
            }
            return parts
        }
        const breakdownRows = () => {
            const context = snap()?.context
            if (!context) return []
            return [
                { label: "System", value: context.system },
                { label: "User", value: context.user },
                { label: "Assistant", value: context.assistant },
                { label: "Tools", value: context.tools },
            ]
        }
        return (
            <box
                width="100%"
                flexDirection="column"
                gap={0}
                onSizeChange={function (this: BoxRenderable) {
                    setWidth(Math.max(1, this.width))
                }}
            >
                <box
                    flexDirection="row"
                    gap={0}
                    onMouseDown={(event: { button?: number }) => {
                        if (event.button !== undefined && event.button !== 0) return
                        downHandled = true
                        toggleExpanded()
                    }}
                    onMouseUp={(event: { button?: number }) => {
                        if (downHandled) {
                            downHandled = false
                            return
                        }
                        if (event.button === undefined || event.button === 0) toggleExpanded()
                    }}
                >
                    <text fg={theme().text} wrapMode="none">
                        {expanded() ? "▼" : "▶"} <b>DCP</b>
                    </text>
                </box>
                <Show when={expanded()}>
                    <Show
                        when={snap()}
                        fallback={
                            <text fg={theme().textMuted} wrapMode="none">
                                {error() ? "Stats unavailable" : "Loading stats…"}
                            </text>
                        }
                    >
                        {(data: () => Snapshot) => (
                            <box width="100%" flexDirection="column" gap={0}>
                                <box flexDirection="row" gap={0}>
                                    <For each={bar()}>
                                        {(part) => <text fg={part.color}>{part.text}</text>}
                                    </For>
                                </box>
                                <box
                                    width="100%"
                                    flexDirection="row"
                                    justifyContent="space-between"
                                >
                                    <text fg={theme().textMuted}>Context</text>
                                    <text fg={theme().textMuted}>~{formatTokenCount(total())}</text>
                                </box>
                                <box
                                    width="100%"
                                    flexDirection="row"
                                    justifyContent="space-between"
                                >
                                    <text fg={theme().textMuted}>Saved</text>
                                    <text fg={theme().textMuted}>
                                        ~{formatTokenCount(data().stats.sessionTokens)}
                                    </text>
                                </box>
                                <box
                                    width="100%"
                                    flexDirection="row"
                                    justifyContent="space-between"
                                >
                                    <text fg={theme().textMuted}>Ratio</text>
                                    <text fg={theme().textMuted}>
                                        {formatRatio(
                                            data().stats.sessionTokens,
                                            data().stats.sessionSummaryTokens,
                                        )}
                                    </text>
                                </box>
                                <box
                                    width="100%"
                                    flexDirection="row"
                                    justifyContent="space-between"
                                >
                                    <text fg={theme().textMuted}>Pruned</text>
                                    <text fg={theme().textMuted}>
                                        {data().context.prunedToolCount +
                                            data().context.prunedMessageCount}{" "}
                                        targets
                                    </text>
                                </box>
                                <box width="100%" flexDirection="column" gap={0}>
                                    <For each={breakdownRows()}>
                                        {(row) => (
                                            <box
                                                width="100%"
                                                flexDirection="row"
                                                justifyContent="space-between"
                                            >
                                                <text fg={theme().textMuted}>{row.label}</text>
                                                <text fg={theme().textMuted}>
                                                    ~{formatTokenCount(row.value)}
                                                </text>
                                            </box>
                                        )}
                                    </For>
                                </box>
                                <Show when={error()}>
                                    <text fg={theme().warning}>Stats stale</text>
                                </Show>
                            </box>
                        )}
                    </Show>
                    <box width="100%" flexDirection="row" flexWrap="wrap" gap={2}>
                        <box onMouseUp={() => void open()}>
                            <text fg={theme().textMuted}>Open panel</text>
                        </box>
                        <box onMouseUp={() => void open("stats")}>
                            <text fg={theme().textMuted}>Stats</text>
                        </box>
                    </box>
                </Show>
            </box>
        )
    }
    const [reminders, setReminders] = createSignal<
        Readonly<Record<string, { text: string; warning: boolean }>>
    >({})
    function ReminderStatus(props: { sessionID?: string }) {
        const entry = () => (props.sessionID ? reminders()[props.sessionID] : undefined)
        return (
            <Show when={entry()}>
                {(value: () => { text: string; warning: boolean }) => (
                    <text
                        fg={
                            value().warning
                                ? panelTheme(ctx.theme).warning
                                : panelTheme(ctx.theme).textMuted
                        }
                        wrapMode="none"
                    >
                        {`◆ ${value().text}`}
                    </text>
                )}
            </Show>
        )
    }
    function toast(notification: {
        title?: string
        message: string
        variant?: "info" | "success" | "warning" | "error"
        duration?: number
        sessionID?: string
    }) {
        const options: Parameters<typeof ctx.ui.toast.show>[0] & { sessionID?: string } = {
            title: notification.title,
            message: notification.message,
            variant: notification.variant,
            duration: notification.duration,
            sessionID: notification.sessionID,
        }
        ctx.ui.toast.show(options)
    }
    // `/dcp` is a server command; the server emits `panel` for a bare invocation.
    // Keeping a TUI slash command as well would list `/dcp` twice in prompt autocomplete.
    // Footer indicator and notify toasts are command-independent and stay
    // registered when commands are disabled; only the palette entry below is
    // gated. The server emits `panel` only from its commands-enabled handler,
    // so this listener needs no gate.
    const unsubscribers = [
        client.events.on("panel", (event) => {
            const route = ctx.ui.router.current()
            if (route.type !== "session" || route.sessionID !== event.data.sessionID) return
            void open(event.data.page ?? "panel")
        }),
        client.events.on("notify", (event) => {
            // Server posts transcript notices via session.synthetic; this is
            // only a fallback for payloads without a session.
            toast(event.data)
        }),
        client.events.on("nudge", (event) => {
            const { sessionID, text, warning } = event.data
            setReminders((previous) => {
                const next = { ...previous }
                if (text) next[sessionID] = { text, warning: !!warning }
                else delete next[sessionID]
                return next
            })
        }),
    ]
    const unregisterFooter = ctx.ui.slot({
        append: "prompt.footer.status",
        render: ({ sessionID }) => <ReminderStatus sessionID={sessionID} />,
    })
    const unregisterSidebar = ctx.ui.slot({
        append: "sidebar.content",
        render: (props) => <SidebarStats sessionID={props.sessionID} />,
    })
    const unregisterApp = status.commands
        ? ctx.ui.slot({
              append: "app",
              render() {
                  ctx.keymap.layer(() => ({
                      mode: "global",
                      commands: [
                          {
                              id: "dcp.panel",
                              title: "DCP",
                              description: "Open DCP panel",
                              group: "DCP",
                              palette: true,
                              run: () => open(),
                          },
                      ],
                  }))
                  return null
              },
          })
        : undefined
    return () => {
        disposed = true
        clearInterval(sidebarRefreshTimer)
        sidebarSessionIds.clear()
        sidebarCachedSessions.clear()
        sidebarLastFetch.clear()
        sidebarInFlight.clear()
        sidebarRequestToken.clear()
        setSidebarSnapshots({})
        setSidebarErrors({})
        unregisterFooter()
        unregisterSidebar()
        unregisterApp?.()
        for (const unsubscribe of unsubscribers) unsubscribe()
    }
}
