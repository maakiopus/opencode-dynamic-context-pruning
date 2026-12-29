import assert from "node:assert/strict"
import test from "node:test"
import type { Message } from "@opencode/ai/schema/messages"
import { history, project } from "../lib/v2/messages"
import { findLastCompactionTimestamp } from "../lib/state/utils"
import { createSessionState, type CompressionBlock } from "../lib/state"
import { assignMessageRefs } from "../lib/message-ids"
import { injectMessageIds, prune } from "../lib/messages"
import { isIgnoredUserMessage } from "../lib/messages/query"
import { buildSearchContext, resolveBoundaryIds } from "../lib/compress/search"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"

const session = {
    id: "ses_test",
    agent: "build",
    model: { id: "test", providerID: "test" },
} as Parameters<typeof project>[2]
const config = {
    compress: { mode: "range", permission: "allow", protectUserMessages: false },
} as PluginConfig
const logger = new Logger(false)
function transcript(): Message[] {
    return [
        {
            role: "system",
            content: [{ type: "compaction", provider: "test", encrypted: "opaque-checkpoint" }],
        },
        {
            id: "msg_user",
            role: "user",
            content: [
                { type: "media", mediaType: "image/png", data: new Uint8Array([0, 255]) },
                { type: "text", text: "Inspect this", cache: { type: "ephemeral" } },
            ],
        },
        {
            id: "msg_assistant",
            role: "assistant",
            metadata: { host: true },
            content: [
                {
                    type: "reasoning",
                    text: "Reasoning",
                    encrypted: "signed-reasoning",
                    providerMetadata: { test: { signature: "original" } },
                },
                {
                    type: "tool-call",
                    id: "call_one",
                    name: "read",
                    input: { path: "one" },
                    providerMetadata: { test: { itemId: "fc_original" } },
                },
                { type: "tool-call", id: "call_two", name: "read", input: { path: "two" } },
            ],
        },
        {
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    id: "call_one",
                    name: "read",
                    result: { type: "text", value: "Original output" },
                    providerMetadata: { test: { replay: true } },
                },
                {
                    type: "tool-result",
                    id: "call_two",
                    name: "read",
                    result: {
                        type: "content",
                        value: [
                            { type: "file", uri: "data:image/png;base64,AA==", mime: "image/png" },
                        ],
                    },
                },
            ],
        },
        { id: "msg_latest", role: "user", content: [{ type: "text", text: "Continue" }] },
    ] as Message[]
}

function entries(messages: Message[]) {
    return messages
        .filter((message) => message.id)
        .map((message) => ({
            id: message.id,
            type: message.role,
            time: { created: 1 },
            agent: "build",
            model: session.model,
            content: [],
            text: "",
        })) as Parameters<typeof project>[1]
}

test("V2 projection preserves all native content without edits", () => {
    const messages = transcript()
    assert.deepEqual(project(messages, entries(messages), session).restore(), messages)
})

test("V2 ID injection preserves signatures, media and tool pairing", () => {
    const native = transcript()
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    assignMessageRefs(state, view.messages)
    injectMessageIds(state, config, view.messages, new Map())
    const restored = view.restore()
    assert.deepEqual(restored[0], native[0])
    assert.equal(restored[1]!.content[0], native[1]!.content[0])
    assert.equal(restored[2]!.content[0], native[2]!.content[0])
    assert.equal(restored[3]!.content[1], native[3]!.content[1])
    assert.match(JSON.stringify(restored[3]!.content[0]), /@2@/)
    assert.doesNotMatch(JSON.stringify(restored), /dcp-message-id|m0002/)
    assert.ok(!JSON.stringify(native).includes("@2@"), "native input must not be mutated")
})

test("V2 tool pruning replaces only marked results", () => {
    const native = transcript()
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    state.prune.tools.set("call_one", 100)
    prune(state, logger, config, view.messages)
    const restored = view.restore()
    assert.match(JSON.stringify(restored[3]!.content[0]), /Output removed/)
    assert.equal(restored[3]!.content[1], native[3]!.content[1])
    assert.deepEqual(restored[2], native[2])
})

test("V2 compression removes the assistant and its ID-less results together", () => {
    const native = transcript()
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    state.prune.messages.byMessageId.set("msg_assistant", {
        tokenCount: 100,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    prune(state, logger, config, view.messages)
    const restored = view.restore()
    assert.deepEqual(restored, [native[0], native[1], native[4]])
})

test("V2 leaves non-durable plugin messages and checkpoint tool results intact", () => {
    const native = transcript()
    const view = project(native, [], session)
    assert.equal(view.messages.length, 0, "unselectable messages must not receive DCP IDs")
    assert.deepEqual(view.restore(), native)
})

test("V2 inserts summaries after native checkpoints without an ordinary user message", () => {
    const native = transcript().filter((message) => message.role !== "user")
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    state.prune.messages.byMessageId.set("msg_assistant", {
        tokenCount: 100,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.prune.messages.activeByAnchorMessageId.set("msg_assistant", 1)
    state.prune.messages.blocksById.set(1, {
        blockId: 1,
        active: true,
        anchorMessageId: "msg_assistant",
        summary: "CHECKPOINT_SUMMARY",
    } as CompressionBlock)
    prune(state, logger, config, view.messages, view.summaryBase)
    const restored = view.restore()
    assert.equal(restored.length, 2)
    assert.deepEqual(restored[0], native[0])
    assert.deepEqual(restored[1]?.content, [{ type: "text", text: "CHECKPOINT_SUMMARY" }])
})

test("V2 compression keeps results paired when tool call IDs are reused", () => {
    const call = (input: string) => ({
        type: "tool-call",
        id: "bash:0",
        name: "bash",
        input: { command: input },
    })
    const result = (value: string) => ({
        role: "tool",
        content: [
            { type: "tool-result", id: "bash:0", name: "bash", result: { type: "text", value } },
        ],
    })
    const native = [
        { id: "msg_user", role: "user", content: [{ type: "text", text: "Run both" }] },
        { id: "msg_first", role: "assistant", content: [call("echo one")] },
        result("one"),
        { id: "msg_second", role: "assistant", content: [call("echo two")] },
        result("two"),
        { id: "msg_latest", role: "user", content: [{ type: "text", text: "Continue" }] },
    ] as Message[]
    const view = project(native, entries(native), session)
    const outputs = view.messages.flatMap((message) =>
        message.parts.flatMap((part) => (part.type === "tool" ? [part.state.output] : [])),
    )
    assert.deepEqual(outputs, ["one", "two"])

    const state = createSessionState("compact")
    state.prune.messages.byMessageId.set("msg_first", {
        tokenCount: 100,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    prune(state, logger, config, view.messages)
    assert.deepEqual(view.restore(), [native[0], native[3], native[4], native[5]])
})

test("DCP synthetic nudges and notices are ignored user messages", () => {
    const native = [
        { id: "msg_user", role: "user", content: [{ type: "text", text: "Real task" }] },
        {
            id: "msg_dcp",
            role: "user",
            content: [{ type: "text", text: "<dcp-system-reminder>Nudge</dcp-system-reminder>" }],
        },
        {
            id: "msg_system",
            role: "user",
            content: [{ type: "text", text: "<background-result>Done</background-result>" }],
        },
    ] as Message[]
    const contextEntries = [
        { id: "msg_user", type: "user", text: "Real task", time: { created: 1 } },
        {
            id: "msg_dcp",
            type: "synthetic",
            text: "<dcp-system-reminder>Nudge</dcp-system-reminder>",
            metadata: { source: "dcp", kind: "reminder" },
            time: { created: 2 },
        },
        {
            id: "msg_system",
            type: "synthetic",
            text: "<background-result>Done</background-result>",
            metadata: { source: "subagent" },
            time: { created: 3 },
        },
    ] as unknown as Parameters<typeof history>[0]
    const historyMessages = history(contextEntries, session)
    assert.equal(isIgnoredUserMessage(historyMessages[0]!), false)
    assert.equal(isIgnoredUserMessage(historyMessages[1]!), true)
    assert.equal(isIgnoredUserMessage(historyMessages[2]!), false)

    const view = project(native, contextEntries, session)
    assert.equal(isIgnoredUserMessage(view.messages[0]!), false)
    assert.equal(isIgnoredUserMessage(view.messages[1]!), true)
    assert.equal((view.messages[1]!.parts[0] as any).dcpSynthetic, true)
    assert.equal(isIgnoredUserMessage(view.messages[2]!), false)
    assert.deepEqual(view.restore(), native)
})

test("compression blocks anchored on DCP synthetic messages remain referenceable", () => {
    const native = [
        {
            id: "msg_dcp",
            role: "user",
            content: [{ type: "text", text: "<dcp-system-reminder>Nudge</dcp-system-reminder>" }],
        },
        { id: "msg_assistant", role: "assistant", content: [{ type: "text", text: "Done" }] },
    ] as Message[]
    const contextEntries = [
        {
            id: "msg_dcp",
            type: "synthetic",
            text: "<dcp-system-reminder>Nudge</dcp-system-reminder>",
            metadata: { source: "dcp", kind: "reminder" },
            time: { created: 1 },
        },
        {
            id: "msg_assistant",
            type: "assistant",
            time: { created: 2 },
            agent: "build",
            model: session.model,
            content: [],
        },
    ] as unknown as Parameters<typeof history>[0]
    const view = project(native, contextEntries, session)
    const state = createSessionState("compact")
    assignMessageRefs(state, view.messages)
    state.prune.messages.blocksById.set(1, {
        blockId: 1,
        active: true,
        anchorMessageId: "msg_dcp",
        summary: "Earlier work summary",
    } as CompressionBlock)
    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.activeByAnchorMessageId.set("msg_dcp", 1)

    const context = buildSearchContext(state, view.messages)
    const { startReference } = resolveBoundaryIds(context, state, "@b1@", "@b1@")
    assert.equal(startReference.kind, "compressed-block")
    assert.equal(startReference.blockId, 1)
})

test("completed V2 compaction entries count as native compaction", () => {
    const entries = [
        { id: "cmp_one", type: "compaction", status: "completed", time: { created: 5 } },
        { id: "msg_user", type: "user", text: "Continue", time: { created: 6 } },
    ] as unknown as Parameters<typeof history>[0]
    assert.equal(findLastCompactionTimestamp(history(entries, session)), 5)
})
