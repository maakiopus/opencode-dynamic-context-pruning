import type { SessionState, ToolStatus, WithParts } from "./index"
import type { Logger } from "../logger"
import { PluginConfig } from "../config"
import { isMessageCompacted } from "./utils"
import { countToolTokens } from "../token-utils"

const MAX_TOOL_CACHE_SIZE = 1000

/**
 * Sync tool parameters from session messages.
 */
export function syncToolCache(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
): void {
    try {
        logger.info("Syncing tool parameters from OpenCode messages")

        let turnCounter = 0
        const activeCallIds = new Set<string>()
        type ToolPart = Extract<WithParts["parts"][number], { type: "tool" }>
        const pendingInsertions: Array<{ part: ToolPart; turn: number }> = []

        for (const msg of messages) {
            if (isMessageCompacted(state, msg)) {
                continue
            }

            const parts = Array.isArray(msg.parts) ? msg.parts : []
            for (const part of parts) {
                if (part.type === "step-start") {
                    turnCounter++
                    continue
                }

                if (part.type !== "tool" || !part.callID) {
                    continue
                }

                activeCallIds.add(part.callID)

                const turnProtectionEnabled = config.turnProtection.enabled
                const turnProtectionTurns = config.turnProtection.turns
                const isProtectedByTurn =
                    turnProtectionEnabled &&
                    turnProtectionTurns > 0 &&
                    state.currentTurn - turnCounter < turnProtectionTurns

                const existing = state.toolParameters.get(part.callID)
                if (existing) {
                    const nextStatus = part.state.status as ToolStatus | undefined
                    if (existing.status !== nextStatus || existing.tokenCount === undefined) {
                        existing.status = nextStatus
                        existing.error =
                            part.state.status === "error" ? part.state.error : undefined
                        existing.metadata =
                            "metadata" in part.state ? part.state.metadata : undefined
                        existing.tokenCount = countToolTokens(part)
                    }
                    continue
                }

                if (isProtectedByTurn) {
                    continue
                }

                // Defer insertions to a second pass (below). Inserting inline
                // at the cap either churns (evict+reinsert each sync) or, if
                // gated without eviction, deadlocks the cache at the cap.
                pendingInsertions.push({ part, turn: turnCounter })
            }
        }

        // Free slots held by tools no longer in the live messages (compacted
        // or pruned away), so new tools can be cached again.
        if (state.toolParameters.size >= MAX_TOOL_CACHE_SIZE) {
            for (const key of state.toolParameters.keys()) {
                if (state.toolParameters.size < MAX_TOOL_CACHE_SIZE) break
                if (!activeCallIds.has(key)) state.toolParameters.delete(key)
            }
        }

        for (const { part, turn } of pendingInsertions) {
            if (state.toolParameters.size >= MAX_TOOL_CACHE_SIZE) break
            if (!part.callID || state.toolParameters.has(part.callID)) continue
            const tokenCount = countToolTokens(part)
            state.toolParameters.set(part.callID, {
                tool: part.tool,
                parameters: part.state?.input ?? {},
                metadata: "metadata" in part.state ? part.state.metadata : undefined,
                status: part.state.status as ToolStatus | undefined,
                error: part.state.status === "error" ? part.state.error : undefined,
                turn,
                tokenCount,
            })
            logger.info(
                `Cached tool id: ${part.callID} (turn ${turn}${tokenCount !== undefined ? `, ${tokenCount} tokens` : ""})`,
            )
        }

        logger.info(
            `Synced cache - size: ${state.toolParameters.size}, currentTurn: ${state.currentTurn}`,
        )
        trimToolParametersCache(state, activeCallIds)
    } catch (error) {
        logger.warn("Failed to sync tool parameters from OpenCode", {
            error: error instanceof Error ? error.message : String(error),
        })
    }
}

/**
 * Trim the tool parameters cache to prevent unbounded memory growth.
 * Evicts inactive entries first, then uses FIFO eviction on remaining entries.
 */
export function trimToolParametersCache(state: SessionState, activeCallIds?: Set<string>): void {
    if (state.toolParameters.size <= MAX_TOOL_CACHE_SIZE) {
        return
    }

    if (activeCallIds) {
        for (const key of state.toolParameters.keys()) {
            if (state.toolParameters.size <= MAX_TOOL_CACHE_SIZE) {
                return
            }
            if (!activeCallIds.has(key)) {
                state.toolParameters.delete(key)
            }
        }
    }

    if (state.toolParameters.size <= MAX_TOOL_CACHE_SIZE) {
        return
    }

    const keysToRemove = Array.from(state.toolParameters.keys()).slice(
        0,
        state.toolParameters.size - MAX_TOOL_CACHE_SIZE,
    )

    for (const key of keysToRemove) {
        state.toolParameters.delete(key)
    }
}
