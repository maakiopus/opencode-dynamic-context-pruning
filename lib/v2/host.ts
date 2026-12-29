import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Logger } from "../logger"

interface HostService {
    url: string
    password?: string
}

function stateHomeDir(): string {
    return process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
}

export function serviceFilePath(stateHome = stateHomeDir()): string {
    return join(stateHome, "opencode", "service.json")
}

export async function readHostService(stateHome = stateHomeDir()): Promise<HostService> {
    const raw = await readFile(serviceFilePath(stateHome), "utf8")
    const service = JSON.parse(raw) as { url?: unknown; password?: unknown }
    if (typeof service.url !== "string" || service.url.length === 0) {
        throw new Error("OpenCode service URL missing")
    }
    const parsed = new URL(service.url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`Unsupported OpenCode service URL protocol: ${parsed.protocol}`)
    }
    return {
        url: service.url.replace(/\/$/, ""),
        password: typeof service.password === "string" ? service.password : undefined,
    }
}

export function hostAuthHeaders(service: HostService): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" }
    if (service.password) {
        headers.authorization = `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`
    }
    return headers
}

export interface HostCompactOptions {
    logger?: Logger
    fetchImpl?: typeof fetch
    stateHome?: string
    timeoutMs?: number
}

// Queue the host's native `/compact` operation for a session through the same
// service endpoint the TUI slash command uses. Returns false when the host
// service is unavailable or rejects the request so callers can fall back.
export async function requestHostCompact(
    sessionID: string,
    options: HostCompactOptions = {},
): Promise<boolean> {
    const fetchImpl = options.fetchImpl ?? fetch
    try {
        const service = await readHostService(options.stateHome)
        const res = await fetchImpl(
            `${service.url}/api/session/${encodeURIComponent(sessionID)}/compact`,
            {
                method: "POST",
                headers: hostAuthHeaders(service),
                body: "{}",
                signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
            },
        )
        await res.body?.cancel().catch(() => undefined)
        if (res.ok) return true
        options.logger?.warn("DCP native compact request failed", { status: res.status })
        return false
    } catch (error) {
        options.logger?.warn("DCP native compact request failed", {
            error: error instanceof Error ? error.message : String(error),
        })
        return false
    }
}
