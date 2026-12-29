import type { Logger } from "../logger"
import type { SessionState, WithParts } from "../state"
import type { CompressionMode } from "../state/types"
import { AssistantMessage } from "@opencode-ai/sdk/v2"
import { countAllMessageTokens, countTokens, getCurrentTokenUsage } from "../token-utils"
import { isIgnoredUserMessage } from "../messages/query"
import { countLiveMessageTokens } from "../messages/prune"
import { isMessageCompacted } from "../state/utils"
import {
    allocateBlockId,
    allocateRunId,
    applyCompressionState,
    estimateRemovedTokens,
    minimumCompressionSavings,
    wrapCompressedSummary,
} from "./state"
import { buildSearchContext, resolveSelection } from "./search"
import type { BoundaryReference, CompressionStateInput, SelectionResolution } from "./types"

// When the context grows past the model's hard ceiling the provider rejects the
// request before the model can answer, so the model-driven compress tool never
// runs and the session is stuck. Self-compression is the escape: DCP keeps the
// recent working set (the "tail") verbatim and summarizes the older content
// into compression blocks itself, using stateless generate.text calls that do
// not depend on the model answering the rejected request.
export const SELF_COMPRESS_DEFAULT_TAIL_TOKENS = 50_000
// Each summarization call carries one chunk. Size chunks against the model's
// window so the call plus its summary fit; fall back when the limit is unknown.
const SELF_COMPRESS_CHUNK_FRACTION = 0.5
const SELF_COMPRESS_CHUNK_FALLBACK = 50_000
const SELF_COMPRESS_CHUNK_MIN = 20_000
// The verbatim tail must leave room for the summaries and system prompt. On small
// windows a fixed tail could exceed the whole limit, so cap it as a fraction.
const SELF_COMPRESS_TAIL_MAX_FRACTION = 0.6
// The provider rejects a request when prompt tokens plus the output reserve exceed
// the window, so waiting until the estimate passes the full ceiling is too late —
// the request is already rejected in the band between (ceiling - reserve) and the
// ceiling. Leave this many tokens of headroom so self-compression fires before the
// rejection. The reserve covers the model's output max_tokens plus estimate
// undercount (system-prompt delta, injected nudges, ID tags).
export const SELF_COMPRESS_HEADROOM_TOKENS = 4096

export interface SelfCompressDeps {
    state: SessionState
    logger: Logger
    messages: WithParts[]
    tailTokens: number
    mode: CompressionMode
    generateText: (prompt: string) => Promise<string>
    // Optional lower target (for example the configured maxContextLimit when
    // nudges stalled): require enough savings to bring the estimate under it.
    targetTokens?: number
}

export interface SelfCompressResult {
    blocksCreated: number
    compressedTokens: number
    savedTokens: number
}

export interface MessageChunk {
    startIndex: number
    endIndex: number
}

// Walk backwards from the newest message and return the first index of the most
// recent `tailTokens` worth of context. Everything at or above this index is the
// recent working set and stays verbatim; everything below is older context.
export function findTailStartIndex(messages: WithParts[], tailTokens: number): number {
    if (tailTokens <= 0 || messages.length === 0) return messages.length
    let accumulated = 0
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index]
        if (!message) continue
        accumulated += countAllMessageTokens(message)
        if (accumulated >= tailTokens) return index
    }
    return 0
}

// Estimate the size of the request about to be sent. getCurrentTokenUsage only
// reflects the previous exchange, so a rejected request freezes it below the
// ceiling while the incoming request (previous context + the new user message) is
// already over. Adding the tokens appended after the last assistant message closes
// that gap so self-compression fires before the request is rejected.
export function estimateIncomingContextTokens(state: SessionState, messages: WithParts[]): number {
    const previous = getCurrentTokenUsage(state, messages)
    let lastAssistantIndex = -1
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index]
        if (!message || message.info.role !== "assistant") continue
        const output = (message.info as AssistantMessage).tokens?.output ?? 0
        if (output > 0) {
            lastAssistantIndex = index
            break
        }
    }
    let appended = 0
    for (let index = lastAssistantIndex + 1; index < messages.length; index++) {
        const message = messages[index]
        if (message) appended += countAllMessageTokens(message)
    }
    return previous + appended
}

// Split the older messages (before the tail) into whole-message chunks that each
// stay under `chunkTokens`, so every summarization call fits the model window.
export function chunkOlderMessages(
    messages: WithParts[],
    tailStartIndex: number,
    chunkTokens: number,
): MessageChunk[] {
    const chunks: MessageChunk[] = []
    let startIndex = 0
    let accumulated = 0
    for (let index = 0; index < tailStartIndex; index++) {
        const message = messages[index]
        if (!message) continue
        const tokens = countAllMessageTokens(message)
        // Always start a new chunk when the current one is empty, so a single
        // oversized message still gets summarized instead of being dropped.
        if (accumulated > 0 && accumulated + tokens > chunkTokens) {
            chunks.push({ startIndex, endIndex: index - 1 })
            startIndex = index
            accumulated = 0
        }
        accumulated += tokens
    }
    if (startIndex < tailStartIndex) {
        chunks.push({ startIndex, endIndex: tailStartIndex - 1 })
    }
    return chunks
}

export function selfCompressChunkTokens(modelContextLimit: number | undefined): number {
    if (modelContextLimit === undefined || modelContextLimit <= 0) {
        return SELF_COMPRESS_CHUNK_FALLBACK
    }
    return Math.max(
        SELF_COMPRESS_CHUNK_MIN,
        Math.floor(modelContextLimit * SELF_COMPRESS_CHUNK_FRACTION),
    )
}

// Cap the verbatim tail so it cannot exceed the model window on small-context
// models. Without a known limit the configured tail is used as-is.
export function clampTailTokens(tailTokens: number, modelContextLimit: number | undefined): number {
    if (modelContextLimit === undefined || modelContextLimit <= 0) {
        return tailTokens
    }
    return Math.min(
        tailTokens,
        Math.max(1, Math.floor(modelContextLimit * SELF_COMPRESS_TAIL_MAX_FRACTION)),
    )
}

// The estimate at which self-compression must fire. The provider rejects a request
// once prompt + output reserve exceeds the window, so this sits below the ceiling
// by the headroom reserve. On a window too small to reserve from, fall back to the
// ceiling so self-compression does not fire on every request.
export function selfCompressTriggerThreshold(modelContextLimit: number): number {
    const threshold = modelContextLimit - SELF_COMPRESS_HEADROOM_TOKENS
    return threshold > 0 ? threshold : modelContextLimit
}

// Tool input/output can hold circular references; JSON.stringify would throw and
// abort the whole summarization. Fall back to a stable string instead.
function safeJsonStringify(value: unknown): string {
    try {
        return JSON.stringify(value)
    } catch {
        return String(value)
    }
}

// Render messages as readable plaintext for the summarization prompt. Tool parts
// contribute their input/output so the summary keeps what the tools did.
export function serializeMessagesForSummary(messages: WithParts[]): string {
    const lines: string[] = []
    for (const message of messages) {
        if (!message || isIgnoredUserMessage(message)) continue
        const role = message.info.role
        const texts: string[] = []
        for (const part of Array.isArray(message.parts) ? message.parts : []) {
            if (part.type === "text") {
                texts.push(part.text)
            } else if (part.type === "tool") {
                const name = (part as { tool?: string }).tool ?? "tool"
                const state = (
                    part as { state?: { status?: string; input?: unknown; output?: unknown } }
                ).state
                const input = state?.input === undefined ? "" : safeJsonStringify(state.input)
                const output =
                    state?.output === undefined
                        ? ""
                        : typeof state.output === "string"
                          ? state.output
                          : safeJsonStringify(state.output)
                texts.push(`[tool ${name} ${state?.status ?? ""}] ${input} ${output}`.trim())
            }
        }
        const body = texts.join("\n").trim()
        if (body.length === 0) continue
        lines.push(`[${role}] ${body}`)
    }
    return lines.join("\n\n")
}

export function buildSelfCompressPrompt(serialized: string): string {
    return [
        "You are compressing part of a conversation into a replacement summary.",
        "The excerpt below is older context that is being removed from the live window.",
        "Produce a complete, high-fidelity technical summary so work can continue without the original text.",
        "",
        "Preserve: file paths, function signatures, decisions, constraints, key findings, code, errors, and the user's intent.",
        "Strip noise: failed attempts that led nowhere, verbose tool output, and settled back-and-forth.",
        "Write plain prose; do not answer questions contained in the excerpt.",
        "",
        "<conversation-excerpt>",
        serialized,
        "</conversation-excerpt>",
    ].join("\n")
}

// Derive a short display topic from the chunk so /dcp decompress listings stay
// distinguishable without a separate topic-derivation call.
export function deriveChunkTopic(messages: WithParts[]): string {
    for (const message of messages) {
        if (!message || message.info.role !== "user") continue
        if (isIgnoredUserMessage(message)) continue
        for (const part of Array.isArray(message.parts) ? message.parts : []) {
            if (part.type !== "text") continue
            const firstLine = part.text.trim().split("\n")[0]?.trim()
            if (!firstLine) continue
            return firstLine.length > 60 ? `${firstLine.slice(0, 57)}...` : firstLine
        }
    }
    return "over-limit compression"
}

function buildSelection(
    state: SessionState,
    messages: WithParts[],
    startIndex: number,
    endIndex: number,
): SelectionResolution {
    const searchContext = buildSearchContext(state, messages)
    const startMessage = messages[startIndex]
    const endMessage = messages[endIndex]
    if (!startMessage || !endMessage) {
        throw new Error("Self-compress chunk has no boundary messages")
    }
    const startReference: BoundaryReference = {
        kind: "message",
        rawIndex: startIndex,
        messageId: startMessage.info.id,
    }
    const endReference: BoundaryReference = {
        kind: "message",
        rawIndex: endIndex,
        messageId: endMessage.info.id,
    }
    return resolveSelection(searchContext, startReference, endReference, state)
}

// Smallest verbatim tail to keep when shrinking the tail to free space. The
// configured tail stays untouched while the context fits; this only guides the
// fallback when the configured tail leaves no older context worth summarizing.
export const SELF_COMPRESS_MIN_TAIL_TOKENS = 1_000

export function selfCompressTailCandidates(
    effectiveTail: number,
    modelContextLimit: number | undefined,
): number[] {
    if (effectiveTail <= 0) return [0]
    const base = modelContextLimit && modelContextLimit > 0 ? modelContextLimit : effectiveTail
    const minTail = Math.max(SELF_COMPRESS_MIN_TAIL_TOKENS, Math.floor(base * 0.02))
    const candidates: number[] = []
    let tail = effectiveTail
    while (true) {
        candidates.push(tail)
        if (tail <= minTail) break
        const next = Math.max(minTail, Math.floor(tail / 2))
        if (next >= tail) break
        tail = next
    }
    return candidates
}

// Summarize the older context into compression blocks while keeping the tail.
// Returns the number of blocks created and the tokens they replace. Blocks are
// anchored to message IDs, so /dcp decompress can restore them later. If the
// configured tail leaves too little older context to save meaningful tokens,
// halve the tail and retry so a nearly-full session still recovers instead of
// looping on tiny summaries.
export async function selfCompressOverLimit(deps: SelfCompressDeps): Promise<SelfCompressResult> {
    const { state, logger, messages, tailTokens, mode, generateText } = deps
    const effectiveTailTokens = clampTailTokens(tailTokens, state.modelContextLimit)
    const limit = state.modelContextLimit
    const trigger =
        limit !== undefined && limit > 0 ? selfCompressTriggerThreshold(limit) : undefined
    const beforeEstimate = estimateIncomingContextTokens(state, messages)
    const target =
        deps.targetTokens !== undefined && deps.targetTokens > 0
            ? trigger !== undefined
                ? Math.min(deps.targetTokens, trigger)
                : deps.targetTokens
            : trigger
    const overage = target !== undefined ? Math.max(0, beforeEstimate - target) : 0
    const minSavings = minimumCompressionSavings(limit)
    const requiredSavings = Math.max(minSavings, overage)
    const runId = allocateRunId(state)
    const chunkTokens = selfCompressChunkTokens(limit)
    let blocksCreated = 0
    let compressedTokens = 0
    let totalSavings = 0

    for (const tail of selfCompressTailCandidates(effectiveTailTokens, limit)) {
        const activeMessages = messages.filter(
            (message) => message && !isMessageCompacted(state, message),
        )
        const tailStartIndex = findTailStartIndex(activeMessages, tail)
        if (tailStartIndex <= 0) continue

        const olderTokens = activeMessages
            .slice(0, tailStartIndex)
            .reduce((sum, message) => sum + countLiveMessageTokens(state, message), 0)
        if (olderTokens <= minSavings) continue

        const chunks = chunkOlderMessages(activeMessages, tailStartIndex, chunkTokens)
        if (chunks.length === 0) continue

        let generationFailed = false
        const prepared: Array<{
            chunkMessages: WithParts[]
            selection: SelectionResolution
            anchorMessageId: string
            endMessageId: string
            trimmed: string
            removedTokens: number
        }> = []
        let passRemoved = 0
        let passSummary = 0

        for (const chunk of chunks) {
            const chunkMessages = activeMessages.slice(chunk.startIndex, chunk.endIndex + 1)
            const serialized = serializeMessagesForSummary(chunkMessages)
            if (serialized.length === 0) continue

            let selection: SelectionResolution
            try {
                selection = buildSelection(state, activeMessages, chunk.startIndex, chunk.endIndex)
            } catch (error) {
                logger.warn("DCP self-compress: failed to resolve chunk selection", {
                    error: error instanceof Error ? error.message : String(error),
                })
                continue
            }

            let summary: string
            try {
                summary = await generateText(buildSelfCompressPrompt(serialized))
            } catch (error) {
                logger.warn("DCP self-compress: summarization failed", {
                    error: error instanceof Error ? error.message : String(error),
                })
                generationFailed = true
                continue
            }
            const trimmed = summary.trim()
            if (trimmed.length === 0) continue

            const removedTokens = estimateRemovedTokens(state, selection)
            const summaryTokens = countTokens(wrapCompressedSummary(1, trimmed, state.idFormat))
            if (removedTokens <= summaryTokens) continue

            const anchorMessageId = selection.messageIds[0] ?? chunkMessages[0]?.info.id ?? ""
            const endMessageId =
                selection.messageIds[selection.messageIds.length - 1] ??
                chunkMessages[chunkMessages.length - 1]?.info.id ??
                anchorMessageId
            prepared.push({
                chunkMessages,
                selection,
                anchorMessageId,
                endMessageId,
                trimmed,
                removedTokens,
            })
            passRemoved += removedTokens
            passSummary += summaryTokens
        }

        if (prepared.length === 0) {
            if (generationFailed) break
            continue
        }

        const passSavings = passRemoved - passSummary
        if (passSavings < minSavings) {
            logger.debug("DCP self-compress skipped: savings too small", {
                tail,
                passSavings,
                minSavings,
            })
            if (generationFailed) break
            continue
        }

        for (const plan of prepared) {
            const blockId = allocateBlockId(state)
            const wrappedSummary = wrapCompressedSummary(blockId, plan.trimmed, state.idFormat)
            const summaryTokens = countTokens(wrappedSummary)
            const input: CompressionStateInput = {
                topic: deriveChunkTopic(plan.chunkMessages),
                batchTopic: "over-limit self-compression",
                startId: plan.anchorMessageId,
                endId: plan.endMessageId,
                mode,
                runId,
                compressMessageId: plan.anchorMessageId,
                summaryTokens,
            }
            applyCompressionState(
                state,
                input,
                plan.selection,
                plan.anchorMessageId,
                blockId,
                wrappedSummary,
                plan.selection.requiredBlockIds,
            )
            blocksCreated += 1
            compressedTokens += plan.removedTokens
            totalSavings += plan.removedTokens - summaryTokens
            logger.info("DCP self-compressed older context", {
                blockId,
                messages: plan.selection.messageIds.length,
                tokens: plan.removedTokens,
            })
        }

        if (totalSavings >= requiredSavings) break
    }

    if (blocksCreated === 0) {
        logger.debug("DCP self-compress skipped: no meaningful savings", {
            effectiveTailTokens,
            minSavings,
        })
    }
    return { blocksCreated, compressedTokens, savedTokens: totalSavings }
}
