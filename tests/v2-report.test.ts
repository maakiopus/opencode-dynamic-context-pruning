import assert from "node:assert/strict"
import test from "node:test"
import { Logger } from "../lib/logger"
import {
    formatContextFooter,
    formatNoticeDescription,
    formatNudgeDescription,
    formatToastMessage,
    report,
} from "../lib/v2/report"

test("V2 report emits a notify payload with defined fields", async () => {
    const notifications: unknown[] = []
    await report(
        new Logger(false),
        "Compressed 2 messages",
        "ses_notify",
        { title: "DCP", variant: "info", duration: 5000 },
        async (payload) => {
            notifications.push(payload)
        },
    )

    assert.deepEqual(notifications, [
        {
            message: "Compressed 2 messages",
            description: "Compressed 2 messages",
            sessionID: "ses_notify",
            title: "DCP",
            variant: "info",
            duration: 5000,
        },
    ])
})

test("V2 report omits undefined notify fields", async () => {
    const notifications: unknown[] = []
    await report(new Logger(false), "Plain report", undefined, undefined, async (payload) => {
        notifications.push(payload)
    })

    assert.deepEqual(notifications, [{ message: "Plain report", description: "Plain report" }])
})

test("toast formatting unwraps box tables and keeps lines within toast width", () => {
    const raw = [
        "╭───────────────────────────────────────────────────────────╮",
        "│                    DCP Statistics                         │",
        "╰───────────────────────────────────────────────────────────╯",
        "",
        "Compression:",
        "─".repeat(60),
        "  Tokens in|out:    ~372K tokens | ~55.8K tokens",
        "",
        "│" + "█".repeat(50) + "│",
        "word ".repeat(20).trim(),
    ].join("\n")

    const formatted = formatToastMessage(raw)
    const lines = formatted.split("\n")

    assert.equal(lines[0], "DCP Statistics")
    assert.match(formatted, /-{30}/)
    assert.match(formatted, /^█{50}$/m)
    assert.doesNotMatch(formatted, /[╭╮╰╯│─]/)
    assert.ok(lines.every((line) => line.length <= 50))
})

test("notice description joins the first meaningful lines and skips bars", () => {
    const raw = [
        "▣ DCP Statistics",
        "",
        "│" + "█".repeat(20) + "⣿".repeat(10) + "░".repeat(20) + "│",
        "Tokens saved: 372K",
        "Third line",
    ].join("\n")

    assert.equal(formatNoticeDescription(raw), "DCP Statistics · Tokens saved: 372K")
})

test("compression notice description only keeps per-compression metrics", () => {
    const raw = [
        "░░░░░░░░░░░░░░████░░░░░░░█░░░░░░░██░░░░░░███░░████",
        "▣ Compression #19 -2.8K removed, +1K summary",
        "→ Topic: HF download started; Bel run docs",
        "→ Items: 2 messages and 3 tools compressed",
    ].join("\n")
    assert.equal(formatNoticeDescription(raw), "Compression #19 -2.8K removed, +1K summary")
})

test("notice description truncates long lines on a word boundary", () => {
    const description = formatNoticeDescription("word ".repeat(40).trim())

    assert.ok(description.length <= 110)
    assert.ok(description.endsWith("…"))
    assert.ok(!description.endsWith(" …"))
})

test("nudge descriptions name the reminder kind", () => {
    assert.equal(
        formatNudgeDescription(
            "<dcp-system-reminder>\nCRITICAL WARNING: MAX CONTEXT LIMIT REACHED\n</dcp-system-reminder>",
        ),
        "DCP: context limit reached — compress now",
    )
    assert.equal(
        formatNudgeDescription(
            "<dcp-system-reminder>\nEvaluate the conversation for compressible ranges.\n\nYou've been iterating for a while after the last user message.\n</dcp-system-reminder>",
        ),
        "DCP: compressible ranges available · long iteration — compress closed work",
    )
    assert.equal(
        formatNudgeDescription(
            "<dcp-system-reminder>\nEvaluate the conversation for compressible ranges.\n</dcp-system-reminder>",
        ),
        "DCP: compressible ranges available",
    )
    assert.equal(
        formatNudgeDescription(
            "<dcp-system-reminder>\nYou've been iterating for a while after the last user message.\n</dcp-system-reminder>",
        ),
        "DCP: long iteration — compress closed work",
    )
})

test("context footer formats a compact usage metric", () => {
    assert.equal(formatContextFooter(372000, 1000000), "37% 372K/1M")
    assert.equal(formatContextFooter(120000, 200000), "60% 120K/200K")
    assert.equal(formatContextFooter(500, 0), "500")
})
