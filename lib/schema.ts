import { z } from "zod"
import type { ToolContext, ToolResult } from "@opencode-ai/plugin"

/** Local `tool` helper so the built plugin needs no @opencode-ai/plugin package at runtime. */
export const tool = Object.assign(
    <Args extends z.ZodRawShape>(input: {
        description: string
        args: Args
        execute(args: z.infer<z.ZodObject<Args>>, context: ToolContext): Promise<ToolResult>
    }) => input,
    { schema: z },
)
