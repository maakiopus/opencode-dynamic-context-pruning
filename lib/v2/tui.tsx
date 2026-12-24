/** @jsxImportSource @opentui/solid */
import type { Plugin } from "@opencode/plugin/tui"
import { Show, createSignal } from "solid-js"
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

            const choice = await ctx.ui.dialog.select({
                title: "DCP",
                options: [
                    {
                        title: `Manual mode: ${data.manualMode ? "On" : "Off"}`,
                        value: "manual",
                        description: "Require /dcp-compress to trigger compression",
                        category: "Session",
                    },
                    {
                        title: `Show compression summaries: ${data.settings.showCompression ? "On" : "Off"}`,
                        value: "showCompression",
                        description: "Show compression details in DCP notices",
                        category: "Session",
                    },
                    {
                        title: `Protect user messages: ${data.settings.protectUserMessages ? "On" : "Off"}`,
                        value: "protectUserMessages",
                        description: "Never compress user prompts",
                        category: "Session",
                    },
                    {
                        title: `Turn protection: ${data.settings.turnProtection ? "On" : "Off"}`,
                        value: "turnProtection",
                        description: "Keep recent turns from being compressed",
                        category: "Session",
                    },
                    {
                        title: "Context",
                        value: "context",
                        description: `Token usage · ${Math.max(0, data.context.total).toLocaleString()} tokens`,
                        category: "Views",
                    },
                    {
                        title: "Stats",
                        value: "stats",
                        description: `${data.stats.sessionTokens.toLocaleString()} tokens saved this session`,
                        category: "Views",
                    },
                    {
                        title: `Mode: ${data.settings.compressMode}`,
                        value: "mode",
                        description: `${String(data.settings.minContextLimit)} min · ${String(data.settings.maxContextLimit)} max · nudge every ${data.settings.nudgeFrequency} msgs`,
                        category: "Info",
                        disabled: true,
                    },
                    {
                        title: `Compression command: ${data.canCompress ? "enabled" : "disabled"}`,
                        value: "command",
                        description: data.blockedReason ?? "Use /dcp-compress [focus]",
                        category: "Info",
                        disabled: true,
                    },
                ],
            })

            if (!choice) return
            if (choice === "context") return void open("context")
            if (choice === "stats") return void open("stats")
            if (choice === "manual") {
                await client.manual({ sessionID, enabled: !data.manualMode }, options())
                return void open()
            }
            if (choice === "showCompression") {
                await client.configure({ sessionID, showCompression: !data.settings.showCompression }, options())
                return void open()
            }
            if (choice === "protectUserMessages") {
                await client.configure({ sessionID, protectUserMessages: !data.settings.protectUserMessages }, options())
                return void open()
            }
            if (choice === "turnProtection") {
                await client.configure({ sessionID, turnProtection: !data.settings.turnProtection }, options())
                return void open()
            }
        } catch (cause) {
            error(cause)
        }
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
    const [reminders, setReminders] = createSignal<Readonly<Record<string, string>>>({})
    function ReminderStatus(props: { sessionID?: string }) {
        const text = () => (props.sessionID ? reminders()[props.sessionID] : undefined)
        return (
            <Show when={text()}>
                {(value: () => string) => (
                    <text fg={panelTheme(ctx.theme).textMuted} wrapMode="none">
                        {`◆ ${value()}`}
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
            const { sessionID, description } = event.data
            setReminders((previous) => {
                const next = { ...previous }
                if (description) next[sessionID] = description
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
