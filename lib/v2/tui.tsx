/** @jsxImportSource @opentui/solid */
import type { Plugin } from "@opencode/plugin/tui"
import { Show, createSignal } from "solid-js"
import { formatTokenCount } from "../ui/utils"
import { ContextDialog, StatsDialog, StatusDialog } from "../tui/dialogs"
import type { ViewApi } from "../tui/types"
import { rpc } from "./rpc"
import { panelTheme } from "./theme"

export async function setup(ctx: Plugin.Context) {
    const client = ctx.client.rpc(rpc)
    const options = () => ({ location: ctx.location ?? ctx.data.location.default() })
    async function commandsEnabled() {
        try {
            return (await client.status({}, options())).enabled
        } catch {
            // A live plugin reload can reconcile the TUI before the server
            // registers this RPC; keep the UI registered for when it is ready.
            return true
        }
    }
    if (!(await commandsEnabled())) return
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
        ctx.ui.dialog.set({ size: "xlarge" })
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
                show(() => <ContextDialog api={api} breakdown={data.context} onBack={back} />)
                return
            }
            if (page === "stats") {
                show(() => <StatsDialog api={api} report={data.stats} onBack={back} />)
                return
            }
            await openSettings(sessionID)
        } catch (cause) {
            error(cause)
        }
    }
    type SelectOptions = Parameters<typeof ctx.ui.dialog.select>[0] & {
        actions?: Array<{
            title: string
            bind?: string
            selection?: "required" | "none"
            onTrigger: (value?: string) => void
        }>
    }
    type PanelRow = {
        id: string
        title: string
        category: string
        value: string
        values?: string[]
        set?: (value: string) => Promise<unknown>
        open?: () => void
    }
    function boolRow(
        id: string,
        title: string,
        category: string,
        enabled: boolean,
        set: (enabled: boolean) => Promise<unknown>,
    ): PanelRow {
        return {
            id,
            title,
            category,
            value: enabled ? "on" : "off",
            values: ["off", "on"],
            set: (value) => set(value === "on"),
        }
    }
    function presets(current: string, list: string[]): string[] {
        return list.includes(current) ? list : [current, ...list]
    }
    function error(cause: unknown) {
        const message =
            cause instanceof Error
                ? cause.message
                : typeof cause === "object" && cause && "message" in cause
                  ? String(cause.message)
                  : String(cause)
        show(() => <StatusDialog api={api} title="DCP" eyebrow="DCP Error" message={message} />)
    }
    async function openSettings(sessionID: string) {
        const select = ctx.ui.dialog.select as (
            options: SelectOptions,
        ) => Promise<string | undefined>
        let selected: string | undefined
        while (true) {
            try {
                const data = await client.snapshot({ sessionID }, options())
                const s = data.settings
                const rows: PanelRow[] = [
                    boolRow("manual", "Manual mode", "Session", data.manualMode, (enabled) =>
                        client.manual({ sessionID, enabled }, options()),
                    ),
                    boolRow(
                        "showCompression",
                        "Show compression summaries",
                        "Session",
                        s.showCompression,
                        (enabled) =>
                            client.configure({ sessionID, showCompression: enabled }, options()),
                    ),
                    boolRow(
                        "protectUserMessages",
                        "Protect user messages",
                        "Session",
                        s.protectUserMessages,
                        (enabled) =>
                            client.configure(
                                { sessionID, protectUserMessages: enabled },
                                options(),
                            ),
                    ),
                    boolRow(
                        "turnProtection",
                        "Turn protection",
                        "Session",
                        s.turnProtection,
                        (enabled) =>
                            client.configure({ sessionID, turnProtection: enabled }, options()),
                    ),
                    boolRow(
                        "footerIndicator",
                        "Footer indicator",
                        "Session",
                        s.footerIndicator,
                        (enabled) =>
                            client.configure({ sessionID, footerIndicator: enabled }, options()),
                    ),
                    {
                        id: "mode",
                        title: "Mode",
                        category: "Compression",
                        value: s.compressMode,
                        values: ["range", "message"],
                        set: (value) =>
                            client.configure(
                                { sessionID, mode: value as "range" | "message" },
                                options(),
                            ),
                    },
                    {
                        id: "min",
                        title: "Min context limit",
                        category: "Compression",
                        value: String(s.minContextLimit),
                        values: presets(String(s.minContextLimit), ["40%", "50%", "60%", "70%"]),
                        set: (value) =>
                            client.configure({ sessionID, minContextLimit: value }, options()),
                    },
                    {
                        id: "max",
                        title: "Max context limit",
                        category: "Compression",
                        value: String(s.maxContextLimit),
                        values: presets(String(s.maxContextLimit), ["50%", "60%", "70%", "80%"]),
                        set: (value) =>
                            client.configure({ sessionID, maxContextLimit: value }, options()),
                    },
                    {
                        id: "nudge",
                        title: "Nudge frequency",
                        category: "Compression",
                        value: `${s.nudgeFrequency} msgs`,
                        values: presets(String(s.nudgeFrequency), [
                            "5",
                            "10",
                            "15",
                            "20",
                            "30",
                            "50",
                        ]),
                        set: (value) =>
                            client.configure(
                                { sessionID, nudgeFrequency: Number(value) },
                                options(),
                            ),
                    },
                    {
                        id: "context",
                        title: "Context",
                        category: "Views",
                        value: "Open",
                        open: () => void open("context"),
                    },
                    {
                        id: "stats",
                        title: "Stats",
                        category: "Views",
                        value: "Open",
                        open: () => void open("stats"),
                    },
                    {
                        id: "savedSession",
                        title: "Saved this session",
                        category: "Info",
                        value: formatTokenCount(data.stats.sessionTokens, true),
                    },
                    {
                        id: "savedAllTime",
                        title: "Saved all-time",
                        category: "Info",
                        value: formatTokenCount(data.stats.allTime.totalTokens, true),
                    },
                    {
                        id: "command",
                        title: "Compression command",
                        category: "Info",
                        value: data.canCompress ? "enabled" : "disabled",
                    },
                ]
                let pending: { id: string; dir: 1 | -1 } | undefined
                const choice = await select({
                    title: "DCP Settings",
                    placeholder: "Search DCP settings",
                    current: selected,
                    options: rows.map((row) => ({
                        title: row.title,
                        category: row.category,
                        footer: row.value,
                        value: row.id,
                    })),
                    actions: [
                        {
                            title: "Previous value",
                            bind: "left",
                            selection: "required",
                            onTrigger: (value) => {
                                pending = { id: String(value), dir: -1 }
                                ctx.ui.dialog.clear()
                            },
                        },
                        {
                            title: "Next value",
                            bind: "right",
                            selection: "required",
                            onTrigger: (value) => {
                                pending = { id: String(value), dir: 1 }
                                ctx.ui.dialog.clear()
                            },
                        },
                    ],
                })
                if (pending) {
                    selected = pending.id
                    const target = rows.find((item) => item.id === pending!.id)
                    if (target) await cycleRow(target, pending.dir)
                    continue
                }
                if (choice === undefined) return
                selected = choice
                const row = rows.find((item) => item.id === choice)
                if (!row) return
                if (row.open) {
                    row.open()
                    return
                }
                await cycleRow(row, 1)
            } catch (cause) {
                error(cause)
                return
            }
        }
    }
    function cycleRow(row: PanelRow, dir: 1 | -1): Promise<unknown> | undefined {
        if (!row.set || !row.values || row.values.length === 0) return
        const index = row.values.indexOf(row.value)
        const next = row.values[(index + dir + row.values.length) % row.values.length]
        if (next === row.value) return
        return row.set(next)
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
    ctx.ui.slot({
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
    return () => {
        unregisterFooter()
        for (const unsubscribe of unsubscribers) unsubscribe()
    }
}
