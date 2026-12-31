import { defineConfig } from "tsup"
import { solidTsxPlugin } from "./scripts/solid-tsx-plugin.mjs"

export default defineConfig({
    entry: { index: "index.ts", tui: "tui-source.tsx" },
    format: ["esm"],
    splitting: false,
    esbuildPlugins: [solidTsxPlugin],
    dts: false,
    clean: true,
    sourcemap: true,
    // Host TUI provides its own @opentui/solid / core / solid-js runtime;
    // bundling them duplicates env-var registrations.
    external: ["@opentui/core", "@opentui/solid", "solid-js"],
    // Bundle remaining npm deps so runtime needs no node_modules.
    noExternal: ["@anthropic-ai/tokenizer", "@opencode-ai/sdk", "jsonc-parser", "zod"],
})
