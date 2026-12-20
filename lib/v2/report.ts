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

// Extension point for model-invisible V2 reports. Never use synthetic() here:
// its text would enter the model's context, unlike V1 ignored messages. V2
// clients receive these through the DCP RPC `notify` event instead.
export async function report(
    logger: Logger,
    text: string,
    sessionID?: string,
    options?: Pick<NotifyPayload, "title" | "variant" | "duration">,
    notify?: ((payload: NotifyPayload) => Promise<void>) | null,
) {
    logger.debug("V2 report", { sessionID, text })
    if (!notify) return
    const payload: NotifyPayload = { message: formatToastMessage(text) }
    if (sessionID !== undefined) payload.sessionID = sessionID
    if (options?.title !== undefined) payload.title = options.title
    if (options?.variant !== undefined) payload.variant = options.variant
    if (options?.duration !== undefined) payload.duration = options.duration
    await notify(payload)
}
