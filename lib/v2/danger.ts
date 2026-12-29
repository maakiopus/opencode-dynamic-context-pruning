// When context usage climbs this close to the model's hard ceiling the session
// has almost no headroom left, so DCP stops waiting for the model to answer the
// soft nudges and forces a compress after far fewer requests. Without this, a
// nearly-full session that only makes a few requests (long idle gaps, or an
// episode counter reset by a restart) can creep past the ceiling before the
// normal force threshold is ever reached.
export const DANGER_CONTEXT_PERCENT = 0.9
export const DANGER_FORCE_AFTER_REQUESTS = 3

// Cap transcript auto-trigger notices per episode. Repeating the same synthetic
// steer message every few requests while a model ignores compression just adds
// permanent tokens to the context it is asking to shrink.
export const AUTO_TRIGGER_MAX_POSTS_PER_EPISODE = 3

export function canPostAutoTrigger(autoForceCount: number): boolean {
    return autoForceCount < AUTO_TRIGGER_MAX_POSTS_PER_EPISODE
}

export interface StalledFallbackInput {
    stalledNudges: boolean
    skipForState: boolean
    lastAssistantCompressed: boolean
    incomingEstimate: number
    resolvedMax: number | undefined
    modelContextLimit: number | undefined
    summaryBufferTokens: number
}

// Target for the proactive self-compress fallback once auto-trigger notices
// are exhausted. Returns undefined unless the previous episode actually
// stalled, the current turn is eligible for DCP actions, and the incoming
// request still exceeds the effective (summaryBuffer-extended) max.
export function stalledSelfCompressTarget(input: StalledFallbackInput): number | undefined {
    if (!input.stalledNudges || input.skipForState || input.lastAssistantCompressed)
        return undefined
    if (input.resolvedMax === undefined || input.modelContextLimit === undefined) return undefined
    const effectiveMax = Math.min(
        input.resolvedMax + input.summaryBufferTokens,
        input.modelContextLimit,
    )
    return input.incomingEstimate > effectiveMax ? effectiveMax : undefined
}

// A missing or non-positive model limit means the danger margin cannot be
// resolved, so the caller falls back to the normal force threshold.
export function isOverDangerContext(used: number, modelContextLimit: number | undefined): boolean {
    if (modelContextLimit === undefined || modelContextLimit <= 0) {
        return false
    }
    // Inclusive boundary: hitting the danger percentage exactly counts as danger.
    return used >= DANGER_CONTEXT_PERCENT * modelContextLimit
}

export function autoForceThreshold(overDanger: boolean, normalThreshold: number): number {
    return overDanger ? DANGER_FORCE_AFTER_REQUESTS : normalThreshold
}

// The auto-force fires once an over-max episode persists without a compress. The
// danger margin forces even when the configured max is higher, so a max threshold
// above the danger percentage still cannot creep past the ceiling.
export function shouldAutoForce(
    overMax: boolean,
    overDanger: boolean,
    totalRequests: number,
    normalThreshold: number,
): boolean {
    const threshold = autoForceThreshold(overDanger, normalThreshold)
    return (overDanger || overMax) && totalRequests >= threshold
}

// A model mid-task keeps ignoring the auto-compress trigger, so the prompt escalates
// once it has ignored the trigger a few times, and the forcefulness scales with the
// headroom left: the closer to the ceiling, the more urgent the wording. Level 0 is
// the base prompt; higher levels add ignore-count and rejection-risk framing.
export const AUTO_TRIGGER_ESCALATE_AFTER = 2
const ESCALATE_FIRM_HEADROOM_FRACTION = 0.15
const ESCALATE_URGENT_HEADROOM_FRACTION = 0.05

export function autoTriggerLevel(
    used: number,
    modelContextLimit: number | undefined,
    autoForceCount: number,
): 0 | 1 | 2 {
    // Stay at the base prompt until the model has actually ignored the trigger a
    // few times; a first trigger should not shout.
    if (autoForceCount < AUTO_TRIGGER_ESCALATE_AFTER) return 0
    // Without a known limit there is no headroom to gauge, so stay at the base.
    if (modelContextLimit === undefined || modelContextLimit <= 0) return 0
    const headroomFraction = (modelContextLimit - used) / modelContextLimit
    if (headroomFraction < ESCALATE_URGENT_HEADROOM_FRACTION) return 2
    if (headroomFraction < ESCALATE_FIRM_HEADROOM_FRACTION) return 1
    return 0
}
