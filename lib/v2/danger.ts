// When context usage climbs this close to the model's hard ceiling the session
// has almost no headroom left, so DCP stops waiting for the model to answer the
// soft nudges and forces a compress after far fewer requests. Without this, a
// nearly-full session that only makes a few requests (long idle gaps, or an
// episode counter reset by a restart) can creep past the ceiling before the
// normal force threshold is ever reached.
export const DANGER_CONTEXT_PERCENT = 0.9
export const DANGER_FORCE_AFTER_REQUESTS = 3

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
