import assert from "node:assert/strict"
import test from "node:test"
import { createSessionState, type WithParts } from "../lib/state"
import { countAllMessageTokens } from "../lib/token-utils"
import {
    SELF_COMPRESS_DEFAULT_TAIL_TOKENS,
    SELF_COMPRESS_HEADROOM_TOKENS,
    buildSelfCompressPrompt,
    chunkOlderMessages,
    clampTailTokens,
    deriveChunkTopic,
    estimateIncomingContextTokens,
    findTailStartIndex,
    selfCompressChunkTokens,
    selfCompressOverLimit,
    selfCompressTailCandidates,
    selfCompressTriggerThreshold,
    serializeMessagesForSummary,
} from "../lib/compress/self"

const SESSION_ID = "ses_self_compress_test"

function textMessage(id: string, role: "user" | "assistant", text: string): WithParts {
    return {
        info: {
            id,
            role,
            sessionID: SESSION_ID,
            agent: "build",
            time: { created: 1 },
        } as WithParts["info"],
        parts: [
            {
                id: `${id}-part`,
                messageID: id,
                sessionID: SESSION_ID,
                type: "text",
                text,
            },
        ],
    } as WithParts
}

function repeatedWord(word: string, count: number): string {
    return Array.from({ length: count }, () => word).join(" ")
}

test("findTailStartIndex keeps the newest messages up to the tail budget", () => {
    const big = textMessage("msg-big", "assistant", repeatedWord("alpha", 400))
    const mid = textMessage("msg-mid", "user", repeatedWord("beta", 200))
    const small = textMessage("msg-small", "assistant", repeatedWord("gamma", 50))
    const messages = [big, mid, small]

    const bigTokens = countAllMessageTokens(big)
    const midTokens = countAllMessageTokens(mid)
    const smallTokens = countAllMessageTokens(small)

    // A tail that only fits the smallest message must start at the middle message.
    assert.equal(findTailStartIndex(messages, smallTokens + 1), 1)
    // A tail that fits the newest two messages must start at the big message.
    assert.equal(findTailStartIndex(messages, smallTokens + midTokens + 1), 0)
    // A tail larger than everything keeps no older context.
    assert.equal(findTailStartIndex(messages, bigTokens + midTokens + smallTokens + 1), 0)
})

test("findTailStartIndex is inert for a non-positive tail budget", () => {
    const messages = [
        textMessage("msg-a", "user", "hello"),
        textMessage("msg-b", "assistant", "world"),
    ]
    assert.equal(findTailStartIndex(messages, 0), messages.length)
    assert.equal(findTailStartIndex(messages, -5), messages.length)
    assert.equal(findTailStartIndex([], 100), 0)
})

test("chunkOlderMessages splits whole messages under the chunk budget", () => {
    const a = textMessage("msg-a", "user", repeatedWord("one", 300))
    const b = textMessage("msg-b", "assistant", repeatedWord("two", 300))
    const c = textMessage("msg-c", "user", repeatedWord("three", 300))
    const tail = textMessage("msg-tail", "assistant", repeatedWord("four", 100))
    const messages = [a, b, c, tail]

    const aTokens = countAllMessageTokens(a)
    const bTokens = countAllMessageTokens(b)
    const cTokens = countAllMessageTokens(c)

    // Budget that fits one message per chunk -> three chunks over indices 0..2.
    const chunks = chunkOlderMessages(messages, 3, aTokens + 1)
    assert.equal(chunks.length, 3)
    assert.deepEqual(
        chunks.map((chunk) => [chunk.startIndex, chunk.endIndex]),
        [
            [0, 0],
            [1, 1],
            [2, 2],
        ],
    )

    // Budget that fits everything -> one chunk.
    const single = chunkOlderMessages(messages, 3, aTokens + bTokens + cTokens + 1)
    assert.equal(single.length, 1)
    assert.deepEqual([single[0]!.startIndex, single[0]!.endIndex], [0, 2])
})

test("chunkOlderMessages never drops an oversized single message", () => {
    const huge = textMessage("msg-huge", "user", repeatedWord("x", 2000))
    const messages = [huge, textMessage("msg-tail", "assistant", "tail")]
    const chunks = chunkOlderMessages(messages, 1, 10)
    assert.equal(chunks.length, 1)
    assert.deepEqual([chunks[0]!.startIndex, chunks[0]!.endIndex], [0, 0])
})

test("selfCompressChunkTokens sizes against the model window and falls back safely", () => {
    assert.equal(selfCompressChunkTokens(undefined), 50_000)
    assert.equal(selfCompressChunkTokens(0), 50_000)
    assert.equal(selfCompressChunkTokens(262_144), 131_072)
    // Never below the minimum chunk size.
    assert.equal(selfCompressChunkTokens(10_000), 20_000)
})

test("clampTailTokens caps the tail on small windows and passes it through otherwise", () => {
    // Unknown limit: use the configured tail unchanged.
    assert.equal(clampTailTokens(50_000, undefined), 50_000)
    // Large window: the configured tail is below the cap, so it is kept.
    assert.equal(clampTailTokens(50_000, 262_144), 50_000)
    // Small window: the tail is capped to a fraction of the limit.
    assert.equal(clampTailTokens(50_000, 32_000), Math.floor(32_000 * 0.6))
})

test("selfCompressTriggerThreshold fires below the ceiling by the headroom reserve", () => {
    // Large window: fire 4096 tokens below the ceiling, before the request is
    // rejected by the output reserve.
    assert.equal(selfCompressTriggerThreshold(262_144), 262_144 - SELF_COMPRESS_HEADROOM_TOKENS)
    // Window too small to reserve from: fall back to the ceiling so self-compression
    // does not fire on every request.
    assert.equal(selfCompressTriggerThreshold(2_048), 2_048)
})

test("estimateIncomingContextTokens adds content appended after the last assistant message", () => {
    const state = createSessionState("compact")
    const assistant = textMessage("msg-assistant", "assistant", "assistant reply")
    ;(assistant.info as { tokens?: unknown }).tokens = {
        input: 1000,
        output: 200,
        reasoning: 0,
        cache: { read: 0, write: 0 },
    }
    const appended = textMessage("msg-user", "user", repeatedWord("new", 100))
    const estimate = estimateIncomingContextTokens(state, [assistant, appended])
    // Previous exchange (1000 + 200) plus the new user message.
    assert.equal(estimate, 1200 + countAllMessageTokens(appended))
})

test("serializeMessagesForSummary renders role-tagged text and skips ignored messages", () => {
    const messages = [
        textMessage("msg-user", "user", "keep this context"),
        textMessage("msg-assistant", "assistant", "and this reply"),
    ]
    const serialized = serializeMessagesForSummary(messages)
    assert.match(serialized, /\[user\] keep this context/)
    assert.match(serialized, /\[assistant\] and this reply/)
    assert.equal(serializeMessagesForSummary([]), "")
})

test("buildSelfCompressPrompt embeds the excerpt and asks for a replacement summary", () => {
    const prompt = buildSelfCompressPrompt("[user] some content")
    assert.match(prompt, /<conversation-excerpt>/)
    assert.match(prompt, /\[user\] some content/)
    assert.match(prompt, /replacement summary/i)
})

test("deriveChunkTopic uses the first user line and falls back cleanly", () => {
    const messages = [textMessage("msg-user", "user", "fix the login bug\nsecond line")]
    assert.equal(deriveChunkTopic(messages), "fix the login bug")

    const noUser = [textMessage("msg-a", "assistant", "only assistant text")]
    assert.equal(deriveChunkTopic(noUser), "over-limit compression")
})

test("selfCompressOverLimit compresses older messages and keeps the tail verbatim", async () => {
    const state = createSessionState("compact")
    const older = [
        textMessage("msg-old-1", "user", repeatedWord("old", 400)),
        textMessage("msg-old-2", "assistant", repeatedWord("old", 400)),
    ]
    const tail = textMessage("msg-tail", "user", repeatedWord("tail", 100))
    const messages = [...older, tail]

    // Budget fits the newest message only, so both older messages are compressed.
    const tailTokens = countAllMessageTokens(tail)

    const summaries: string[] = []
    const result = await selfCompressOverLimit({
        state,
        logger: { info: () => {}, warn: () => {}, debug: () => {} } as never,
        messages,
        tailTokens,
        mode: "range",
        generateText: async (prompt) => {
            summaries.push(prompt)
            return "A high-fidelity summary of the older context."
        },
    })

    assert.ok(result.blocksCreated >= 1)
    assert.ok(state.prune.messages.blocksById.size >= 1)
    assert.ok(state.prune.messages.activeByAnchorMessageId.size >= 1)

    // Older messages are covered by an active block; the tail is not.
    for (const old of older) {
        const entry = state.prune.messages.byMessageId.get(old.info.id)
        assert.ok(entry && entry.activeBlockIds.length > 0, `${old.info.id} should be covered`)
    }
    const tailEntry = state.prune.messages.byMessageId.get(tail.info.id)
    assert.ok(!tailEntry || tailEntry.activeBlockIds.length === 0, "tail must stay verbatim")

    // Each summarization call carried the older content, not the tail.
    assert.ok(summaries.length >= 1)
    assert.ok(summaries.every((prompt) => prompt.includes("<conversation-excerpt>")))
})

test("selfCompressOverLimit does nothing when there is no older context", async () => {
    const state = createSessionState("compact")
    const messages = [textMessage("msg-only", "user", repeatedWord("only", 100))]

    const result = await selfCompressOverLimit({
        state,
        logger: { info: () => {}, warn: () => {}, debug: () => {} } as never,
        messages,
        tailTokens: SELF_COMPRESS_DEFAULT_TAIL_TOKENS,
        mode: "range",
        generateText: async () => "unused",
    })

    assert.equal(result.blocksCreated, 0)
    assert.equal(state.prune.messages.blocksById.size, 0)
})

test("selfCompressOverLimit skips a chunk when summarization fails", async () => {
    const state = createSessionState("compact")
    const older = [textMessage("msg-old", "user", repeatedWord("old", 800))]
    const tail = textMessage("msg-tail", "user", repeatedWord("tail", 100))
    const messages = [...older, tail]
    let calls = 0

    const result = await selfCompressOverLimit({
        state,
        logger: { info: () => {}, warn: () => {}, debug: () => {} } as never,
        messages,
        tailTokens: countAllMessageTokens(tail),
        mode: "range",
        generateText: async () => {
            calls += 1
            throw new Error("provider down")
        },
    })

    assert.equal(calls, 1)
    assert.equal(result.blocksCreated, 0)
    assert.equal(state.prune.messages.blocksById.size, 0)
})

test("selfCompressOverLimit targetTokens continues shrinking tail until target is reached", async () => {
    const makeMessages = () => {
        const oldA = textMessage("msg-old-a", "user", repeatedWord("context", 2500))
        const recentOne = textMessage("msg-recent-1", "user", repeatedWord("alpha", 1200))
        const recentTwo = textMessage("msg-recent-2", "user", repeatedWord("beta", 1200))
        const recentThree = textMessage("msg-recent-3", "user", repeatedWord("gamma", 1200))
        const assistant = textMessage("msg-assistant", "assistant", "done")
        ;(assistant.info as { tokens?: unknown }).tokens = {
            input: 85_000,
            output: 100,
            reasoning: 0,
            cache: { read: 0, write: 0 },
        }
        const messages = [oldA, recentOne, recentTwo, recentThree, assistant]
        const tailTokens =
            countAllMessageTokens(recentTwo) +
            countAllMessageTokens(recentThree) +
            Math.floor(countAllMessageTokens(recentOne) / 2)
        return { messages, tailTokens }
    }

    const run = async (targetTokens?: number) => {
        const state = createSessionState("compact")
        state.modelContextLimit = 100_000
        const { messages, tailTokens } = makeMessages()
        let calls = 0
        const result = await selfCompressOverLimit({
            state,
            logger: { info: () => {}, warn: () => {}, debug: () => {} } as never,
            messages,
            tailTokens,
            ...(targetTokens !== undefined ? { targetTokens } : {}),
            mode: "range",
            generateText: async () => {
                calls += 1
                return "Short summary."
            },
        })
        return { result, calls }
    }

    const withoutTarget = await run()
    const withTarget = await run(80_000)
    assert.equal(withoutTarget.result.blocksCreated, 1)
    assert.equal(withoutTarget.calls, 1)
    assert.ok(withTarget.result.blocksCreated >= 2)
    assert.ok(withTarget.calls >= 2)
})

test("selfCompressOverLimit skips summaries that save too few tokens", async () => {
    const state = createSessionState("compact")
    state.modelContextLimit = 100_000
    const older = [textMessage("msg-old", "user", repeatedWord("context", 2000))]
    const tail = textMessage("msg-tail", "user", repeatedWord("tail", 200))
    const messages = [...older, tail]
    let calls = 0

    const result = await selfCompressOverLimit({
        state,
        logger: { info: () => {}, warn: () => {}, debug: () => {} } as never,
        messages,
        tailTokens: countAllMessageTokens(tail),
        mode: "range",
        generateText: async () => {
            calls += 1
            return repeatedWord("bloat", 1950)
        },
    })

    assert.equal(calls, 1, "low-savings summary must be generated and then rejected")
    assert.equal(result.blocksCreated, 0)
    assert.equal(state.prune.messages.blocksById.size, 0)
})

test("selfCompressOverLimit shrinks the tail when the configured tail saves too little", async () => {
    const state = createSessionState("compact")
    state.modelContextLimit = 100_000
    const oldTiny = textMessage("msg-old-tiny", "user", repeatedWord("tiny", 40))
    const oldBig = textMessage("msg-old-big", "user", repeatedWord("alpha", 1200))
    const tailOne = textMessage("msg-tail-one", "user", repeatedWord("beta", 1200))
    const tailTwo = textMessage("msg-tail-two", "user", repeatedWord("gamma", 1200))
    const messages = [oldTiny, oldBig, tailOne, tailTwo]

    const tailTokens =
        countAllMessageTokens(tailOne) +
        countAllMessageTokens(tailTwo) +
        Math.floor(countAllMessageTokens(oldBig) / 2)
    assert.ok(selfCompressTailCandidates(tailTokens, 100_000).length > 1)
    let calls = 0

    const result = await selfCompressOverLimit({
        state,
        logger: { info: () => {}, warn: () => {}, debug: () => {} } as never,
        messages,
        tailTokens,
        mode: "range",
        generateText: async () => {
            calls += 1
            return "Short summary of older work."
        },
    })

    assert.equal(calls, 1, "tiny older candidate must be skipped without summarizing")
    assert.ok(result.blocksCreated >= 1)
    const oldEntry = state.prune.messages.byMessageId.get(oldBig.info.id)
    assert.ok(oldEntry && oldEntry.activeBlockIds.length > 0)
    const recentEntry = state.prune.messages.byMessageId.get(tailTwo.info.id)
    assert.ok(!recentEntry || recentEntry.activeBlockIds.length === 0)
})
