import type { PluginConfig } from "../config"
import type { SessionState, WithParts } from "../state"
import { getActiveSummaryTokenUsage } from "../state/utils"
import { getModelInfo, resolveContextTokenLimit } from "../messages/inject/utils"
import { isOverDangerContext } from "../v2/danger"
import { estimateIncomingContextTokens } from "./self"
import { minimumCompressionSavings } from "./state"

export interface CompressionSavingsRequirement {
    enforce: boolean
    requiredSavings: number
}

export function compressionSavingsRequirement(
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
): CompressionSavingsRequirement {
    const { providerId, modelId } = getModelInfo(messages)
    const maxContextLimit = resolveContextTokenLimit(config, state, providerId, modelId, "max")
    const summaryExtension = config.compress.summaryBuffer ? getActiveSummaryTokenUsage(state) : 0
    const effectiveMax =
        maxContextLimit === undefined ? undefined : maxContextLimit + summaryExtension
    const currentTokens = estimateIncomingContextTokens(state, messages)
    const overage = effectiveMax === undefined ? 0 : Math.max(0, currentTokens - effectiveMax)
    const overLimit = effectiveMax !== undefined && currentTokens > effectiveMax
    const overDanger = isOverDangerContext(currentTokens, state.modelContextLimit)
    const minimum = minimumCompressionSavings(state.modelContextLimit)
    return {
        enforce: overLimit || overDanger,
        requiredSavings: minimum + overage,
    }
}

export function assertCompressionSavings(
    requirement: CompressionSavingsRequirement,
    removedTokens: number,
    summaryTokens: number,
    config: PluginConfig,
): void {
    if (!requirement.enforce) return
    const savings = removedTokens - summaryTokens
    if (savings >= requirement.requiredSavings) return
    const protectHint =
        config.compress.mode === "range" && config.compress.protectUserMessages
            ? " Protected user messages are copied into summaries verbatim; compress ranges with fewer user messages or turn off Protect user messages in Session settings."
            : ""
    throw new Error(
        `Compression rejected: net savings ${savings} tokens (removed ${removedTokens}, summary ${summaryTokens}) is below the required ${requirement.requiredSavings} tokens near the context limit. Choose a larger closed range or write a shorter summary; a tiny compression only replaces freed context with a new summary.${protectHint}`,
    )
}
