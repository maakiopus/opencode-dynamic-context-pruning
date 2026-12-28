import type { RGBA } from "@opentui/core"
import type { buildStatsReport } from "../commands/stats"

type ColorValue = string | RGBA

// Structural view of the host TUI surface DCP dialogs use. Defined locally
// (not derived from the V1 @opencode-ai/plugin/tui types) because the plugin
// now ships only the V2 setup entry.
export type Theme = {
    primary: ColorValue
    accent: ColorValue
    text: ColorValue
    textMuted: ColorValue
    background: ColorValue
    backgroundElement: ColorValue
    borderSubtle: ColorValue
    selectedListItemText: ColorValue
    success: ColorValue
    warning: ColorValue
    error: ColorValue
    rowActiveBg?: ColorValue
    rowActiveText?: ColorValue
    rowActiveValue?: ColorValue
    rowBar?: ColorValue
    detailText?: ColorValue
}
export type ThemeColor = keyof Theme
export type ViewApi = {
    theme: { readonly current: Theme }
    renderer: {
        height: number
        on(event: "resize", listener: () => void): unknown
        off(event: "resize", listener: () => void): unknown
    }
    ui: { dialog: { clear(): void } }
}
export type StatsReport = Awaited<ReturnType<typeof buildStatsReport>>

export type DcpCommand = {
    title: string
    name: string
    description: string
    slashName: string
    slashAliases?: string[]
    run: () => void | Promise<void>
}
