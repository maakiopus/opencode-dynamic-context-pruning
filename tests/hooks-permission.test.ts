import assert from "node:assert/strict"
import test from "node:test"
import type { PluginConfig } from "../lib/config"
import { createCommandExecuteHandler, createSystemPromptHandler } from "../lib/hooks"
import { Logger } from "../lib/logger"
import {
    createSessionState,
    ensureSessionInitialized,
    refreshManualMode,
    saveManualModeSetting,
    saveSessionState,
    type WithParts,
} from "../lib/state"

function buildConfig(permission: "allow" | "ask" | "deny" = "allow"): PluginConfig {
    return {
        enabled: true,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: {
            enabled: true,
            protectedTools: [],
        },
        manualMode: {
            enabled: false,
            automaticStrategies: true,
        },
        turnProtection: {
            enabled: false,
            turns: 4,
        },
        experimental: {
            allowSubAgents: false,
            customPrompts: false,
        },
        protectedFilePatterns: [],
        compress: {
            mode: "message",
            permission,
            showCompression: false,
            maxContextLimit: 150000,
            minContextLimit: 50000,
            nudgeFrequency: 5,
            iterationNudgeThreshold: 15,
            nudgeForce: "soft",
            protectedTools: ["task"],
            protectTags: false,
            protectUserMessages: false,
        },
        strategies: {
            deduplication: {
                enabled: true,
                protectedTools: [],
            },
            purgeErrors: {
                enabled: true,
                turns: 4,
                protectedTools: [],
            },
        },
    }
}

function buildMessage(id: string, role: "user" | "assistant", text: string): WithParts {
    return {
        info: {
            id,
            role,
            sessionID: "session-1",
            agent: "assistant",
            time: { created: 1 },
        } as WithParts["info"],
        parts: [
            {
                id: `${id}-part`,
                messageID: id,
                sessionID: "session-1",
                type: "text",
                text,
            },
        ],
    }
}

test("system prompt handler caches full model context for percentage thresholds", async () => {
    const state = createSessionState()
    const handler = createSystemPromptHandler(state, new Logger(false), buildConfig("deny"), {
        reload() {},
        getRuntimePrompts() {
            return {} as any
        },
    } as any)

    await handler(
        {
            sessionID: "session-1",
            model: {
                limit: {
                    context: 200000,
                    output: 131072,
                },
            },
        } as any,
        { system: ["base system"] },
    )

    assert.equal(state.modelContextLimit, 200000)
})

function buildPromptStore() {
    return {
        reload() {},
        getRuntimePrompts() {
            return {
                system: "DCP-RUNTIME-PROMPT",
                manualExtension: "",
                subagentExtension: "",
            }
        },
    } as any
}

test("system prompt handler injects nudges for main session with bundled internal prompts", async () => {
    const state = createSessionState()
    const handler = createSystemPromptHandler(
        state,
        new Logger(false),
        buildConfig("allow"),
        buildPromptStore(),
    )
    const output = {
        system: [
            "You are the primary coding assistant for this repository.",
            "You are a title generator for short session names.",
        ],
    }

    await handler(
        {
            sessionID: "session-1",
            model: { limit: { context: 200000 } },
        } as any,
        output,
    )

    assert.match(output.system[output.system.length - 1], /DCP-RUNTIME-PROMPT/)
})

test("system prompt handler appends pending nudge to the system prompt", async () => {
    const state = createSessionState()
    state.systemPromptNudge = {
        sessionId: "session-1",
        text: "<dcp-system-reminder>Pending nudge</dcp-system-reminder>",
        kinds: [],
    }
    const handler = createSystemPromptHandler(
        state,
        new Logger(false),
        buildConfig("allow"),
        buildPromptStore(),
    )
    const output = { system: ["Base system prompt"] }

    await handler(
        {
            sessionID: "session-1",
            model: { limit: { context: 200000 } },
        } as any,
        output,
    )

    assert.match(output.system[output.system.length - 1], /DCP-RUNTIME-PROMPT/)
    assert.match(output.system[output.system.length - 1], /Pending nudge/)
})

test("system prompt handler confirms only the matching nudge was injected", async () => {
    const state = createSessionState()
    state.systemPromptNudge = {
        sessionId: "session-1",
        text: "<dcp-system-reminder>Context limit</dcp-system-reminder>",
        kinds: [],
    }
    const injected: Array<{ sessionID: string; text: string }> = []
    const handler = createSystemPromptHandler(
        state,
        new Logger(false),
        buildConfig("allow"),
        buildPromptStore(),
        (nudge) => injected.push(nudge),
    )
    await handler({ sessionID: "session-other", model: { limit: { context: 200000 } } } as any, {
        system: ["Base system prompt"],
    })
    assert.deepEqual(injected, [])

    state.systemPromptNudge = {
        sessionId: "session-1",
        text: "<dcp-system-reminder>Context limit</dcp-system-reminder>",
        kinds: [],
    }
    await handler({ sessionID: "session-1", model: { limit: { context: 200000 } } } as any, {
        system: ["Base system prompt"],
    })
    assert.deepEqual(injected, [
        {
            sessionID: "session-1",
            text: "<dcp-system-reminder>Context limit</dcp-system-reminder>",
        },
    ])
})

test("system prompt handler preserves a pending nudge through compaction", async () => {
    const state = createSessionState()
    const nudge = {
        sessionId: "session-1",
        text: "<dcp-system-reminder>Context limit</dcp-system-reminder>",
    }
    state.systemPromptNudge = nudge
    const injected: Array<{ sessionID: string; text: string }> = []
    const handler = createSystemPromptHandler(
        state,
        new Logger(false),
        buildConfig("allow"),
        buildPromptStore(),
        (value) => injected.push(value),
        false,
    )

    await handler({ sessionID: "session-1", model: { limit: { context: 200000 } } } as any, {
        system: ["Compaction prompt"],
    })

    assert.deepEqual(state.systemPromptNudge, nudge)
    assert.deepEqual(injected, [])
})

test("system prompt handler only appends a nudge matching the request session", async () => {
    const state = createSessionState()
    state.systemPromptNudge = {
        sessionId: "session-2",
        text: "<dcp-system-reminder>Other session nudge</dcp-system-reminder>",
        kinds: [],
    }
    const handler = createSystemPromptHandler(
        state,
        new Logger(false),
        buildConfig("allow"),
        buildPromptStore(),
    )
    const output = { system: ["Base system prompt"] }

    await handler(
        {
            sessionID: "session-1",
            model: { limit: { context: 200000 } },
        } as any,
        output,
    )

    assert.doesNotMatch(output.system.join("\n"), /Other session nudge/)
    assert.equal(state.systemPromptNudge, null)
})

test("system prompt handler consumes pending nudge after appending", async () => {
    const state = createSessionState()
    state.systemPromptNudge = {
        sessionId: "session-1",
        text: "<dcp-system-reminder>Pending nudge</dcp-system-reminder>",
        kinds: [],
    }
    const handler = createSystemPromptHandler(
        state,
        new Logger(false),
        buildConfig("allow"),
        buildPromptStore(),
    )
    const output = { system: ["Base system prompt"] }

    await handler(
        {
            sessionID: "session-1",
            model: { limit: { context: 200000 } },
        } as any,
        output,
    )

    assert.match(output.system[output.system.length - 1], /Pending nudge/)
    assert.equal(state.systemPromptNudge, null)
})

test("system prompt handler drops pending nudge when compression is denied", async () => {
    const state = createSessionState()
    state.systemPromptNudge = {
        sessionId: "session-1",
        text: "<dcp-system-reminder>Pending nudge</dcp-system-reminder>",
        kinds: [],
    }
    const handler = createSystemPromptHandler(
        state,
        new Logger(false),
        buildConfig("deny"),
        buildPromptStore(),
    )
    const output = { system: ["Base system prompt"] }

    await handler(
        {
            sessionID: "session-1",
            model: { limit: { context: 200000 } },
        } as any,
        output,
    )

    assert.equal(state.systemPromptNudge, null)
    assert.doesNotMatch(output.system.join("\n"), /Pending nudge/)
})

test("system prompt handler skips injection for internal agent calls", async () => {
    const state = createSessionState()
    const handler = createSystemPromptHandler(
        state,
        new Logger(false),
        buildConfig("allow"),
        buildPromptStore(),
    )
    const output = {
        system: ["You are a title generator. Return only a short title."],
    }

    await handler(
        {
            sessionID: "session-1",
            model: { limit: { context: 200000 } },
        } as any,
        output,
    )

    assert.equal(output.system.length, 1)
    assert.doesNotMatch(output.system[0], /DCP-RUNTIME-PROMPT/)
})

test("command execute exits after effective permission resolves to deny", async () => {
    let sessionMessagesCalls = 0
    const output = { parts: [] as any[] }
    const handler = createCommandExecuteHandler(
        {
            session: {
                messages: async () => {
                    sessionMessagesCalls += 1
                    return { data: [] }
                },
            },
        } as any,
        createSessionState(),
        new Logger(false),
        buildConfig("deny"),
        "/tmp",
        { global: undefined, agents: {} },
    )

    await handler({ command: "dcp", sessionID: "session-1", arguments: "context" }, output)

    assert.equal(sessionMessagesCalls, 1)
    assert.deepEqual(output.parts, [])
})

test("manual mode persisted setting refreshes server session state", async () => {
    const logger = new Logger(false)
    const sessionId = `manual-mode-${Date.now()}-${Math.random().toString(16).slice(2)}`

    await saveManualModeSetting(sessionId, true, logger)

    const state = createSessionState()
    state.sessionId = sessionId
    state.manualMode = false

    await refreshManualMode(state, sessionId, logger, false)
    assert.equal(state.manualMode, "active")

    await saveManualModeSetting(sessionId, false, logger)
    await refreshManualMode(state, sessionId, logger, true)
    assert.equal(state.manualMode, false)
})
