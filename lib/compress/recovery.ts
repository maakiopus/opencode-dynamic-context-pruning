import type { Logger } from "../logger"
import type { SessionState, WithParts } from "../state"
import type { CompressionMode } from "../state/types"
import { selfCompressOverLimit } from "./self"

export interface RecoveryDeps {
    state: SessionState
    logger: Logger
    messages: WithParts[]
    tailTokens: number
    mode: CompressionMode
    generateText: (prompt: string) => Promise<string>
    nativeCompact?: () => Promise<boolean>
}

export interface RecoveryResult {
    blocksCreated: number
    compressedTokens: number
    savedTokens: number
    usedNativeCompaction: boolean
}

const CONTEXT_OVERFLOW_PATTERN =
    /context (?:length|window|size|limit)|maximum context|exceeds the available context|context_length_exceeded|too many tokens|prompt is too long|input is too long|token limit|max(?:imum)? (?:input|prompt) tokens|input token count[^.\n]*exceeds|exceeds the maximum(?: number of)? tokens/i

const CONTEXT_OVERFLOW_STATUSES = new Set([400, 413, 422, 500])

export function isContextOverflowFailure(status: number, message: string): boolean {
    if (!CONTEXT_OVERFLOW_STATUSES.has(status)) return false
    return CONTEXT_OVERFLOW_PATTERN.test(message)
}

export function shouldStartOverflowRecovery(
    status: number,
    message: string,
    lastRunAt: number,
    now: number,
    cooldownMs: number,
): boolean {
    if (now - lastRunAt < cooldownMs) return false
    return isContextOverflowFailure(status, message)
}

export interface AutoRecoverPolicy {
    selfCompress: boolean
    manualMode: boolean
    blocked: boolean
}

export function canAutoRecover(policy: AutoRecoverPolicy): boolean {
    return policy.selfCompress && !policy.manualMode && !policy.blocked
}

// Post-full-context recovery: self-compress the older messages with stateless
// summary calls (works even when the main context cannot be sent to the
// provider), then fall back to host native compaction when self-compress finds
// nothing useful to remove.
export async function recoverContext(deps: RecoveryDeps): Promise<RecoveryResult> {
    const { state, logger, messages, tailTokens, mode, generateText, nativeCompact } = deps
    let result = { blocksCreated: 0, compressedTokens: 0, savedTokens: 0 }
    try {
        result = await selfCompressOverLimit({
            state,
            logger,
            messages,
            tailTokens,
            mode,
            generateText,
        })
    } catch (error) {
        logger.warn("DCP recovery self-compress failed", {
            error: error instanceof Error ? error.message : String(error),
        })
    }

    let usedNativeCompaction = false
    if (result.blocksCreated === 0 && nativeCompact) {
        try {
            usedNativeCompaction = await nativeCompact()
        } catch (error) {
            logger.warn("DCP recovery native compaction failed", {
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }

    return { ...result, usedNativeCompaction }
}
