import type { Plugin } from "@opencode/plugin"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { getConfig } from "../config"
import { Logger } from "../logger"
import { PromptStore } from "../prompts/store"
import { createCompressMessageTool, createCompressRangeTool } from "../compress"
import { attachCompressionDuration } from "../compress/state"
import { createCommandExecuteHandler, createSystemPromptHandler } from "../hooks"
import {
    createSessionState,
    ensureSessionInitialized,
    checkSession,
    saveSessionState,
    syncToolCache,
    type SessionState,
} from "../state"
import { assignMessageRefs } from "../message-ids"
import { applyPendingManualTrigger } from "../commands/manual"
import {
    buildPriorityMap,
    buildToolIdList,
    injectCompressNudges,
    injectMessageIds,
    injectExtendedSubAgentResults,
    prune,
    stripHallucinations,
    syncCompressionBlocks,
} from "../messages"
import {
    cleanChatCompletionsStream,
    cleanResponsesEvent,
    cleanResponsesStream,
} from "../messages/utils"
import { countTokens, getCurrentTokenUsage } from "../token-utils"
import { matchesGlob } from "../protected-patterns"
import { history, project } from "./messages"
import { analyzeContextTokens } from "../commands/context"
import { buildStatsReport } from "../commands/stats"
import { rpc, type NotifyPayload } from "./rpc"
import { formatContextFooter, formatNudgeDescription, report } from "./report"

export { report }

export async function setup(ctx: Plugin.Context) {
    const warnings = {
        tui: {
            showToast: async (input: { body: { message: string } }) => {
                console.warn(`DCP: ${input.body.message}`)
            },
        },
    }
    const config = getConfig({ directory: ctx.location.directory, client: warnings })
    if (!config.enabled) {
        await ctx.rpc.register(
            { ...rpc, methods: { status: rpc.methods.status } },
            { status: async () => ({ enabled: false }) },
        )
        return
    }
    const logger = new Logger(config.debug)
    const prompts = new PromptStore(
        logger,
        ctx.location.directory,
        config.experimental.customPrompts,
        "compact",
    )
    const sessions = new Map<string, SessionState>()
    const queues = new Map<string, Promise<unknown>>()
    const limits = new Map<string, number>()
    const aliases: Record<string, string> = {
        task: "subagent",
        bash: "shell",
        apply_patch: "patch",
    }
    for (const list of [
        config.compress.protectedTools,
        config.commands.protectedTools,
        config.strategies.deduplication.protectedTools,
        config.strategies.purgeErrors.protectedTools,
    ]) {
        for (const name of [...list])
            if (aliases[name] && !list.includes(aliases[name]!)) list.push(aliases[name]!)
    }

    function serial<T>(sessionID: string, operation: () => Promise<T>): Promise<T> {
        const pending = (queues.get(sessionID) ?? Promise.resolve()).catch(() => {}).then(operation)
        queues.set(sessionID, pending)
        void pending
            .finally(() => {
                if (queues.get(sessionID) === pending) queues.delete(sessionID)
            })
            .catch(() => {})
        return pending
    }

    let notify: ((payload: NotifyPayload) => Promise<void>) | null = null
    let emitPanel:
        ((sessionID: string, page?: "panel" | "context" | "stats") => Promise<void>) | null = null
    let emitNudge:
        ((sessionID: string, text: string | null, warning?: boolean) => Promise<void>) | null = null
    let emitReminder: ((sessionID: string, text: string) => Promise<void>) | null = null
    const lastFooter = new Map<string, string>()
    const pendingNudgeNotice = new Map<string, { key: string; text: string }>()
    const consumedNudgeNotice = new Map<string, string>()

    async function postIgnoredMessage(sessionID: string, text: string) {
        const servicePath = join(
            process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
            "opencode",
            "service.json",
        )
        const raw = await readFile(servicePath, "utf8")
        const service = JSON.parse(raw) as { url?: string; password?: string }
        if (!service.url) throw new Error("OpenCode service URL missing")
        const headers = service.password
            ? {
                  authorization: `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`,
              }
            : undefined
        const client = createOpencodeClient({ baseUrl: service.url, headers })
        await client.session.prompt({
            path: { id: sessionID },
            body: { noReply: true, parts: [{ type: "text", text, ignored: true }] },
        })
    }

    const client = {
        session: {
            get: async ({ path }: { path: { id: string } }) => ({
                data: await ctx.session.get({ sessionID: path.id }),
            }),
            messages: async ({ path }: { path: { id: string } }) => {
                const [entries, session] = await Promise.all([
                    ctx.session.context({ sessionID: path.id }),
                    ctx.session.get({ sessionID: path.id }),
                ])
                return { data: history(entries, session) }
            },
            prompt: async (input: {
                path: { id: string }
                body: { parts: Array<{ text: string }> }
            }) =>
                report(
                    logger,
                    input.body.parts.map((part) => part.text).join("\n"),
                    input.path.id,
                    undefined,
                    notify,
                ),
        },
        tui: {
            showToast: async (input: {
                body: Pick<NotifyPayload, "title" | "message" | "variant" | "duration">
            }) => report(logger, input.body.message, undefined, input.body, notify),
        },
    }

    async function load(sessionID: string, agentID?: string) {
        const [session, entries] = await Promise.all([
            ctx.session.get({ sessionID }),
            ctx.session.context({ sessionID }),
        ])
        const selected =
            agentID ??
            session.agent ??
            entries.findLast((entry) => entry.type === "assistant")?.agent
        if (!selected) throw new Error("DCP commands require a session with a selected agent")
        const { data: agent } = await ctx.agent.get({ agentID: selected })
        let state = sessions.get(sessionID)
        if (!state) {
            state = createSessionState("compact")
            sessions.set(sessionID, state)
        }
        const messages = history(entries, session)
        await ensureSessionInitialized(
            client,
            state,
            sessionID,
            logger,
            messages,
            config.manualMode.enabled,
        )
        await checkSession(client, state, logger, messages, config.manualMode.enabled)
        const rule = [...agent.permissions, ...(session.permissions ?? [])].findLast(
            (rule) => matchesGlob("compress", rule.action) && matchesGlob("*", rule.resource),
        )
        state.compressPermission =
            config.compress.permission === "deny"
                ? "deny"
                : rule?.effect === "deny"
                  ? "deny"
                  : config.compress.permission === "ask" || rule?.effect === "ask"
                    ? "ask"
                    : "allow"
        return { state, entries, session, messages }
    }

    function allowed(state: SessionState) {
        if (state.isSubAgent && !config.experimental.allowSubAgents)
            throw new Error("DCP compression is disabled in subagents")
        if (state.compressPermission === "deny") throw new Error("DCP compression is denied")
    }

    // permission.assert exists from OpenCode 2.0.29; the plugin types used here predate it.
    const permission = ctx.permission as typeof ctx.permission & {
        assert?: (input: {
            sessionID: string
            agent?: string
            action: string
            resources: string[]
            save?: string[]
            source?: { type: "tool"; messageID: string; id: string }
        }) => Promise<void>
    }

    await ctx.model.transform((editor) => {
        limits.clear()
        for (const model of editor.list())
            limits.set(`${model.providerID}/${model.id}`, model.limit.context)
    })
    // Models echo DCP's tags at the end of their replies. V2 has no hook for finished text,
    // so the reply is cleaned on the wire for both Responses and Chat Completions streams.
    await ctx.session.hook("http.response", (event) => {
        if (!event.response.body) return
        const pathname = new URL(event.request.url).pathname
        if (pathname.endsWith("/responses")) {
            event.response = new Response(cleanResponsesStream(event.response.body), event.response)
            return
        }
        if (pathname.endsWith("/chat/completions")) {
            event.response = new Response(
                cleanChatCompletionsStream(event.response.body),
                event.response,
            )
        }
    })
    // experimental.ws.receive exists from OpenCode 2.0.6; the plugin types used here predate it.
    const sockets = ctx.session as unknown as {
        hook(
            name: "experimental.ws.receive",
            callback: (event: { frame: string }) => void,
        ): Promise<unknown>
    }
    await sockets.hook("experimental.ws.receive", (event) => {
        event.frame = cleanResponsesEvent(event.frame)
    })
    for (const kind of ["context", "compaction"] as const)
        await ctx.session.hook(kind, (event) =>
            serial(event.sessionID, async () => {
                const { state, entries, session, messages } = await load(
                    event.sessionID,
                    event.agent,
                )
                if (state.isSubAgent && !config.experimental.allowSubAgents) {
                    delete event.tools?.compress
                    return
                }
                if (state.compressPermission === "deny") delete event.tools?.compress
                state.modelContextLimit = limits.get(`${event.model.providerID}/${event.model.id}`)
                state.systemPromptTokens = countTokens(
                    event.system.map((part) => part.text).join("\n"),
                )
                const view = project(event.messages, entries, {
                    ...session,
                    agent: event.agent,
                    model: event.model,
                })
                stripHallucinations(view.messages, state.idFormat)
                assignMessageRefs(state, view.messages)
                // Compaction may select only a prefix; block origins can be in the retained tail.
                syncCompressionBlocks(state, logger, messages)
                syncToolCache(state, config, logger, view.messages)
                buildToolIdList(state, view.messages)
                prune(state, logger, config, view.messages, view.summaryBase)
                await injectExtendedSubAgentResults(
                    client,
                    state,
                    logger,
                    view.messages,
                    config.experimental.allowSubAgents,
                )
                const priorities = buildPriorityMap(config, state, view.messages)
                prompts.reload()
                injectCompressNudges(
                    state,
                    config,
                    logger,
                    view.messages,
                    prompts.getRuntimePrompts(),
                    priorities,
                    kind === "context",
                )
                injectMessageIds(state, config, view.messages, priorities)
                // The host footer already shows context usage ("251,387 (25%)"),
                // so DCP only appears there while a compression nudge is active:
                // a warning-colored metric ("62% 620K/1M") the host cannot show.
                const nudge = state.systemPromptNudge
                const nudgeActive = !!nudge && nudge.sessionId === event.sessionID
                const used = getCurrentTokenUsage(state, view.messages)
                const footerText =
                    config.footerIndicator && nudgeActive
                        ? formatContextFooter(used, state.modelContextLimit ?? 0)
                        : null
                const footerKey = footerText === null ? "" : `${footerText}|1`
                if (lastFooter.get(event.sessionID) !== footerKey) {
                    lastFooter.set(event.sessionID, footerKey)
                    try {
                        await emitNudge?.(event.sessionID, footerText, nudgeActive)
                    } catch (error) {
                        logger.debug("Failed to emit DCP footer event", { error: String(error) })
                    }
                }
                const nudgeText = nudgeActive ? nudge!.text : null
                const anchorIds = new Set([
                    ...state.nudges.contextLimitAnchors,
                    ...state.nudges.turnNudgeAnchors,
                    ...state.nudges.iterationNudgeAnchors,
                ])
                const anchorKey = [...anchorIds].sort().join(",")
                const nudgeKey = nudgeText ? `${kind}:${anchorKey}:${nudgeText}` : null
                if (!nudgeText || !nudgeKey) {
                    pendingNudgeNotice.delete(event.sessionID)
                    consumedNudgeNotice.delete(event.sessionID)
                } else if (consumedNudgeNotice.get(event.sessionID) !== nudgeKey) {
                    pendingNudgeNotice.set(event.sessionID, {
                        key: nudgeKey,
                        text: formatNudgeDescription(nudgeText),
                    })
                }
                applyPendingManualTrigger(state, view.messages, logger)
                event.messages = view.restore()
                const system = { system: event.system.map((part) => part.text) }
                let confirmedNudge: { key: string; text: string } | undefined
                await createSystemPromptHandler(
                    state,
                    logger,
                    config,
                    prompts,
                    kind === "context"
                        ? async ({ sessionID, text }) => {
                              const pending = pendingNudgeNotice.get(sessionID)
                              if (!pending) return
                              if (!pending.key.endsWith(`:${text}`)) return
                              const key = pending.key
                              if (consumedNudgeNotice.get(sessionID) === key) return
                              confirmedNudge = { key, text: pending.text }
                          }
                        : undefined,
                    kind === "context",
                )(
                    {
                        sessionID: event.sessionID,
                        model: { limit: { context: state.modelContextLimit ?? 0 } },
                    },
                    system,
                )
                if (confirmedNudge) {
                    try {
                        await ctx.session.synthetic({
                            sessionID: event.sessionID,
                            text: `◆ ${confirmedNudge.text}`,
                            description: confirmedNudge.text,
                            delivery: "steer",
                            resume: false,
                            metadata: { source: "dcp", kind: "reminder" },
                        })
                        consumedNudgeNotice.set(event.sessionID, confirmedNudge.key)
                        pendingNudgeNotice.delete(event.sessionID)
                    } catch (error) {
                        logger.warn("Failed to post DCP reminder notice", { error: String(error) })
                        try {
                            await emitReminder?.(event.sessionID, confirmedNudge.text)
                            consumedNudgeNotice.set(event.sessionID, confirmedNudge.key)
                            pendingNudgeNotice.delete(event.sessionID)
                        } catch (emitError) {
                            logger.warn("Failed to emit DCP reminder fallback", {
                                error: String(emitError),
                            })
                        }
                    }
                }
                event.system = system.system.map((text, index) => ({
                    ...event.system[index],
                    type: "text",
                    text,
                }))
                await logger.saveContext(event.sessionID, view.messages)
            }),
        )

    if (config.compress.permission !== "deny") {
        const define = (state: SessionState): ToolDefinition =>
            (config.compress.mode === "message"
                ? createCompressMessageTool
                : createCompressRangeTool)({ client, state, logger, config, prompts })
        const definition = define(createSessionState("compact"))
        await ctx.tool.transform((editor) =>
            editor.add({
                name: "compress",
                description: definition.description,
                input: tool.schema.object(definition.args),
                options: { codemode: false, permission: "compress" },
                execute: (input, context) =>
                    serial(context.sessionID, async () => {
                        const { state } = await load(context.sessionID, context.agent)
                        allowed(state)
                        const started = Date.now()
                        const legacy = define(state)
                        const content = await legacy.execute(input, {
                            sessionID: context.sessionID,
                            messageID: context.messageID,
                            callID: context.id,
                            agent: context.agent,
                            directory: ctx.location.directory,
                            worktree: ctx.location.directory,
                            abort: new AbortController().signal,
                            ask: async () => {
                                allowed(state)
                                if (state.compressPermission !== "ask") return
                                if (!permission.assert)
                                    throw new Error(
                                        "DCP: compress permission 'ask' requires OpenCode 2.0.29 or newer. Compression was not performed.",
                                    )
                                await permission.assert({
                                    sessionID: context.sessionID,
                                    agent: context.agent,
                                    action: "compress",
                                    resources: ["*"],
                                    save: ["*"],
                                    source: {
                                        type: "tool",
                                        messageID: context.messageID,
                                        id: context.id,
                                    },
                                })
                            },
                            metadata: ({ title }: { title?: string }) => {
                                void context.progress({ title })
                            },
                        } as Parameters<typeof legacy.execute>[1])
                        attachCompressionDuration(
                            state.prune.messages,
                            context.messageID,
                            context.id,
                            Date.now() - started,
                        )
                        await saveSessionState(state, logger)
                        // Both shared compression executors return text; the V1 helper's
                        // public return type also permits unrelated attachment results.
                        return { content: content as string }
                    }),
            }),
        )
    }
    if (config.commands.enabled)
        await ctx.command.transform((editor) => {
            for (const name of ["dcp", "dcp-compress"])
                editor.add({
                    name,
                    description:
                        name === "dcp"
                            ? "Open the DCP panel or run DCP commands"
                            : "Trigger DCP manual compression",
                    execute: async (invocation) => {
                        if (name === "dcp") {
                            const subcommand = invocation.prompt.text
                                .trim()
                                .split(/\s+/)[0]
                                ?.toLowerCase()
                            if (!subcommand || subcommand === "context" || subcommand === "stats") {
                                const page =
                                    subcommand === "context" || subcommand === "stats"
                                        ? subcommand
                                        : "panel"
                                await emitPanel?.(invocation.sessionID, page)
                                return
                            }
                        }
                        const prompt = await serial(invocation.sessionID, async () => {
                            const { state } = await load(invocation.sessionID)
                            const permission =
                                state.compressPermission ?? config.compress.permission
                            if (
                                name === "dcp-compress" ||
                                invocation.prompt.text.trim().split(/\s+/)[0] === "compress"
                            )
                                allowed(state)
                            const output = { parts: [] }
                            await createCommandExecuteHandler(
                                client,
                                state,
                                logger,
                                config,
                                ctx.location.directory,
                                { global: { compress: permission }, agents: {} },
                            )(
                                {
                                    command: name,
                                    sessionID: invocation.sessionID,
                                    arguments: invocation.prompt.text,
                                },
                                output,
                            )
                            state.compressPermission = permission
                            const pending = state.pendingManualTrigger
                            if (!pending) return
                            allowed(state)
                            state.pendingManualTrigger = null
                            return pending.prompt
                        })
                        if (prompt) {
                            const rawArgs = invocation.prompt.text.trim()
                            const label = rawArgs
                                ? `DCP compress triggered manually · ${rawArgs}`
                                : "DCP compress triggered manually"
                            await ctx.session.synthetic({
                                sessionID: invocation.sessionID,
                                text: prompt,
                                description: label,
                                delivery: invocation.delivery,
                                resume: true,
                                metadata: { source: "dcp", kind: "manual-compress" },
                            })
                        }
                    },
                })
        })
    const registration = await ctx.rpc.register(rpc, {
        status: async () => ({ enabled: config.commands.enabled }),
        snapshot: ({ sessionID }) =>
            serial(sessionID, async () => {
                const { state, messages } = await load(sessionID)
                syncCompressionBlocks(state, logger, messages)
                return {
                    manualMode: !!state.manualMode,
                    canCompress:
                        state.compressPermission !== "deny" &&
                        (!state.isSubAgent || config.experimental.allowSubAgents),
                    context: analyzeContextTokens(state, messages),
                    stats: await buildStatsReport(state, logger),
                    settings: {
                        compressMode: config.compress.mode,
                        showCompression: config.compress.showCompression,
                        protectUserMessages: config.compress.protectUserMessages,
                        turnProtection: config.turnProtection.enabled,
                        footerIndicator: config.footerIndicator,
                        minContextLimit: config.compress.minContextLimit,
                        maxContextLimit: config.compress.maxContextLimit,
                        nudgeFrequency: config.compress.nudgeFrequency,
                    },
                }
            }),
        manual: ({ sessionID, enabled }) =>
            serial(sessionID, async () => {
                const { state } = await load(sessionID)
                state.manualMode = enabled ? "active" : false
                await saveSessionState(state, logger)
                return {}
            }),
        configure: ({ sessionID, ...patch }) =>
            serial(sessionID, async () => {
                if (patch.showCompression !== undefined)
                    config.compress.showCompression = patch.showCompression
                if (patch.protectUserMessages !== undefined)
                    config.compress.protectUserMessages = patch.protectUserMessages
                if (patch.turnProtection !== undefined)
                    config.turnProtection.enabled = patch.turnProtection
                if (patch.footerIndicator !== undefined) {
                    config.footerIndicator = patch.footerIndicator
                    // Clear any reminder already shown in the prompt footer.
                    if (!patch.footerIndicator) await emitNudge?.(sessionID, null, false)
                }
                if (patch.mode !== undefined) config.compress.mode = patch.mode
                if (patch.minContextLimit !== undefined)
                    config.compress.minContextLimit = patch.minContextLimit as number | `${number}%`
                if (patch.maxContextLimit !== undefined)
                    config.compress.maxContextLimit = patch.maxContextLimit as number | `${number}%`
                if (patch.nudgeFrequency !== undefined && patch.nudgeFrequency >= 1)
                    config.compress.nudgeFrequency = Math.round(patch.nudgeFrequency)
                return {}
            }),
    })
    logger.info("DCP V2 initialized")
    notify = async (payload) => {
        if (payload.sessionID) {
            try {
                await postIgnoredMessage(payload.sessionID, payload.message)
                return
            } catch (error) {
                logger.debug("Failed to post DCP chat notice", { error: String(error) })
            }
            try {
                await ctx.session.synthetic({
                    sessionID: payload.sessionID,
                    text: payload.message,
                    description: payload.description ?? payload.message,
                    delivery: "steer",
                    resume: false,
                    metadata: { source: "dcp", kind: "notice" },
                })
                return
            } catch (error) {
                logger.debug("Failed to post DCP synthetic notice", { error: String(error) })
            }
        }
        await registration.events.emit("notify", payload)
    }
    emitPanel = (sessionID, page = "panel") =>
        registration.events.emit("panel", { sessionID, page })
    emitNudge = (sessionID, text, warning = false) =>
        registration.events.emit("nudge", { sessionID, text, warning })
    emitReminder = (sessionID, text) => registration.events.emit("reminder", { sessionID, text })
    return () => {
        sessions.clear()
        limits.clear()
        lastFooter.clear()
        emitReminder = null
        pendingNudgeNotice.clear()
        consumedNudgeNotice.clear()
    }
}
