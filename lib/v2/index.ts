import type { Plugin } from "@opencode/plugin"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

import { getConfig, updateGlobalConfigFile, type PluginConfig } from "../config"
import { getModelInfo, resolveContextTokenLimit } from "../messages/inject/utils"
import { Logger } from "../logger"
import { PromptStore } from "../prompts/store"
import { createCompressMessageTool, createCompressRangeTool } from "../compress"
import { attachCompressionDuration } from "../compress/state"
import {
    canAutoRecover,
    recoverContext,
    shouldStartOverflowRecovery,
    type RecoveryResult,
} from "../compress/recovery"
import { createCommandExecuteHandler, createSystemPromptHandler } from "../hooks"
import {
    createSessionState,
    ensureSessionInitialized,
    checkSession,
    saveSessionState,
    syncToolCache,
    type SessionState,
} from "../state"
import { getActiveSummaryTokenUsage } from "../state/utils"
import { messageHasCompress } from "../messages/query"
import { assignMessageRefs } from "../message-ids"
import { applyPendingManualTrigger, buildAutoTriggerPrompt } from "../commands/manual"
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
import { requestHostCompact } from "./host"
import { formatTokenCount } from "../ui/utils"
import {
    AUTO_TRIGGER_MAX_POSTS_PER_EPISODE,
    autoTriggerLevel,
    canPostAutoTrigger,
    isOverDangerContext,
    shouldAutoForce,
    stalledSelfCompressTarget,
} from "./danger"
import {
    estimateIncomingContextTokens,
    selfCompressOverLimit,
    selfCompressTriggerThreshold,
} from "../compress/self"

export { report }

// Force a compress trigger after this many requests with the same nudge still
// active, so a model that ignores nudges cannot run to the context ceiling.
const NUDGE_FORCE_AFTER_REQUESTS = 10

// Self-compression is the over-limit escape. Re-run at most this often while a
// session stays over the model limit, so an under-reduction cannot hammer the
// model with summarization calls on every request.
const SELF_COMPRESS_COOLDOWN_MS = 15_000

// Automatic post-overflow recovery cooldown per session.
const OVERFLOW_RECOVERY_COOLDOWN_MS = 30_000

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
            { status: async () => ({ enabled: false, commands: false }) },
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
    // Tracks which model each session's cached modelContextLimit belongs to, so a
    // model switch to a model the catalog does not know drops the stale limit
    // instead of computing percentage thresholds against the wrong window.
    const modelLimitKeys = new Map<string, string>()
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

    // Effective config for one session: global config with the session's
    // panel overrides applied. Returns the shared object when nothing is
    // overridden so the common path pays no clone cost.
    function cfgFor(state: SessionState): PluginConfig {
        const s = state.sessionSettings
        if (
            s.showCompression === undefined &&
            s.protectUserMessages === undefined &&
            s.turnProtection === undefined &&
            s.footerIndicator === undefined
        ) {
            return config
        }
        return {
            ...config,
            footerIndicator: s.footerIndicator ?? config.footerIndicator,
            turnProtection:
                s.turnProtection === undefined
                    ? config.turnProtection
                    : { ...config.turnProtection, enabled: s.turnProtection },
            compress: {
                ...config.compress,
                ...(s.showCompression !== undefined ? { showCompression: s.showCompression } : {}),
                ...(s.protectUserMessages !== undefined
                    ? { protectUserMessages: s.protectUserMessages }
                    : {}),
            },
        }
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
    const lastFooter = new Map<string, string>()
    // Nudge episodes drive the over-max safety net that force-triggers
    // compression for models that ignore nudges.
    const nudgeEpisodes = new Map<
        string,
        {
            totalRequests: number
            autoForceCount: number
        }
    >()
    // Transcript reminders are deduped per phase: one synthetic reminder can
    // contain several active nudge kinds, and the same kind is not reposted on
    // every user turn while the system-prompt nudge already carries it. A
    // successful compression or native compaction starts a fresh phase.
    const reminderKinds = new Map<string, { kinds: Set<string>; lastCompaction: number }>()
    // Last self-compression timestamp per session, so an over-limit session is
    // not re-summarized on every request while it stays above the model limit.
    const selfCompressLastRun = new Map<string, number>()
    const overflowRecoveryLast = new Map<string, number>()

    async function postIgnoredMessage(sessionID: string, text: string) {
        const servicePath = join(
            process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
            "opencode",
            "service.json",
        )
        const raw = await readFile(servicePath, "utf8")
        const service = JSON.parse(raw) as { url?: string; password?: string }
        if (!service.url) throw new Error("OpenCode service URL missing")
        const baseUrl = service.url.replace(/\/$/, "")
        const parsed = new URL(baseUrl)
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            throw new Error(`Unsupported OpenCode service URL protocol: ${parsed.protocol}`)
        }
        const headers: Record<string, string> = { "content-type": "application/json" }
        if (service.password) {
            headers.authorization = `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`
        }
        const body = JSON.stringify({
            noReply: true,
            parts: [{ type: "text", text, ignored: true }],
        })
        const encodedID = encodeURIComponent(sessionID)
        // Same-session prompt posts can deadlock when a tool is still running.
        // Prefer prompt_async with an independent timeout so notify() can fall back on error.
        const res = await fetch(`${baseUrl}/session/${encodedID}/prompt_async`, {
            method: "POST",
            headers,
            body,
            signal: AbortSignal.timeout(3000),
        })
        await res.body?.cancel().catch(() => undefined)
        if (res.ok) return
        if (res.status !== 404) {
            throw new Error(`prompt_async failed with HTTP ${res.status}`)
        }
        const fallback = await fetch(`${baseUrl}/session/${encodedID}/message`, {
            method: "POST",
            headers,
            body,
            signal: AbortSignal.timeout(3000),
        })
        await fallback.body?.cancel().catch(() => undefined)
        if (fallback.ok) return
        throw new Error(`message fallback failed with HTTP ${fallback.status}`)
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

    async function runNativeCompact(sessionID: string): Promise<boolean> {
        return requestHostCompact(sessionID, { logger })
    }

    async function recoverSession(
        sessionID: string,
        options: { automatic?: boolean } = {},
    ): Promise<RecoveryResult> {
        return serial(sessionID, async () => {
            const { state, session, messages } = await load(sessionID)
            if (options.automatic) {
                const blocked =
                    (state.isSubAgent && !config.experimental.allowSubAgents) ||
                    state.compressPermission === "deny"
                if (
                    !canAutoRecover({
                        selfCompress: config.compress.selfCompress,
                        manualMode: !!state.manualMode,
                        blocked,
                    })
                ) {
                    return {
                        blocksCreated: 0,
                        compressedTokens: 0,
                        savedTokens: 0,
                        usedNativeCompaction: false,
                    }
                }
            } else {
                allowed(state)
            }
            syncCompressionBlocks(state, logger, messages)
            const info = getModelInfo(messages)
            const providerID = info.providerId ?? session.model?.providerID
            const modelID = info.modelId ?? session.model?.id
            if (providerID && modelID) {
                const catalogLimit = limits.get(`${providerID}/${modelID}`)
                if (catalogLimit !== undefined) state.modelContextLimit = catalogLimit
            }
            const result = await recoverContext({
                state,
                logger,
                messages,
                tailTokens: config.compress.selfCompressTailTokens,
                mode: config.compress.mode,
                generateText: async (prompt) => {
                    if (!providerID || !modelID) {
                        throw new Error("DCP recovery requires a model on the session")
                    }
                    const { text } = await ctx.generate.text({
                        prompt,
                        model: { providerID, id: modelID },
                    })
                    return text
                },
                nativeCompact: () => runNativeCompact(sessionID),
            })
            if (result.blocksCreated > 0) await saveSessionState(state, logger)
            return result
        })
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
    await ctx.session.hook("http.response", async (event) => {
        if (!event.response.ok) {
            if (event.kind !== "primary" || event.response.status < 400) return
            let bodyText = ""
            try {
                bodyText = await event.response.clone().text()
            } catch {
                return
            }
            const now = Date.now()
            const last = overflowRecoveryLast.get(event.sessionID) ?? 0
            if (
                !shouldStartOverflowRecovery(
                    event.response.status,
                    bodyText,
                    last,
                    now,
                    OVERFLOW_RECOVERY_COOLDOWN_MS,
                )
            )
                return
            overflowRecoveryLast.set(event.sessionID, now)
            void recoverSession(event.sessionID, { automatic: true })
                .then((result) =>
                    logger.info("DCP overflow recovery completed", {
                        sessionID: event.sessionID,
                        blocks: result.blocksCreated,
                        savedTokens: result.savedTokens,
                        nativeCompaction: result.usedNativeCompaction,
                    }),
                )
                .catch((error) =>
                    logger.warn("DCP overflow recovery failed", {
                        sessionID: event.sessionID,
                        error: error instanceof Error ? error.message : String(error),
                    }),
                )
            return
        }
        if (!event.response.body) return
        let pathname: string
        try {
            pathname = new URL(event.request.url).pathname
        } catch {
            return
        }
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
                const sessionConfig = cfgFor(state)
                // A catalog miss must not erase a previously cached limit: percentage
                // thresholds silently disable themselves when it becomes undefined.
                // But if the model changed and the catalog does not know the new one,
                // the cached limit belongs to the old model, so drop it.
                const modelKey = `${event.model.providerID}/${event.model.id}`
                const catalogLimit = limits.get(modelKey)
                if (catalogLimit !== undefined) {
                    state.modelContextLimit = catalogLimit
                    modelLimitKeys.set(event.sessionID, modelKey)
                } else if (modelLimitKeys.get(event.sessionID) !== modelKey) {
                    state.modelContextLimit = undefined
                    modelLimitKeys.set(event.sessionID, modelKey)
                }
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
                syncToolCache(state, sessionConfig, logger, view.messages)
                buildToolIdList(state, view.messages)
                // Over the model's hard ceiling the provider rejects the request
                // before the model can answer, so the model-driven compress tool
                // never runs. Escape by self-summarizing the older context into
                // blocks while keeping the recent tail verbatim. Runs before
                // prune() so the new blocks apply to this request. The trigger uses
                // the estimated incoming request (previous context + the new user
                // message) and fires below the ceiling by the output-reserve
                // headroom, so a request that would be rejected still triggers
                // self-compression instead of stalling.
                const incomingEstimate =
                    state.modelContextLimit !== undefined
                        ? estimateIncomingContextTokens(state, view.messages)
                        : 0
                const stalledNudges =
                    (nudgeEpisodes.get(event.sessionID)?.autoForceCount ?? 0) >=
                    AUTO_TRIGGER_MAX_POSTS_PER_EPISODE
                const { providerId, modelId } = getModelInfo(view.messages)
                const resolvedMax = resolveContextTokenLimit(
                    sessionConfig,
                    state,
                    providerId,
                    modelId,
                    "max",
                )
                const lastAssistant = view.messages.findLast(
                    (message) => message.info.role === "assistant",
                )
                const summaryBufferTokens = sessionConfig.compress.summaryBuffer
                    ? getActiveSummaryTokenUsage(state)
                    : 0
                const stalledTarget = stalledSelfCompressTarget({
                    stalledNudges,
                    skipForState:
                        !!state.manualMode ||
                        state.compressPermission === "deny" ||
                        (state.isSubAgent && !config.experimental.allowSubAgents),
                    lastAssistantCompressed: lastAssistant
                        ? messageHasCompress(lastAssistant)
                        : false,
                    incomingEstimate,
                    resolvedMax,
                    modelContextLimit: state.modelContextLimit,
                    summaryBufferTokens,
                })
                const overHardLimit =
                    state.modelContextLimit !== undefined &&
                    incomingEstimate > selfCompressTriggerThreshold(state.modelContextLimit)
                if (
                    kind === "context" &&
                    config.compress.selfCompress &&
                    state.modelContextLimit !== undefined &&
                    (overHardLimit || stalledTarget !== undefined)
                ) {
                    const lastRun = selfCompressLastRun.get(event.sessionID) ?? 0
                    if (Date.now() - lastRun >= SELF_COMPRESS_COOLDOWN_MS) {
                        selfCompressLastRun.set(event.sessionID, Date.now())
                        try {
                            const result = await selfCompressOverLimit({
                                state,
                                logger,
                                messages: view.messages,
                                tailTokens: config.compress.selfCompressTailTokens,
                                mode: config.compress.mode,
                                ...(stalledTarget !== undefined
                                    ? { targetTokens: stalledTarget }
                                    : {}),
                                generateText: async (prompt) => {
                                    const { text } = await ctx.generate.text({
                                        prompt,
                                        model: {
                                            providerID: event.model.providerID,
                                            id: event.model.id,
                                        },
                                    })
                                    return text
                                },
                            })
                            if (result.blocksCreated > 0) {
                                await saveSessionState(state, logger)
                                logger.info("DCP self-compressed over-limit context", {
                                    sessionID: event.sessionID,
                                    blocks: result.blocksCreated,
                                    tokens: result.compressedTokens,
                                })
                            }
                        } catch (error) {
                            logger.warn("DCP self-compression failed", {
                                sessionID: event.sessionID,
                                error: error instanceof Error ? error.message : String(error),
                            })
                        }
                    }
                }
                prune(state, logger, sessionConfig, view.messages, view.summaryBase)
                await injectExtendedSubAgentResults(
                    client,
                    state,
                    logger,
                    view.messages,
                    config.experimental.allowSubAgents,
                )
                const priorities = buildPriorityMap(sessionConfig, state, view.messages)
                prompts.reload()
                injectCompressNudges(
                    state,
                    sessionConfig,
                    logger,
                    view.messages,
                    prompts.getRuntimePrompts(),
                    priorities,
                    kind === "context",
                )
                injectMessageIds(state, sessionConfig, view.messages, priorities)
                // The host footer already shows context usage ("251,387 (25%)"),
                // so DCP only appears there while a compression nudge is active:
                // a warning-colored metric ("62% 620K/1M") the host cannot show.
                const nudge = state.systemPromptNudge
                const nudgeActive = !!nudge && nudge.sessionId === event.sessionID
                const used = getCurrentTokenUsage(state, view.messages)
                const footerText =
                    sessionConfig.footerIndicator && nudgeActive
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
                applyPendingManualTrigger(state, view.messages, logger)
                event.messages = view.restore()
                const system = { system: event.system.map((part) => part.text) }
                let confirmedNudge = false
                await createSystemPromptHandler(
                    state,
                    logger,
                    sessionConfig,
                    prompts,
                    kind === "context"
                        ? () => {
                              confirmedNudge = true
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
                // Transcript reminder: dedupe across user turns and group all
                // active nudge kinds into one synthetic reminder. Only post after
                // the nudge is confirmed injected into the request.
                if (kind === "context") {
                    if (lastAssistant && messageHasCompress(lastAssistant)) {
                        reminderKinds.delete(event.sessionID)
                    }
                    if (!nudgeActive || !nudge) {
                        nudgeEpisodes.delete(event.sessionID)
                    } else if (confirmedNudge) {
                        const activeKinds = new Set(nudge.kinds)
                        let reminder = reminderKinds.get(event.sessionID)
                        if (!reminder || reminder.lastCompaction !== state.lastCompaction) {
                            reminder = {
                                kinds: new Set<string>(),
                                lastCompaction: state.lastCompaction,
                            }
                            reminderKinds.set(event.sessionID, reminder)
                        }
                        let episode = nudgeEpisodes.get(event.sessionID)
                        if (!episode) {
                            episode = {
                                totalRequests: 0,
                                autoForceCount: 0,
                            }
                            nudgeEpisodes.set(event.sessionID, episode)
                        }
                        episode.totalRequests += 1
                        const overMax = activeKinds.has("context")
                        const overDanger = isOverDangerContext(used, state.modelContextLimit)
                        const willAutoForce = shouldAutoForce(
                            overMax,
                            overDanger,
                            episode.totalRequests,
                            NUDGE_FORCE_AFTER_REQUESTS,
                        )
                        const hasNewKind = [...activeKinds].some((k) => !reminder.kinds.has(k))
                        // The system-prompt nudge stays active every request, so only
                        // post a transcript reminder when a new nudge kind appears.
                        if (!willAutoForce && hasNewKind) {
                            for (const kind of activeKinds) reminder.kinds.add(kind)
                            try {
                                await ctx.session.synthetic({
                                    sessionID: event.sessionID,
                                    text: nudge.text,
                                    description: formatNudgeDescription(nudge.text),
                                    delivery: "steer",
                                    resume: false,
                                    metadata: { source: "dcp", kind: "reminder" },
                                })
                                logger.debug("Posted DCP transcript nudge", {
                                    sessionID: event.sessionID,
                                    kinds: [...activeKinds],
                                })
                            } catch (error) {
                                logger.warn("Failed to post DCP transcript nudge", {
                                    error: error instanceof Error ? error.message : String(error),
                                })
                            }
                        }
                        // Safety net: an over-max episode that persists without a
                        // compress means the model keeps ignoring the nudge. Post a
                        // standalone synthetic trigger (like /dcp-compress) so the
                        // next request compresses without overwriting a user message.
                        // Episodes only form when manualMode is off, so compress is
                        // never blocked here and no compress-pending state is needed.
                        // Near the ceiling the patience drops to a few requests, so a
                        // nearly-full session cannot creep past the limit on sparse
                        // traffic. The danger force is independent of the configured
                        // max, so a max threshold above the danger margin still forces.
                        if (willAutoForce && canPostAutoTrigger(episode.autoForceCount)) {
                            // Count this trigger, but only commit it once the post
                            // succeeds, so a failed post does not inflate the count.
                            const triggerNumber = episode.autoForceCount + 1
                            const escalation = {
                                level: autoTriggerLevel(
                                    used,
                                    state.modelContextLimit,
                                    triggerNumber,
                                ),
                                ignoredCount: triggerNumber,
                            }
                            try {
                                await ctx.session.synthetic({
                                    sessionID: event.sessionID,
                                    text: buildAutoTriggerPrompt(
                                        state,
                                        config,
                                        overMax,
                                        escalation,
                                    ),
                                    description: overMax
                                        ? "DCP: context limit exceeded — compressing now"
                                        : "DCP: context nearly full — compressing now",
                                    delivery: "steer",
                                    resume: false,
                                    metadata: { source: "dcp", kind: "auto-compress" },
                                })
                                episode.autoForceCount = triggerNumber
                                logger.info("DCP auto-triggered compress after repeated nudges", {
                                    sessionID: event.sessionID,
                                    requests: episode.totalRequests,
                                    danger: overDanger,
                                    escalation: escalation.level,
                                })
                                episode.totalRequests = 0
                            } catch (error) {
                                logger.warn("Failed to post DCP auto-compress trigger", {
                                    error: error instanceof Error ? error.message : String(error),
                                })
                            }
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
                : createCompressRangeTool)({
                client,
                state,
                logger,
                config: cfgFor(state),
                prompts,
            })
        await ctx.tool.transform((editor) => {
            const definition = define(createSessionState("compact"))
            if (editor.get("compress")) editor.remove("compress")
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
            })
        })
    }
    if (config.commands.enabled)
        await ctx.command.transform((editor) => {
            for (const name of ["dcp", "dcp-compress", "dcp-recover"])
                editor.add({
                    name,
                    description:
                        name === "dcp"
                            ? "Open the DCP panel or run DCP commands"
                            : name === "dcp-recover"
                              ? "Recover a full context by self-compressing or native compact"
                              : "Trigger DCP manual compression",
                    execute: async (invocation) => {
                        const subcommand = invocation.prompt.text
                            .trim()
                            .split(/\s+/)[0]
                            ?.toLowerCase()
                        if (
                            name === "dcp" &&
                            (!subcommand || subcommand === "context" || subcommand === "stats")
                        ) {
                            const page =
                                subcommand === "context" || subcommand === "stats"
                                    ? subcommand
                                    : "panel"
                            await emitPanel?.(invocation.sessionID, page)
                            return
                        }
                        if (
                            name === "dcp-recover" ||
                            (name === "dcp" && subcommand === "recover")
                        ) {
                            const result = await recoverSession(invocation.sessionID)
                            const message =
                                result.blocksCreated > 0
                                    ? `DCP recovery: self-compressed ${result.blocksCreated} block(s), freed ~${formatTokenCount(result.savedTokens, true)} tokens`
                                    : result.usedNativeCompaction
                                      ? "DCP recovery: native compaction started"
                                      : "DCP recovery: no compressible context found"
                            await report(
                                logger,
                                message,
                                invocation.sessionID,
                                {
                                    title: "DCP",
                                    variant:
                                        result.blocksCreated > 0 || result.usedNativeCompaction
                                            ? "success"
                                            : "warning",
                                    duration: 6000,
                                },
                                notify,
                            )
                            return
                        }
                        if (name === "dcp" && subcommand === "compact") {
                            const compacted = await runNativeCompact(invocation.sessionID)
                            await report(
                                logger,
                                compacted
                                    ? "DCP: native compaction started"
                                    : "DCP: native compaction unavailable",
                                invocation.sessionID,
                                {
                                    title: "DCP",
                                    variant: compacted ? "success" : "warning",
                                    duration: 6000,
                                },
                                notify,
                            )
                            return
                        }
                        const trigger = await serial(invocation.sessionID, async () => {
                            const { state } = await load(invocation.sessionID)
                            const permission =
                                state.compressPermission ?? config.compress.permission
                            if (name === "dcp-compress" || subcommand === "compress") allowed(state)
                            const previousManualMode = state.manualMode
                            const output = { parts: [] }
                            await createCommandExecuteHandler(
                                client,
                                state,
                                logger,
                                cfgFor(state),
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
                            if (!pending) return undefined
                            try {
                                allowed(state)
                            } catch (error) {
                                state.manualMode = previousManualMode
                                state.pendingManualTrigger = null
                                throw error
                            }
                            state.pendingManualTrigger = null
                            return { prompt: pending.prompt, previousManualMode }
                        })
                        if (trigger) {
                            const rawArgs = invocation.prompt.text.trim()
                            const label = rawArgs
                                ? `DCP compress triggered manually · ${rawArgs}`
                                : "DCP compress triggered manually"
                            // Force steer+resume so manual compress starts immediately
                            // instead of waiting behind an idle/queued boundary.
                            try {
                                await ctx.session.synthetic({
                                    sessionID: invocation.sessionID,
                                    text: trigger.prompt,
                                    description: label,
                                    delivery: "steer",
                                    resume: true,
                                    metadata: { source: "dcp", kind: "manual-compress" },
                                })
                            } catch (error) {
                                await serial(invocation.sessionID, async () => {
                                    const state = sessions.get(invocation.sessionID)
                                    if (state && state.manualMode === "compress-pending") {
                                        state.manualMode = trigger.previousManualMode
                                    }
                                })
                                throw error
                            }
                        }
                    },
                })
        })
    const isValidContextLimit = (value: number | string): value is number | `${number}%` => {
        if (typeof value === "number") return Number.isFinite(value) && value >= 0
        return /^\d+(?:\.\d+)?%$/.test(value)
    }

    const registration = await ctx.rpc.register(rpc, {
        status: async () => ({ enabled: true, commands: config.commands.enabled }),
        snapshot: ({ sessionID }) =>
            serial(sessionID, async () => {
                const { state, messages } = await load(sessionID)
                syncCompressionBlocks(state, logger, messages)
                const subagentBlocked = state.isSubAgent && !config.experimental.allowSubAgents
                const permissionBlocked = state.compressPermission === "deny"
                const blockedReason = subagentBlocked
                    ? "Compression is disabled in subagents."
                    : permissionBlocked
                      ? "Compression is denied by permissions."
                      : undefined
                const effective = cfgFor(state)
                const { providerId, modelId } = getModelInfo(messages)
                const modelKey =
                    providerId !== undefined && modelId !== undefined
                        ? `${providerId}/${modelId}`
                        : null
                const modelMinContextLimit =
                    modelKey !== null ? config.compress.modelMinLimits?.[modelKey] : undefined
                const modelMaxContextLimit =
                    modelKey !== null ? config.compress.modelMaxLimits?.[modelKey] : undefined
                return {
                    manualMode: !!state.manualMode,
                    canCompress: !subagentBlocked && !permissionBlocked,
                    ...(blockedReason !== undefined ? { blockedReason } : {}),
                    context: analyzeContextTokens(state, messages),
                    stats: await buildStatsReport(state, logger),
                    settings: {
                        compressMode: config.compress.mode,
                        showCompression: effective.compress.showCompression,
                        protectUserMessages: effective.compress.protectUserMessages,
                        turnProtection: effective.turnProtection.enabled,
                        footerIndicator: effective.footerIndicator,
                        minContextLimit: config.compress.minContextLimit,
                        maxContextLimit: config.compress.maxContextLimit,
                        nudgeFrequency: config.compress.nudgeFrequency,
                        modelKey,
                        ...(modelMinContextLimit !== undefined ? { modelMinContextLimit } : {}),
                        ...(modelMaxContextLimit !== undefined ? { modelMaxContextLimit } : {}),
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
        recover: async ({ sessionID }) => {
            const result = await recoverSession(sessionID)
            return {
                blocksCreated: result.blocksCreated,
                compressedTokens: result.compressedTokens,
                savedTokens: result.savedTokens,
                nativeCompaction: result.usedNativeCompaction,
            }
        },
        configure: ({ sessionID, ...patch }) =>
            serial(sessionID, async () => {
                // Reject min > max before mutating anything. Only same-kind
                // values (both numbers or both percents) are comparable here.
                const nextMin =
                    patch.minContextLimit !== undefined &&
                    isValidContextLimit(patch.minContextLimit)
                        ? patch.minContextLimit
                        : config.compress.minContextLimit
                const nextMax =
                    patch.maxContextLimit !== undefined &&
                    isValidContextLimit(patch.maxContextLimit)
                        ? patch.maxContextLimit
                        : config.compress.maxContextLimit
                if (
                    patch.minContextLimit !== undefined &&
                    !isValidContextLimit(patch.minContextLimit)
                ) {
                    throw new Error(
                        `Invalid minContextLimit: ${JSON.stringify(patch.minContextLimit)}`,
                    )
                }
                if (
                    patch.maxContextLimit !== undefined &&
                    !isValidContextLimit(patch.maxContextLimit)
                ) {
                    throw new Error(
                        `Invalid maxContextLimit: ${JSON.stringify(patch.maxContextLimit)}`,
                    )
                }
                // Compare a min/max pair. Percent-vs-percent compares
                // numerically even without a known window; mixed kinds
                // resolve against the cached model window when available.
                const modelLimit = sessions.get(sessionID)?.modelContextLimit
                const resolveLimit = (value: number | `${number}%`): number | undefined => {
                    if (typeof value === "number") return value
                    if (!modelLimit) return undefined
                    return (parseFloat(value) / 100) * modelLimit
                }
                const exceeds = (a: number | `${number}%`, b: number | `${number}%`): boolean => {
                    if (typeof a === "string" && typeof b === "string")
                        return parseFloat(a) > parseFloat(b)
                    const resolvedA = resolveLimit(a)
                    const resolvedB = resolveLimit(b)
                    return (
                        resolvedA !== undefined && resolvedB !== undefined && resolvedA > resolvedB
                    )
                }
                if (exceeds(nextMin, nextMax)) {
                    throw new Error("minContextLimit must not exceed maxContextLimit")
                }
                // Model-override validation against post-patch globals:
                // effective override-or-global pair must stay min <= max.
                // null removes an override.
                if (patch.modelKey) {
                    const key = patch.modelKey
                    for (const [name, value] of [
                        ["modelMinContextLimit", patch.modelMinContextLimit],
                        ["modelMaxContextLimit", patch.modelMaxContextLimit],
                    ] as const) {
                        if (value !== undefined && value !== null && !isValidContextLimit(value)) {
                            throw new Error(`Invalid ${name}: ${JSON.stringify(value)}`)
                        }
                    }
                    const toLimit = (
                        override: number | string | null | undefined,
                        existing: number | `${number}%` | undefined,
                        global: number | `${number}%`,
                    ): number | `${number}%` =>
                        override === null
                            ? global
                            : override !== undefined
                              ? (override as number | `${number}%`)
                              : (existing ?? global)
                    const effMin = toLimit(
                        patch.modelMinContextLimit,
                        config.compress.modelMinLimits?.[key],
                        nextMin,
                    )
                    const effMax = toLimit(
                        patch.modelMaxContextLimit,
                        config.compress.modelMaxLimits?.[key],
                        nextMax,
                    )
                    if (exceeds(effMin, effMax)) {
                        throw new Error(
                            "model minContextLimit must not exceed model maxContextLimit",
                        )
                    }
                }
                // Snapshot pre-patch values so a later failure (mode reload)
                // can restore memory and file together.
                const previous = {
                    mode: config.compress.mode,
                    minContextLimit: config.compress.minContextLimit,
                    maxContextLimit: config.compress.maxContextLimit,
                    nudgeFrequency: config.compress.nudgeFrequency,
                    modelMaxLimits: config.compress.modelMaxLimits
                        ? { ...config.compress.modelMaxLimits }
                        : undefined,
                    modelMinLimits: config.compress.modelMinLimits
                        ? { ...config.compress.modelMinLimits }
                        : undefined,
                }
                // Persist to dcp.jsonc BEFORE mutating in-memory state, so a
                // write failure surfaces as an error with nothing applied.
                const filePatch: Parameters<typeof updateGlobalConfigFile>[0] = {}
                if (patch.mode !== undefined) filePatch.mode = patch.mode
                if (patch.minContextLimit !== undefined)
                    filePatch.minContextLimit = patch.minContextLimit
                if (patch.maxContextLimit !== undefined)
                    filePatch.maxContextLimit = patch.maxContextLimit
                if (patch.nudgeFrequency !== undefined && patch.nudgeFrequency >= 1)
                    filePatch.nudgeFrequency = Math.round(patch.nudgeFrequency)
                if (patch.modelKey && patch.modelMaxContextLimit !== undefined)
                    filePatch.modelMaxLimit = {
                        modelKey: patch.modelKey,
                        value: patch.modelMaxContextLimit,
                    }
                if (patch.modelKey && patch.modelMinContextLimit !== undefined)
                    filePatch.modelMinLimit = {
                        modelKey: patch.modelKey,
                        value: patch.modelMinContextLimit,
                    }
                if (
                    Object.keys(filePatch).length > 0 &&
                    !updateGlobalConfigFile(filePatch, ctx.location.directory)
                ) {
                    throw new Error(
                        "Failed to save DCP global config to dcp.jsonc — change not applied",
                    )
                }
                if (
                    patch.minContextLimit !== undefined &&
                    isValidContextLimit(patch.minContextLimit)
                )
                    config.compress.minContextLimit = patch.minContextLimit
                if (
                    patch.maxContextLimit !== undefined &&
                    isValidContextLimit(patch.maxContextLimit)
                )
                    config.compress.maxContextLimit = patch.maxContextLimit
                if (
                    patch.nudgeFrequency !== undefined &&
                    Number.isFinite(patch.nudgeFrequency) &&
                    patch.nudgeFrequency >= 1
                )
                    config.compress.nudgeFrequency = Math.round(patch.nudgeFrequency)
                if (patch.mode !== undefined && patch.mode !== config.compress.mode) {
                    config.compress.mode = patch.mode
                    if (config.compress.permission !== "deny") {
                        try {
                            await ctx.tool.reload()
                        } catch (error) {
                            // Executor already follows config.compress.mode; if the
                            // advertised schema cannot be reloaded, roll back ALL
                            // fields in memory and file so schema, executor, limits,
                            // model overrides, and disk stay in sync.
                            config.compress.mode = previous.mode
                            config.compress.minContextLimit = previous.minContextLimit
                            config.compress.maxContextLimit = previous.maxContextLimit
                            config.compress.nudgeFrequency = previous.nudgeFrequency
                            config.compress.modelMaxLimits = previous.modelMaxLimits
                            config.compress.modelMinLimits = previous.modelMinLimits
                            const rollbackPatch: Parameters<typeof updateGlobalConfigFile>[0] = {}
                            if (filePatch.mode !== undefined) rollbackPatch.mode = previous.mode
                            if (filePatch.minContextLimit !== undefined)
                                rollbackPatch.minContextLimit = previous.minContextLimit
                            if (filePatch.maxContextLimit !== undefined)
                                rollbackPatch.maxContextLimit = previous.maxContextLimit
                            if (filePatch.nudgeFrequency !== undefined)
                                rollbackPatch.nudgeFrequency = previous.nudgeFrequency
                            if (filePatch.modelMaxLimit)
                                rollbackPatch.modelMaxLimit = {
                                    modelKey: filePatch.modelMaxLimit.modelKey,
                                    value:
                                        previous.modelMaxLimits?.[
                                            filePatch.modelMaxLimit.modelKey
                                        ] ?? null,
                                }
                            if (filePatch.modelMinLimit)
                                rollbackPatch.modelMinLimit = {
                                    modelKey: filePatch.modelMinLimit.modelKey,
                                    value:
                                        previous.modelMinLimits?.[
                                            filePatch.modelMinLimit.modelKey
                                        ] ?? null,
                                }
                            if (
                                Object.keys(rollbackPatch).length > 0 &&
                                !updateGlobalConfigFile(rollbackPatch, ctx.location.directory)
                            ) {
                                logger.warn(
                                    "Failed to roll back global DCP config on disk after mode reload failure",
                                )
                            }
                            logger.warn("Failed to reload compress tool after mode switch", {
                                error: error instanceof Error ? error.message : String(error),
                            })
                            throw error
                        }
                    }
                }
                if (patch.modelKey) {
                    const key = patch.modelKey
                    if (patch.modelMaxContextLimit !== undefined) {
                        config.compress.modelMaxLimits ??= {}
                        if (patch.modelMaxContextLimit === null)
                            delete config.compress.modelMaxLimits[key]
                        else
                            config.compress.modelMaxLimits[key] = patch.modelMaxContextLimit as
                                number | `${number}%`
                    }
                    if (patch.modelMinContextLimit !== undefined) {
                        config.compress.modelMinLimits ??= {}
                        if (patch.modelMinContextLimit === null)
                            delete config.compress.modelMinLimits[key]
                        else
                            config.compress.modelMinLimits[key] = patch.modelMinContextLimit as
                                number | `${number}%`
                    }
                }
                return {}
            }),
        configureSession: ({ sessionID, ...patch }) =>
            serial(sessionID, async () => {
                const { state } = await load(sessionID)
                if (patch.showCompression !== undefined)
                    state.sessionSettings.showCompression = patch.showCompression
                if (patch.protectUserMessages !== undefined)
                    state.sessionSettings.protectUserMessages = patch.protectUserMessages
                if (patch.turnProtection !== undefined)
                    state.sessionSettings.turnProtection = patch.turnProtection
                if (patch.footerIndicator !== undefined)
                    state.sessionSettings.footerIndicator = patch.footerIndicator
                await saveSessionState(state, logger)
                // Clear any reminder already shown in the prompt footer.
                if (patch.footerIndicator === false) await emitNudge?.(sessionID, null, false)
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
    return () => {
        sessions.clear()
        limits.clear()
        lastFooter.clear()
        nudgeEpisodes.clear()
        reminderKinds.clear()
        modelLimitKeys.clear()
        selfCompressLastRun.clear()
        overflowRecoveryLast.clear()
    }
}
