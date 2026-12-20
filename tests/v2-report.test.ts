import assert from "node:assert/strict"
import test from "node:test"
import { Logger } from "../lib/logger"
import { formatToastMessage, report } from "../lib/v2/report"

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

    assert.deepEqual(notifications, [{ message: "Plain report" }])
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
