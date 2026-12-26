import { tool } from "@opencode-ai/plugin"

const z = tool.schema
const session = z.object({ sessionID: z.string() })
const stats = z.object({
    sessionTokens: z.number(),
    sessionSummaryTokens: z.number(),
    sessionDurationMs: z.number(),
    sessionTools: z.number(),
    sessionMessages: z.number(),
    allTime: z.object({
        totalTokens: z.number(),
        totalTools: z.number(),
        totalMessages: z.number(),
        sessionCount: z.number(),
    }),
})
const context = z.object({
    system: z.number(),
    user: z.number(),
    assistant: z.number(),
    tools: z.number(),
    toolCount: z.number(),
    toolsInContextCount: z.number(),
    prunedTokens: z.number(),
    prunedToolCount: z.number(),
    prunedMessageCount: z.number(),
    total: z.number(),
})

const notification = z.object({
    sessionID: z.string().optional(),
    title: z.string().optional(),
    message: z.string(),
    description: z.string().optional(),
    variant: z.enum(["info", "success", "warning", "error"]).optional(),
    duration: z.number().optional(),
})

export interface NotifyPayload {
    sessionID?: string
    title?: string
    message: string
    description?: string
    variant?: "info" | "success" | "warning" | "error"
    duration?: number
}

const settings = z.object({
    compressMode: z.enum(["range", "message"]),
    showCompression: z.boolean(),
    protectUserMessages: z.boolean(),
    turnProtection: z.boolean(),
    footerIndicator: z.boolean(),
    minContextLimit: z.union([z.number(), z.string()]),
    maxContextLimit: z.union([z.number(), z.string()]),
    nudgeFrequency: z.number(),
})

export const rpc = {
    id: "dcp",
    methods: {
        status: { input: z.object({}), output: z.object({ enabled: z.boolean() }) },
        snapshot: {
            input: session,
            output: z.object({
                manualMode: z.boolean(),
                canCompress: z.boolean(),
                blockedReason: z.string().optional(),
                context,
                stats,
                settings,
            }),
        },
        manual: { input: session.extend({ enabled: z.boolean() }), output: z.object({}) },
        configure: {
            input: session.extend({
                showCompression: z.boolean().optional(),
                protectUserMessages: z.boolean().optional(),
                turnProtection: z.boolean().optional(),
                footerIndicator: z.boolean().optional(),
                mode: z.enum(["range", "message"]).optional(),
                minContextLimit: z.union([z.number(), z.string()]).optional(),
                maxContextLimit: z.union([z.number(), z.string()]).optional(),
                nudgeFrequency: z.number().optional(),
            }),
            output: z.object({}),
        },
    },
    events: {
        panel: {
            schema: z.object({
                sessionID: z.string(),
                page: z.enum(["panel", "context", "stats"]).optional(),
            }),
        },
        notify: { schema: notification },
        nudge: {
            schema: z.object({
                sessionID: z.string(),
                text: z.string().nullable(),
                warning: z.boolean().optional(),
            }),
        },
        reminder: {
            schema: z.object({
                sessionID: z.string(),
                text: z.string(),
            }),
        },
    },
} as const
