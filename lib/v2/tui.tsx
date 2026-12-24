/** @jsxImportSource @opentui/solid */
import type { Plugin } from "@opencode/plugin/tui"
import { Show, createSignal } from "solid-js"
import { ContextDialog, PanelDialog, StatsDialog, StatusDialog } from "../tui/dialogs"
import type { ViewApi } from "../tui/types"
import { rpc } from "./rpc"
import { panelTheme } from "./theme"

// session.synthetic exists on the host client (OpenCode 2.4.x); the plugin
// types pinned here predate it, so reach it through a narrow cast.
type SyntheticSessionClient = {
    session: {
        synthetic(input: {
            sessionID: string
            text: string
            description?: string
            delivery?: "steer" | "queue"
            resume?: boolean
            metadata?: Record<string, unknown>
        }): Promise<unknown>
    }
}

export async function setup(ctx: Plugin.Context) {
    const client = ctx.client.rpc(rpc)
    const syntheticSession = ctx.client as unknown as SyntheticSessionClient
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
            if (page === "context")
                show(() => <ContextDialog api={api} breakdown={data.context} onBack={back} />)
            else if (page === "stats")
                show(() => <StatsDialog api={api} report={data.stats} onBack={back} />)
            else
                show(() => (
                    <PanelDialog
                        api={api}
                        manualMode={data.manualMode}
                        canCompress={data.canCompress}
                        blockedReason={data.blockedReason}
                        onContext={() => {
                            void open("context")
                        }}
                        onStats={() => {
                            void open("stats")
                        }}
                        onManual={(enabled) => {
                            void client
                                .manual({ sessionID, enabled }, options())
                                .then(back)
                                .catch(error)
                        }}
                    />
                ))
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
            const notification = event.data
            const route = ctx.ui.router.current()
            if (
                !notification.sessionID ||
                route.type !== "session" ||
                route.sessionID !== notification.sessionID
            ) {
                toast(notification)
                return
            }
            // Send the summary into the transcript as a synthetic notice: the
            // TUI renders only its description, as one collapsible line like
            // "Instructions updated". resume:false keeps it from starting a
            // new turn; the short text is also what the model receives.
            const description = notification.description ?? notification.message
            void syntheticSession.session
                .synthetic({
                    sessionID: notification.sessionID,
                    text: description,
                    description,
                    delivery: "steer",
                    resume: false,
                    metadata: { source: "dcp" },
                })
                .catch(() => toast(notification))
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
