/** @jsxImportSource @opentui/solid */
import type { Plugin } from "@opencode/plugin/tui"
import { Show, createSignal } from "solid-js"
import { formatTokenCount } from "../ui/utils"
import {
    ContextDialog,
    DcpSettingsDialog,
    type DcpSetting,
    StatsDialog,
    StatusDialog,
} from "../tui/dialogs"
import type { ViewApi } from "../tui/types"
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
                    "Require /dcp-compress to trigger compression manually (saved per session)",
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
                description: "Show compression summaries in DCP notices (runtime)",
                category: "Runtime",
                kind: "toggle",
                value: cfg().showCompression,
                onChange: (v) => {
                    void client
                        .configure({ sessionID, showCompression: v }, options())
                        .then(() => setCfg((s) => ({ ...s, showCompression: v })))
                        .catch(errorToast)
                },
            },
            {
                id: "protectUserMessages",
                title: "Protect user messages",
                description: "Never compress user prompt messages (runtime)",
                category: "Runtime",
                kind: "toggle",
                value: cfg().protectUserMessages,
                onChange: (v) => {
                    void client
                        .configure({ sessionID, protectUserMessages: v }, options())
                        .then(() => setCfg((s) => ({ ...s, protectUserMessages: v })))
                        .catch(errorToast)
                },
            },
            {
                id: "turnProtection",
                title: "Turn protection",
                description: "Keep recent turns from being compressed (runtime)",
                category: "Runtime",
                kind: "toggle",
                value: cfg().turnProtection,
                onChange: (v) => {
                    void client
                        .configure({ sessionID, turnProtection: v }, options())
                        .then(() => setCfg((s) => ({ ...s, turnProtection: v })))
                        .catch(errorToast)
                },
            },
            {
                id: "footerIndicator",
                title: "Footer indicator",
                description: "Warn in the prompt footer while a nudge is active (runtime)",
                category: "Runtime",
                kind: "toggle",
                value: cfg().footerIndicator,
                onChange: (v) => {
                    void client
                        .configure({ sessionID, footerIndicator: v }, options())
                        .then(() => setCfg((s) => ({ ...s, footerIndicator: v })))
                        .catch(errorToast)
                },
            },
            {
                id: "mode",
                title: "Mode",
                description: "range spans or message-by-message compression (runtime)",
                category: "Compression",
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
                description: "Token threshold where compression reminders start (runtime)",
                category: "Compression",
                kind: "cycle",
                value: String(cfg().minContextLimit),
                values: presets(String(cfg().minContextLimit), ["40%", "50%", "60%", "70%"]),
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
                description: "Token threshold for strong compression reminders (runtime)",
                category: "Compression",
                kind: "cycle",
                value: String(cfg().maxContextLimit),
                values: presets(String(cfg().maxContextLimit), ["50%", "60%", "70%", "80%"]),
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
                description: "Messages between context-limit reminders (runtime)",
                category: "Compression",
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
        unregisterFooter()
        unregisterApp?.()
        for (const unsubscribe of unsubscribers) unsubscribe()
    }
}
