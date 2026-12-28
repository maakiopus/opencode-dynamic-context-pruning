import { createHash } from "node:crypto"
import type { SessionState, WithParts } from "../state"
import { isMessageCompacted } from "../state/utils"
import type { UserMessage } from "@opencode-ai/sdk/v2"
import type { IdFormat } from "../message-ids"

const SUMMARY_ID_HASH_LENGTH = 16
const DCP_BLOCK_ID_TAG_REGEX = /(<dcp-message-id(?=[\s>])[^>]*>)b\d+(<\/dcp-message-id>)/g
const DCP_PAIRED_TAG_REGEX = /<dcp[^>]*>[\s\S]*?<\/dcp[^>]*>/gi
const DCP_UNPAIRED_TAG_REGEX = /<\/?dcp[^>]*>/gi
const INJECTED_MESSAGE_ID_SUFFIX_REGEX = /(?<=\n)<dcp-message-id[^>]*>m\d+<\/dcp-message-id>\s*$/
const HALLUCINATED_PARAMETER_SUFFIX_REGEX = /(?<=\n)m\d+<\/parameter>\s*$/
const COMPACT_TAG_REGEX = /@(?:[1-9]\d*|b[1-9]\d*|blocked)@(?:[ \t]+\[(?:low|medium|high)\])?/gi

const generateStableId = (prefix: string, seed: string): string => {
    const hash = createHash("sha256").update(seed).digest("hex").slice(0, SUMMARY_ID_HASH_LENGTH)
    return `${prefix}_${hash}`
}

export const createSyntheticUserMessage = (
    baseMessage: WithParts,
    content: string,
    stableSeed?: string,
): WithParts => {
    const userInfo = baseMessage.info as UserMessage
    const now = Date.now()
    const deterministicSeed = stableSeed?.trim() || userInfo.id
    const messageId = generateStableId("msg_dcp_summary", deterministicSeed)
    const partId = generateStableId("prt_dcp_summary", deterministicSeed)

    return {
        info: {
            id: messageId,
            sessionID: userInfo.sessionID,
            role: "user" as const,
            agent: userInfo.agent,
            model: userInfo.model,
            time: { created: now },
        },
        parts: [
            {
                id: partId,
                sessionID: userInfo.sessionID,
                messageID: messageId,
                type: "text" as const,
                text: content,
            },
        ],
    }
}

export const createSyntheticTextPart = (
    baseMessage: WithParts,
    content: string,
    stableSeed?: string,
) => {
    const userInfo = baseMessage.info as UserMessage
    const deterministicSeed = stableSeed?.trim() || userInfo.id
    const partId = generateStableId("prt_dcp_text", deterministicSeed)

    return {
        id: partId,
        sessionID: userInfo.sessionID,
        messageID: userInfo.id,
        type: "text" as const,
        text: content,
    }
}

type MessagePart = WithParts["parts"][number]
type ToolPart = Extract<MessagePart, { type: "tool" }>
type TextPart = Extract<MessagePart, { type: "text" }>

export const appendToLastTextPart = (message: WithParts, injection: string): boolean => {
    const textPart = findLastTextPart(message)
    if (!textPart) {
        return false
    }

    return appendToTextPart(textPart, injection)
}

const findLastTextPart = (message: WithParts): TextPart | null => {
    for (let i = message.parts.length - 1; i >= 0; i--) {
        const part = message.parts[i]
        if (part.type === "text") {
            return part
        }
    }

    return null
}

export const appendToTextPart = (part: TextPart, injection: string): boolean => {
    if (typeof part.text !== "string") {
        return false
    }

    const normalizedInjection = injection.replace(/^\n+/, "")
    if (!normalizedInjection.trim()) {
        return false
    }
    if (part.text.trimEnd().endsWith(normalizedInjection)) {
        return true
    }

    const baseText = part.text.replace(/\n*$/, "")
    part.text = baseText.length > 0 ? `${baseText}\n\n${normalizedInjection}` : normalizedInjection
    return true
}

export const appendToAllToolParts = (message: WithParts, tag: string): boolean => {
    let injected = false
    for (const part of message.parts) {
        if (part.type === "tool") {
            injected = appendToToolPart(part, tag) || injected
        }
    }
    return injected
}

export const appendToToolPart = (part: ToolPart, tag: string): boolean => {
    if (part.state?.status !== "completed" || typeof part.state.output !== "string") {
        return false
    }
    if (part.state.output.endsWith(tag)) {
        return true
    }

    part.state.output = `${part.state.output}${tag}`
    return true
}

export const hasContent = (message: WithParts): boolean => {
    return message.parts.some(
        (part) =>
            (part.type === "text" &&
                typeof part.text === "string" &&
                part.text.trim().length > 0) ||
            (part.type === "tool" &&
                part.state?.status === "completed" &&
                typeof part.state.output === "string"),
    )
}

export function buildToolIdList(state: SessionState, messages: WithParts[]): string[] {
    const toolIds: string[] = []
    for (const msg of messages) {
        if (isMessageCompacted(state, msg)) {
            continue
        }
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        if (parts.length > 0) {
            for (const part of parts) {
                if (part.type === "tool" && part.callID && part.tool) {
                    toolIds.push(part.callID)
                }
            }
        }
    }
    state.toolIdList = toolIds
    return toolIds
}

export const replaceBlockIdsWithBlocked = (text: string, format: IdFormat = "xml"): string => {
    if (format === "compact") return text.replace(/@b[1-9]\d*@/gi, "@blocked@")
    return text.replace(DCP_BLOCK_ID_TAG_REGEX, "$1BLOCKED$2")
}

export const stripHallucinationsFromString = (text: string, format: IdFormat = "xml"): string => {
    if (format === "compact") text = text.replace(COMPACT_TAG_REGEX, "")
    const withoutKnownSuffixes = text
        .replace(INJECTED_MESSAGE_ID_SUFFIX_REGEX, "")
        .replace(HALLUCINATED_PARAMETER_SUFFIX_REGEX, "")
    return withoutKnownSuffixes
        .replace(DCP_PAIRED_TAG_REGEX, "")
        .replace(DCP_UNPAIRED_TAG_REGEX, "")
}

// A model that copies DCP's markers puts them where DCP does: at the end of its reply.
const ECHOED_TAIL_REGEX = new RegExp(
    `(?:<dcp-system-reminder>(?:(?!</dcp-system-reminder>)[\\s\\S])*</dcp-system-reminder>|${COMPACT_TAG_REGEX.source})$`,
    "i",
)
const PARTIAL_COMPACT_TAG_TAIL_REGEX =
    /@(?:[1-9]\d*|b(?:[1-9]\d*|l(?:o(?:c(?:k(?:e(?:d)?)?)?)?)?)?)?(?:@(?:[ \t]+(?:\[(?:l(?:ow?)?|m(?:edium?)?|h(?:igh?)?)?\]?)?)?)?$/i
const PARTIAL_REMINDER_OPEN_TAIL_REGEX =
    /<(?:d(?:c(?:p(?:-s(?:y(?:s(?:t(?:e(?:m(?:-r(?:e(?:m(?:i(?:n(?:d(?:e(?:r)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/i
const UNCLOSED_REMINDER_TAIL_REGEX = /<dcp-system-reminder\b[^>]*>[\s\S]*$/i
const MAX_REMINDER_BUFFER_CHARS = 4096

function cleanEchoedTail(text: string): string {
    const trimmed = text.trimEnd()
    if (!ECHOED_TAIL_REGEX.test(trimmed)) return text
    let cleaned = trimmed
    while (ECHOED_TAIL_REGEX.test(cleaned)) {
        cleaned = cleaned.replace(ECHOED_TAIL_REGEX, "").trimEnd()
    }
    return cleaned
}

function safeChatFlushEnd(tail: string): number {
    let end = tail.length
    while (true) {
        while (end > 0 && /\s/.test(tail[end - 1]!)) end--
        const slice = tail.slice(0, end)
        const match = ECHOED_TAIL_REGEX.exec(slice)
        if (!match) break
        end = match.index
    }
    const slice = tail.slice(0, end)
    const partialCompact = PARTIAL_COMPACT_TAG_TAIL_REGEX.exec(slice)
    if (partialCompact) {
        end = partialCompact.index
        while (end > 0 && /\s/.test(tail[end - 1]!)) end--
        return end
    }
    const partialOpen = PARTIAL_REMINDER_OPEN_TAIL_REGEX.exec(slice)
    if (partialOpen) {
        end = partialOpen.index
        while (end > 0 && /\s/.test(tail[end - 1]!)) end--
        return end
    }
    const unclosed = UNCLOSED_REMINDER_TAIL_REGEX.exec(slice)
    if (unclosed && slice.length - unclosed.index <= MAX_REMINDER_BUFFER_CHARS) {
        end = unclosed.index
        while (end > 0 && /\s/.test(tail[end - 1]!)) end--
        return end
    }
    return end
}

// OpenCode stores the text of a Responses message from its final event, replacing the
// streamed deltas, so cleaning that one event cleans the reply.
export function cleanResponsesEvent(json: string) {
    if (!json.includes('"response.output_item.done"')) return json
    let event: any
    try {
        event = JSON.parse(json)
    } catch {
        return json
    }
    if (event.type !== "response.output_item.done" || event.item?.type !== "message") return json
    if (!Array.isArray(event.item.content)) return json
    let last
    for (const part of event.item.content) if (part.type === "output_text") last = part
    if (typeof last?.text !== "string") return json
    const cleaned = cleanEchoedTail(last.text)
    if (cleaned === last.text) return json
    last.text = cleaned
    return JSON.stringify(event)
}

export function cleanResponsesStream(body: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder()
    const encoder = new TextEncoder()
    let pending = ""
    return body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
                const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n")
                pending = lines.pop()!
                let out = ""
                for (const line of lines) {
                    if (line.startsWith("data: "))
                        out += "data: " + cleanResponsesEvent(line.slice(6))
                    else out += line
                    out += "\n"
                }
                controller.enqueue(encoder.encode(out))
            },
            flush(controller) {
                const rest = pending + decoder.decode()
                if (!rest) return
                const out = rest.startsWith("data: ")
                    ? "data: " + cleanResponsesEvent(rest.slice(6))
                    : rest
                controller.enqueue(encoder.encode(out))
            },
        }),
    )
}

function flushChatTail(
    tail: string,
    template: Record<string, any> | null,
    choiceIndex: number,
): string {
    const flushed = cleanEchoedTail(tail)
    if (!flushed) return ""
    const chunk = template
        ? {
              ...template,
              choices: [{ index: choiceIndex, delta: { content: flushed }, finish_reason: null }],
          }
        : {
              id: "dcp-flush",
              object: "chat.completion.chunk",
              created: 0,
              model: "",
              choices: [{ index: choiceIndex, delta: { content: flushed }, finish_reason: null }],
          }
    return `data: ${JSON.stringify(chunk)}\n\n`
}

function cleanChatCompletionsJson(raw: string): string {
    try {
        const data = JSON.parse(raw)
        if (!Array.isArray(data?.choices)) return raw
        let changed = false
        for (const choice of data.choices) {
            const content = choice?.message?.content
            if (typeof content !== "string") continue
            const cleaned = cleanEchoedTail(content)
            if (cleaned !== content) {
                choice.message.content = cleaned
                changed = true
            }
        }
        return changed ? JSON.stringify(data) : raw
    } catch {
        return raw
    }
}

export function cleanChatCompletionsStream(body: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder()
    const encoder = new TextEncoder()
    let pending = ""
    let tail = ""
    let template: Record<string, any> | null = null
    let choiceIndex = 0
    let sawSse = false
    let bufferingJson = false
    let jsonBuffer = ""

    const processLine = (line: string): string => {
        if (bufferingJson) {
            jsonBuffer += line + "\n"
            return ""
        }
        if (!line.startsWith("data: ")) {
            if (!sawSse && line.trimStart().startsWith("{")) {
                bufferingJson = true
                jsonBuffer += line + "\n"
                return ""
            }
            return line + "\n"
        }
        sawSse = true
        const payload = line.slice(6)
        if (payload.trim() === "[DONE]") {
            const flushed = tail ? flushChatTail(tail, template, choiceIndex) : ""
            tail = ""
            return `${flushed}${line}\n`
        }
        let event: any
        try {
            event = JSON.parse(payload)
        } catch {
            return line + "\n"
        }
        const choice = event?.choices?.[0]
        if (!choice) return line + "\n"
        template = event
        choiceIndex = typeof choice.index === "number" ? choice.index : 0

        if (typeof choice.delta?.content === "string") {
            tail += choice.delta.content
            if (choice.finish_reason != null) {
                choice.delta.content = cleanEchoedTail(tail)
                tail = ""
            } else {
                const flushEnd = safeChatFlushEnd(tail)
                choice.delta.content = tail.slice(0, flushEnd)
                tail = tail.slice(flushEnd)
            }
            return `data: ${JSON.stringify(event)}\n`
        }

        if (choice.finish_reason != null && tail) {
            const flushed = flushChatTail(tail, template, choiceIndex)
            tail = ""
            return `${flushed}${line}\n`
        }
        return line + "\n"
    }

    return body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
                const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n")
                pending = lines.pop()!
                let out = ""
                for (const line of lines) out += processLine(line)
                if (out) controller.enqueue(encoder.encode(out))
            },
            flush(controller) {
                const rest = pending + decoder.decode()
                if (bufferingJson) {
                    controller.enqueue(encoder.encode(cleanChatCompletionsJson(jsonBuffer + rest)))
                    return
                }
                if (!sawSse && rest.trimStart().startsWith("{")) {
                    controller.enqueue(encoder.encode(cleanChatCompletionsJson(rest)))
                    return
                }
                let out = rest ? processLine(rest) : ""
                if (tail) {
                    out += flushChatTail(tail, template, choiceIndex)
                    tail = ""
                }
                if (out) controller.enqueue(encoder.encode(out))
            },
        }),
    )
}

export const stripHallucinations = (messages: WithParts[], format: IdFormat = "xml"): void => {
    for (const message of messages) {
        if (message.info.role !== "assistant") continue
        for (const part of message.parts) {
            if (part.type === "text" && typeof part.text === "string") {
                part.text = stripHallucinationsFromString(part.text, format)
            }
        }
    }
}
