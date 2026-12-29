import assert from "node:assert/strict"
import test from "node:test"
import {
    AUTO_TRIGGER_ESCALATE_AFTER,
    AUTO_TRIGGER_MAX_POSTS_PER_EPISODE,
    DANGER_CONTEXT_PERCENT,
    DANGER_FORCE_AFTER_REQUESTS,
    autoForceThreshold,
    autoTriggerLevel,
    canPostAutoTrigger,
    isOverDangerContext,
    shouldAutoForce,
    stalledSelfCompressTarget,
} from "../lib/v2/danger"

const NORMAL_THRESHOLD = 10

test("danger margin resolves against the model context limit", () => {
    const limit = 262144
    assert.equal(isOverDangerContext(limit * DANGER_CONTEXT_PERCENT, limit), true)
    assert.equal(isOverDangerContext(limit * DANGER_CONTEXT_PERCENT - 1, limit), false)
    assert.equal(isOverDangerContext(limit, limit), true)
})

test("danger margin is inert without a resolvable model limit", () => {
    assert.equal(isOverDangerContext(999999, undefined), false)
    assert.equal(isOverDangerContext(999999, 0), false)
    assert.equal(isOverDangerContext(999999, -5), false)
})

test("force threshold drops to the danger patience only when over danger", () => {
    assert.equal(autoForceThreshold(true, NORMAL_THRESHOLD), DANGER_FORCE_AFTER_REQUESTS)
    assert.equal(autoForceThreshold(false, NORMAL_THRESHOLD), NORMAL_THRESHOLD)
})

test("auto-force waits the danger patience, then fires", () => {
    assert.equal(
        shouldAutoForce(true, true, DANGER_FORCE_AFTER_REQUESTS - 1, NORMAL_THRESHOLD),
        false,
    )
    assert.equal(shouldAutoForce(true, true, DANGER_FORCE_AFTER_REQUESTS, NORMAL_THRESHOLD), true)
})

test("auto-force fires over the ceiling even when the configured max is higher", () => {
    // overMax=false but overDanger=true happens when maxContextLimit exceeds 90%.
    assert.equal(shouldAutoForce(false, true, DANGER_FORCE_AFTER_REQUESTS, NORMAL_THRESHOLD), true)
})

test("auto-force keeps the normal patience when only over max", () => {
    assert.equal(shouldAutoForce(true, false, NORMAL_THRESHOLD - 1, NORMAL_THRESHOLD), false)
    assert.equal(shouldAutoForce(true, false, NORMAL_THRESHOLD, NORMAL_THRESHOLD), true)
})

test("auto-force stays quiet when neither over max nor over danger", () => {
    assert.equal(shouldAutoForce(false, false, 1000, NORMAL_THRESHOLD), false)
})

test("auto-trigger escalation stays at the base prompt until the trigger is ignored enough", () => {
    const limit = 262144
    // Below the ignore gate: never escalate, even with no headroom left.
    for (let count = 0; count < AUTO_TRIGGER_ESCALATE_AFTER; count++) {
        assert.equal(autoTriggerLevel(limit, limit, count), 0)
    }
    // Without a resolvable limit there is no headroom to gauge.
    assert.equal(autoTriggerLevel(200000, undefined, 10), 0)
    assert.equal(autoTriggerLevel(200000, 0, 10), 0)
})

test("auto-trigger escalation forcefulness scales with the headroom left", () => {
    const limit = 262144
    const count = AUTO_TRIGGER_ESCALATE_AFTER
    // Healthy headroom (>15%): base prompt.
    assert.equal(autoTriggerLevel(Math.floor(limit * 0.8), limit, count), 0)
    // Moderate headroom (5-15%): firm prompt.
    assert.equal(autoTriggerLevel(Math.floor(limit * 0.9), limit, count), 1)
    // Critically low headroom (<5%): urgent prompt.
    assert.equal(autoTriggerLevel(Math.floor(limit * 0.97), limit, count), 2)
})

test("auto-trigger escalation boundary headrooms resolve deterministically", () => {
    // limit=100000 makes 0.15 and 0.05 headroom exact.
    const limit = 100_000
    const count = AUTO_TRIGGER_ESCALATE_AFTER
    // Exactly 0.15 headroom is not "< 0.15", so it stays at the base prompt.
    assert.equal(autoTriggerLevel(limit - 15_000, limit, count), 0)
    // One token below that boundary drops into the firm tier.
    assert.equal(autoTriggerLevel(limit - 14_999, limit, count), 1)
    // Exactly 0.05 headroom is not "< 0.05" but is "< 0.15", so firm.
    assert.equal(autoTriggerLevel(limit - 5_000, limit, count), 1)
    // One token below that boundary is the urgent tier.
    assert.equal(autoTriggerLevel(limit - 4_999, limit, count), 2)
})

test("auto-trigger transcript notices are capped per episode", () => {
    assert.equal(canPostAutoTrigger(0), true)
    assert.equal(canPostAutoTrigger(AUTO_TRIGGER_MAX_POSTS_PER_EPISODE - 1), true)
    assert.equal(canPostAutoTrigger(AUTO_TRIGGER_MAX_POSTS_PER_EPISODE), false)
    assert.equal(canPostAutoTrigger(AUTO_TRIGGER_MAX_POSTS_PER_EPISODE + 1), false)
})

test("stalled self-compress target guards state and uses effective max", () => {
    const base = {
        stalledNudges: true,
        skipForState: false,
        lastAssistantCompressed: false,
        incomingEstimate: 167_000,
        resolvedMax: 160_000,
        modelContextLimit: 200_000,
        summaryBufferTokens: 6000,
    }
    assert.equal(stalledSelfCompressTarget(base), 166_000)
    assert.equal(stalledSelfCompressTarget({ ...base, stalledNudges: false }), undefined)
    assert.equal(stalledSelfCompressTarget({ ...base, skipForState: true }), undefined)
    assert.equal(stalledSelfCompressTarget({ ...base, lastAssistantCompressed: true }), undefined)
    assert.equal(
        stalledSelfCompressTarget({ ...base, incomingEstimate: 166_000 }),
        undefined,
        "effective max includes summary buffer",
    )
    assert.equal(
        stalledSelfCompressTarget({
            ...base,
            summaryBufferTokens: 0,
            incomingEstimate: 160_000,
        }),
        undefined,
        "exact max is not over",
    )
    assert.equal(stalledSelfCompressTarget({ ...base, resolvedMax: undefined }), undefined)
})
