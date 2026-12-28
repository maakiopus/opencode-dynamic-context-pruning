import assert from "node:assert/strict"
import test from "node:test"
import type { PluginConfig } from "../lib/config"
import { buildAutoTriggerPrompt } from "../lib/commands/manual"
import { createSessionState } from "../lib/state"

function config(mode: "range" | "message"): PluginConfig {
    return {
        compress: {
            permission: "allow",
            mode,
            minContextLimit: "50%",
            maxContextLimit: "60%",
            nudgeFrequency: 10,
            summaryBuffer: false,
        },
    } as PluginConfig
}

test("auto-trigger prompt carries the automatic marker and block guidance in range mode", () => {
    const state = createSessionState("compact")
    const prompt = buildAutoTriggerPrompt(state, config("range"))
    assert.match(prompt, /<compress triggered automatically>/)
    assert.match(prompt, /DCP auto-trigger/)
    assert.match(prompt, /Compressed block context:/)
})

test("auto-trigger prompt omits block guidance in message mode", () => {
    const state = createSessionState("compact")
    const prompt = buildAutoTriggerPrompt(state, config("message"))
    assert.match(prompt, /<compress triggered automatically>/)
    assert.doesNotMatch(prompt, /Compressed block context:/)
})

test("auto-trigger prompt reports an exceeded limit by default but a nearly-full context under max", () => {
    const state = createSessionState("compact")
    assert.match(buildAutoTriggerPrompt(state, config("range")), /limit has been exceeded/)
    const danger = buildAutoTriggerPrompt(state, config("range"), false)
    assert.match(danger, /nearly full/)
    assert.doesNotMatch(danger, /limit has been exceeded/)
})

test("auto-trigger prompt adds ignore-count framing at level 1 and rejection risk at level 2", () => {
    const state = createSessionState("compact")
    const base = buildAutoTriggerPrompt(state, config("range"), true, {
        level: 0,
        ignoredCount: 1,
    })
    assert.doesNotMatch(base, /trigger number/)
    assert.doesNotMatch(base, /may be rejected/)

    const firm = buildAutoTriggerPrompt(state, config("range"), true, {
        level: 1,
        ignoredCount: 3,
    })
    assert.match(firm, /trigger number 3/)
    assert.doesNotMatch(firm, /may be rejected/)

    const urgent = buildAutoTriggerPrompt(state, config("range"), true, {
        level: 2,
        ignoredCount: 4,
    })
    assert.match(urgent, /trigger number 4/)
    assert.match(urgent, /may be rejected/)
})
