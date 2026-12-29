/**
 * DCP Manual mode command handler.
 * Handles toggling manual mode and triggering individual tool executions.
 *
 * Usage:
 *   /dcp manual [on|off]  - Toggle manual mode or set explicit state
 *   /dcp-compress [focus]  - Trigger manual compress execution
 */

import type { Logger } from "../logger"
import type { SessionState, WithParts } from "../state"
import type { PluginConfig } from "../config"
import { sendIgnoredMessage } from "../ui/notification"
import { saveManualModeSetting } from "../state/persistence"
import { getCurrentParams } from "../token-utils"
import { buildCompressedBlockGuidance } from "../prompts/extensions/nudge"
import { isIgnoredUserMessage } from "../messages/query"

const MANUAL_MODE_ON = "Manual mode is now ON. Use /dcp-compress to trigger context tools manually."

const MANUAL_MODE_OFF = "Manual mode is now OFF."

const COMPRESS_TRIGGER_PROMPT = [
    "<compress triggered manually>",
    "Manual mode trigger received. You must now use the compress tool.",
    "Find the most significant completed conversation content that can be compressed into a high-fidelity technical summary.",
    "Follow the active compress mode, preserve all critical implementation details, and choose safe targets.",
    "Return after compress with a brief explanation of what content was compressed.",
].join("\n\n")

function getTriggerPrompt(
    tool: "compress",
    state: SessionState,
    config: PluginConfig,
    userFocus?: string,
): string {
    const base = COMPRESS_TRIGGER_PROMPT
    const compressedBlockGuidance =
        config.compress.mode === "message" ? "" : buildCompressedBlockGuidance(state)

    const sections = [base, compressedBlockGuidance]
    if (userFocus && userFocus.trim().length > 0) {
        sections.push(`Additional user focus:\n${userFocus.trim()}`)
    }

    return sections.join("\n\n")
}

// Safety-net trigger for models that ignore context-limit nudges: posted as its
// own synthetic steer message (like /dcp-compress), so it never overwrites a real
// user message, and states why compression is being forced. A model mid-task keeps
// ignoring it, so `escalation` raises the forcefulness as the ignore count grows and
// headroom shrinks (see autoTriggerLevel). Level 0 is the base prompt.
export function buildAutoTriggerPrompt(
    state: SessionState,
    config: PluginConfig,
    overMax = true,
    escalation: { level: 0 | 1 | 2; ignoredCount: number } = { level: 0, ignoredCount: 0 },
): string {
    const compressedBlockGuidance =
        config.compress.mode === "message" ? "" : buildCompressedBlockGuidance(state)
    const reason = overMax
        ? "the context limit has been exceeded and compression has not run yet"
        : "the context is nearly full and compression has not run yet"

    const sections = [
        "<compress triggered automatically>",
        `DCP auto-trigger: ${reason}.`,
        "You must now use the compress tool before continuing normal work.",
        "Pick the largest closed completed ranges that are safe to compress, preserve all critical details,",
        "and keep summaries lean so the compression frees real room.",
        "Tiny compressions that only free a few hundred tokens are rejected; select a larger older range or write a shorter summary.",
        "Return after compress with a brief explanation of what was compressed.",
    ]
    if (escalation.level >= 1) {
        sections.push(
            `This is auto-compress trigger number ${escalation.ignoredCount} in this ` +
                `episode and the compress tool has not run yet. Stopping to compress now is more ` +
                `important than the next step of the current task.`,
        )
    }
    if (escalation.level >= 2) {
        sections.push(
            "Context is nearly full. If compression does not run on this turn, the next request may " +
                "be rejected for exceeding the context window.",
        )
    }
    sections.push(compressedBlockGuidance)

    return sections.filter((section) => section.trim().length > 0).join("\n\n")
}

export interface ManualCommandContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
}

export async function handleManualToggleCommand(
    ctx: ManualCommandContext,
    modeArg?: string,
): Promise<void> {
    const { client, state, logger, sessionId, messages } = ctx

    if (modeArg === "on") {
        state.manualMode = "active"
    } else if (modeArg === "off") {
        state.manualMode = false
    } else {
        state.manualMode = state.manualMode ? false : "active"
    }

    const params = getCurrentParams(state, messages, logger)
    await sendIgnoredMessage(
        client,
        sessionId,
        state.manualMode ? MANUAL_MODE_ON : MANUAL_MODE_OFF,
        params,
        logger,
    )
    await saveManualModeSetting(sessionId, !!state.manualMode, logger)

    logger.info("Manual mode toggled", { manualMode: state.manualMode })
}

export async function handleManualTriggerCommand(
    ctx: ManualCommandContext,
    tool: "compress",
    userFocus?: string,
): Promise<string | null> {
    return getTriggerPrompt(tool, ctx.state, ctx.config, userFocus)
}

export function applyPendingManualTrigger(
    state: SessionState,
    messages: WithParts[],
    logger: Logger,
): void {
    const pending = state.pendingManualTrigger
    if (!pending) {
        return
    }

    if (!state.sessionId || pending.sessionId !== state.sessionId) {
        state.pendingManualTrigger = null
        return
    }

    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info.role !== "user" || isIgnoredUserMessage(msg)) {
            continue
        }

        for (const part of msg.parts) {
            if (part.type !== "text" || part.ignored || part.synthetic) {
                continue
            }

            part.text = pending.prompt
            state.pendingManualTrigger = null
            logger.debug("Applied manual prompt", { sessionId: pending.sessionId })
            return
        }
    }

    state.pendingManualTrigger = null
}
