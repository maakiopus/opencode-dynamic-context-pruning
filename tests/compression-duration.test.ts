import assert from "node:assert/strict"
import test from "node:test"
import { attachCompressionDuration } from "../lib/compress/state"
import { createSessionState } from "../lib/state"

test("attachCompressionDuration attaches only on matching message and call id", () => {
    const state = createSessionState()
    const block: any = {
        id: 1,
        compressMessageId: "msg-1",
        compressCallId: "call-1",
        durationMs: undefined,
    }
    state.prune.messages.blocksById.set(1, block)
    state.prune.messages.blocksById.set(2, {
        ...block,
        id: 2,
        compressCallId: "call-2",
    } as any)

    assert.equal(attachCompressionDuration(state.prune.messages, "msg-1", "call-1", 123), 1)
    assert.equal(block.durationMs, 123)
    assert.equal(state.prune.messages.blocksById.get(2)?.durationMs, undefined)

    assert.equal(attachCompressionDuration(state.prune.messages, "msg-1", "missing", 5), 0)
    assert.equal(attachCompressionDuration(state.prune.messages, "other", "call-2", 5), 0)
    assert.equal(attachCompressionDuration(state.prune.messages, "msg-1", "call-2", NaN), 0)
    assert.equal(block.durationMs, 123)
})
