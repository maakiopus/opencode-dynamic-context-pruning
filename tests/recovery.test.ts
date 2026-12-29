import assert from "node:assert/strict"
import test from "node:test"
import { createServer } from "node:http"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createSessionState, type WithParts } from "../lib/state"
import { countAllMessageTokens } from "../lib/token-utils"
import {
    canAutoRecover,
    isContextOverflowFailure,
    recoverContext,
    shouldStartOverflowRecovery,
} from "../lib/compress/recovery"
import { requestHostCompact } from "../lib/v2/host"

const SESSION_ID = "ses_recovery_test"
const logger = { info: () => {}, warn: () => {}, debug: () => {} } as never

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

test("context overflow failure detection matches provider errors only", () => {
    assert.equal(
        isContextOverflowFailure(
            400,
            "request (110857 tokens) exceeds the available context size (8192 tokens)",
        ),
        true,
    )
    assert.equal(isContextOverflowFailure(413, "prompt is too long"), true)
    assert.equal(
        isContextOverflowFailure(400, "input length and `max_tokens` exceed context limit: 120000"),
        true,
    )
    assert.equal(
        isContextOverflowFailure(
            400,
            "The input token count (1048580) exceeds the maximum number of tokens allowed (1048576).",
        ),
        true,
    )
    assert.equal(isContextOverflowFailure(400, "invalid_api_key"), false)
    assert.equal(isContextOverflowFailure(429, "context window exceeded"), false)
})

test("overflow recovery scheduling respects cooldown and auto policy", () => {
    assert.equal(
        shouldStartOverflowRecovery(400, "context limit exceeded", -10_000, 1000, 5000),
        true,
    )
    assert.equal(
        shouldStartOverflowRecovery(400, "context limit exceeded", 1000, 5999, 5000),
        false,
    )
    assert.equal(shouldStartOverflowRecovery(400, "invalid key", 0, 1000, 5000), false)
    assert.equal(canAutoRecover({ selfCompress: true, manualMode: false, blocked: false }), true)
    assert.equal(canAutoRecover({ selfCompress: false, manualMode: false, blocked: false }), false)
    assert.equal(canAutoRecover({ selfCompress: true, manualMode: true, blocked: false }), false)
    assert.equal(canAutoRecover({ selfCompress: true, manualMode: false, blocked: true }), false)
})

test("recoverContext self-compresses before invoking native compaction", async () => {
    const state = createSessionState("compact")
    state.modelContextLimit = 100_000
    const older = textMessage("msg-old", "user", repeatedWord("context", 2500))
    const tail = textMessage("msg-tail", "user", repeatedWord("tail", 100))
    const messages = [older, tail]
    let nativeCalls = 0

    const result = await recoverContext({
        state,
        logger,
        messages,
        tailTokens: countAllMessageTokens(tail),
        mode: "range",
        generateText: async () => "Short summary of the older context.",
        nativeCompact: async () => {
            nativeCalls += 1
            return true
        },
    })

    assert.ok(result.blocksCreated > 0)
    assert.ok(result.savedTokens > 0)
    assert.equal(result.usedNativeCompaction, false)
    assert.equal(nativeCalls, 0)
})

test("recoverContext falls back to native compaction when nothing can be self-compressed", async () => {
    const state = createSessionState("compact")
    const messages = [textMessage("msg-only", "user", "tiny")]
    let nativeCalls = 0

    const result = await recoverContext({
        state,
        logger,
        messages,
        tailTokens: 50_000,
        mode: "range",
        generateText: async () => "unused",
        nativeCompact: async () => {
            nativeCalls += 1
            return true
        },
    })

    assert.equal(result.blocksCreated, 0)
    assert.equal(result.usedNativeCompaction, true)
    assert.equal(nativeCalls, 1)
})

test("requestHostCompact posts to the host compact endpoint with service auth", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "dcp-host-compact-"))
    const seen: Array<{ method?: string; url?: string; auth?: string; body?: string }> = []
    const server = createServer((req, res) => {
        let body = ""
        req.on("data", (chunk) => (body += chunk))
        req.on("end", () => {
            seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body })
            const validBody = body === "{}"
            res.writeHead(req.url?.includes("ses_ok") && validBody ? 200 : 400, {
                "content-type": "application/json",
            })
            res.end("{}")
        })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    assert.ok(address && typeof address === "object")
    mkdirSync(join(stateRoot, "opencode"), { recursive: true })
    writeFileSync(
        join(stateRoot, "opencode", "service.json"),
        JSON.stringify({ url: `http://127.0.0.1:${address.port}`, password: "secret" }),
    )

    try {
        const ok = await requestHostCompact("ses_ok/slash", { stateHome: stateRoot, logger })
        assert.equal(ok, true)
        assert.equal(seen[0]?.method, "POST")
        assert.equal(seen[0]?.url, "/api/session/ses_ok%2Fslash/compact")
        assert.equal(seen[0]?.body, "{}")
        assert.equal(seen[0]?.auth, `Basic ${Buffer.from("opencode:secret").toString("base64")}`)
        assert.equal(await requestHostCompact("ses_fail", { stateHome: stateRoot, logger }), false)
        assert.equal(
            await requestHostCompact("ses_missing", {
                stateHome: join(stateRoot, "missing"),
                logger,
            }),
            false,
        )
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
        rmSync(stateRoot, { recursive: true, force: true })
    }
})
