import type { Logger } from "../logger"
import type { NotifyPayload } from "./rpc"

const TOAST_LINE_WIDTH = 50
const BOX_BORDER_ONLY = /^[\s─━═╭╮╰╯┌┐└┘├┤┬┴┼]+$/
const BOX_SEPARATOR_ONLY = /^[\s─━═-]+$/

function wrapToastLine(line: string, width: number): string[] {
    if (line.length <= width) return [line]
    const lines: string[] = []
    let rest = line
    while (rest.length > width) {
        let cut = rest.lastIndexOf(" ", width)
        if (cut <= 0) cut = width
        lines.push(rest.slice(0, cut).trimEnd())
        rest = rest.slice(cut).trimStart()
    }
    if (rest.length > 0) lines.push(rest)
    return lines
}

// Toasts are at most 60 columns wide including borders/padding, so box-drawn
// command output wraps into broken tables. Convert it to plain short lines.
export function formatToastMessage(text: string, width = TOAST_LINE_WIDTH): string {
    const lines: string[] = []
    for (const raw of text.split("\n")) {
        if (!raw.trim()) {
            if (lines.length > 0 && lines.at(-1) !== "") lines.push("")
            continue
        }
        if (BOX_BORDER_ONLY.test(raw)) {
            if (BOX_SEPARATOR_ONLY.test(raw)) lines.push("-".repeat(Math.min(30, width)))
            continue
        }
        let line = raw
        if (line.startsWith("│") && line.endsWith("│")) {
            line = line.slice(1, -1).trim()
        }
        if (!line) continue
        for (const wrapped of wrapToastLine(line, width)) lines.push(wrapped)
    }
    while (lines.length > 0 && lines.at(-1) === "") lines.pop()
    return lines.join("\n")
}

const NOTICE_DESCRIPTION_MAX_LENGTH = 110
const BAR_ONLY = /^[█░▓▒▄▀⣿ ]+$/

function cleanNoticeLine(raw: string): string {
    let line = raw.trim()
    if (line.startsWith("│") && line.endsWith("│")) line = line.slice(1, -1).trim()
    return line.replace(/^▣\s*/, "").trim()
}

function truncateNotice(text: string, maxLength: number): string {
    if (text.length <= maxLength) return text
    const cut = text.lastIndexOf(" ", maxLength - 1)
    return `${text.slice(0, cut > 0 ? cut : maxLength - 1).trimEnd()}…`
}

// One-line transcript summary for a multi-line notification: the first two
// meaningful lines joined with " · ", skipping borders, separators and bars.
// Compression notices are reduced to the per-compression metrics line only.
export function formatNoticeDescription(
    text: string,
    maxLength = NOTICE_DESCRIPTION_MAX_LENGTH,
): string {
    const lines: string[] = []
    for (const raw of text.split("\n")) {
        if (lines.length >= 2) break
        const line = cleanNoticeLine(raw)
        if (!line) continue
        if (BOX_BORDER_ONLY.test(line) || BOX_SEPARATOR_ONLY.test(line) || BAR_ONLY.test(line))
            continue
        const compact = line.replace(/\s+/g, " ")
        if (/^Compression #\d+/.test(compact)) return truncateNotice(compact, maxLength)
        lines.push(compact)
    }
    const joined = lines.join(" · ") || "DCP update"
    return truncateNotice(joined, maxLength)
}

// Short footer label for the active system-prompt nudge. The full reminder
// text stays model-facing in the system prompt; humans only need the kind.
export function formatNudgeDescription(text: string): string {
    const parts: string[] = []
    if (text.includes("MAX CONTEXT LIMIT REACHED"))
        parts.push("context limit reached — compress now")
    if (text.includes("Evaluate the conversation for compressible ranges"))
        parts.push("compressible ranges available")
    if (text.includes("iterating for a while")) parts.push("long iteration — compress closed work")
    if (parts.length > 0) return `DCP: ${parts.join(" · ")}`
    const firstLine = text
        .replace(/<\/?dcp-system-reminder>/g, "")
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0)
    return `DCP: ${firstLine ?? "compress recommended"}`
}

function compactTokens(tokens: number): string {
    if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`
    if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, "")}K`
    return String(Math.round(tokens))
}

// Compact context usage metric for the prompt footer: "37% 372K/1M".
export function formatContextFooter(used: number, limit: number): string {
    const usedStr = compactTokens(used)
    if (!limit || limit <= 0) return usedStr
    return `${Math.round((used / limit) * 100)}% ${usedStr}/${compactTokens(limit)}`
}

// Extension point for V2 reports. The TUI client turns these into synthetic
// transcript notices (description shown as one line), so keep the payload's
// description short: synthetic text is also delivered to the model.
export async function report(
    logger: Logger,
    text: string,
    sessionID?: string,
    options?: Pick<NotifyPayload, "title" | "variant" | "duration">,
    notify?: ((payload: NotifyPayload) => Promise<void>) | null,
) {
    logger.debug("V2 report", { sessionID, text })
    if (!notify) return
    const payload: NotifyPayload = {
        message: formatToastMessage(text),
        description: formatNoticeDescription(text),
    }
    if (sessionID !== undefined) payload.sessionID = sessionID
    if (options?.title !== undefined) payload.title = options.title
    if (options?.variant !== undefined) payload.variant = options.variant
    if (options?.duration !== undefined) payload.duration = options.duration
    await notify(payload)
}
