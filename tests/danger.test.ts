import assert from "node:assert/strict"
import test from "node:test"
import {
    DANGER_CONTEXT_PERCENT,
    DANGER_FORCE_AFTER_REQUESTS,
    autoForceThreshold,
    isOverDangerContext,
    shouldAutoForce,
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
