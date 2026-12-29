import assert from "node:assert/strict"
import test from "node:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdirSync } from "node:fs"
import { createCompressRangeTool } from "../lib/compress/range"
import { assertCompressionSavings, compressionSavingsRequirement } from "../lib/compress/savings"
import { countLiveMessageTokens } from "../lib/messages/prune"
import { createSessionState, type WithParts } from "../lib/state"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"
import { countAllMessageTokens } from "../lib/token-utils"

const testDataHome = join(tmpdir(), `opencode-dcp-savings-tests-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-savings-config-${process.pid}`)

process.env.XDG_DATA_HOME = testDataHome
process.env.XDG_CONFIG_HOME = testConfigHome

mkdirSync(testDataHome, { recursive: true })
mkdirSync(testConfigHome, { recursive: true })

function buildConfig(): PluginConfig {
    return {
        enabled: true,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: { enabled: true, protectedTools: [] },
        manualMode: { enabled: false, automaticStrategies: true },
        turnProtection: { enabled: false, turns: 4 },
        experimental: { allowSubAgents: true, customPrompts: false },
        protectedFilePatterns: [],
        compress: {
            mode: "range",
            permission: "allow",
            showCompression: false,
            maxContextLimit: 150000,
            minContextLimit: 50000,
            nudgeFrequency: 5,
            iterationNudgeThreshold: 15,
            nudgeForce: "soft",
            protectedTools: [],
            protectTags: false,
            protectUserMessages: false,
        },
        strategies: {
            deduplication: { enabled: true, protectedTools: [] },
            purgeErrors: { enabled: true, turns: 4, protectedTools: [] },
        },
    } as PluginConfig
}

function repeatedWord(word: string, count: number): string {
    return Array.from({ length: count }, () => word).join(" ")
}

function textPart(messageID: string, sessionID: string, id: string, text: string) {
    return { id, messageID, sessionID, type: "text" as const, text }
}

function buildMessages(sessionID: string, overLimit: boolean): WithParts[] {
    return [
        {
            info: {
                id: "msg-user-1",
                role: "user",
                sessionID,
                agent: "build",
                model: { providerID: "test", modelID: "model" },
                time: { created: 1 },
            } as WithParts["info"],
            parts: [textPart("msg-user-1", sessionID, "part-user-1", repeatedWord("context", 80))],
        },
        {
            info: {
                id: "msg-assistant-1",
                role: "assistant",
                sessionID,
                agent: "build",
                time: { created: 2 },
                tokens: overLimit
                    ? { input: 160000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }
                    : { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
            } as WithParts["info"],
            parts: [textPart("msg-assistant-1", sessionID, "part-assistant-1", "A short reply.")],
        },
    ]
}

test("compression savings requirement scales and includes overage", () => {
    const state = createSessionState("compact")
    state.modelContextLimit = 100_000
    const overLimitMessages = buildMessages("ses_savings_req", true)
    const requirement = compressionSavingsRequirement(state, buildConfig(), overLimitMessages)
    assert.equal(requirement.enforce, true)
    assert.equal(requirement.requiredSavings, 1000 + (160100 - 150000))

    const underLimitMessages = buildMessages("ses_savings_req_under", false)
    assert.equal(
        compressionSavingsRequirement(state, buildConfig(), underLimitMessages).enforce,
        false,
    )
})

test("compression savings requirement uses summaryBuffer and appended messages", () => {
    const state = createSessionState("compact")
    state.modelContextLimit = 100_000
    const config = buildConfig()
    config.compress.summaryBuffer = true
    state.prune.messages.blocksById.set(1, {
        blockId: 1,
        active: true,
        anchorMessageId: "anchor",
        summary: "Summary",
        summaryTokens: 5000,
    } as any)
    state.prune.messages.activeBlockIds.add(1)

    const messages = buildMessages("ses_savings_summary_buffer", true)
    const requirement = compressionSavingsRequirement(state, config, messages)
    assert.equal(requirement.enforce, true)
    // Effective max is 150000 + 5000 summary buffer.
    assert.equal(requirement.requiredSavings, 1000 + (160100 - 155000))

    const inline = buildMessages("ses_savings_appended", false)
    ;(inline[1]!.info as any).tokens = {
        input: 155_000,
        output: 100,
        reasoning: 0,
        cache: { read: 0, write: 0 },
    }
    inline.push({
        info: {
            id: "msg-user-appended",
            role: "user",
            sessionID: "ses_savings_appended",
            agent: "build",
            model: { providerID: "test", modelID: "model" },
            time: { created: 3 },
        } as WithParts["info"],
        parts: [
            textPart(
                "msg-user-appended",
                "ses_savings_appended",
                "part-user-appended",
                repeatedWord("appended", 2500),
            ),
        ],
    })
    assert.equal(
        compressionSavingsRequirement(state, config, inline).enforce,
        true,
        "messages appended after the last assistant count toward the live request",
    )
})

test("removed tokens use live pruned tool output sizes", () => {
    const state = createSessionState("compact")
    const message: WithParts = {
        info: {
            id: "msg-tool",
            role: "assistant",
            sessionID: "ses_live_tokens",
            agent: "build",
            time: { created: 1 },
        } as WithParts["info"],
        parts: [
            {
                id: "part-tool",
                messageID: "msg-tool",
                sessionID: "ses_live_tokens",
                type: "tool",
                tool: "bash",
                callID: "call-big",
                state: {
                    status: "completed",
                    input: { command: "cat big" },
                    output: repeatedWord("output", 1200),
                },
            },
        ] as WithParts["parts"],
    }
    const rawTokens = countAllMessageTokens(message)
    state.prune.tools.set("call-big", rawTokens)
    const liveTokens = countLiveMessageTokens(state, message)
    assert.ok(liveTokens < rawTokens / 2)
})

test("assertCompressionSavings rejects tiny savings near the limit and explains the fix", () => {
    const config = buildConfig()
    config.compress.protectUserMessages = true
    assert.throws(
        () => assertCompressionSavings({ enforce: true, requiredSavings: 2000 }, 1000, 800, config),
        /Compression rejected: net savings 200 tokens/,
    )
    assert.doesNotThrow(() =>
        assertCompressionSavings({ enforce: true, requiredSavings: 2000 }, 5000, 1000, config),
    )
    assert.doesNotThrow(() =>
        assertCompressionSavings({ enforce: false, requiredSavings: 2000 }, 0, 0, config),
    )
})

test("compress range tool rejects a tiny compression when over the context limit", async () => {
    const sessionID = `ses_range_low_savings_${Date.now()}`
    const rawMessages = buildMessages(sessionID, true)
    const state = createSessionState("compact")
    state.modelContextLimit = 100_000
    const tool = createCompressRangeTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: null } }),
            },
        },
        state,
        logger: new Logger(false),
        config: buildConfig(),
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressRange: "", compressMessage: "" }
            },
        },
    } as any)

    await assert.rejects(
        () =>
            tool.execute(
                {
                    topic: "Tiny cleanup",
                    content: [
                        {
                            startId: "@1@",
                            endId: "@2@",
                            summary: "Short summary.",
                        },
                    ],
                },
                {
                    ask: async () => {},
                    metadata: () => {},
                    sessionID,
                    messageID: "msg-compress-low-savings",
                },
            ),
        /Compression rejected/,
    )
    assert.equal(state.prune.messages.blocksById.size, 0)
})
