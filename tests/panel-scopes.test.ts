import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

// lib/config and lib/state/persistence capture their storage dirs from env at
// import time, so point them at a temp home before importing.
const home = mkdtempSync(join(tmpdir(), "dcp-panel-scopes-"))
process.env.XDG_CONFIG_HOME = join(home, "config")
process.env.XDG_DATA_HOME = join(home, "data")

const { updateGlobalConfigFile } = await import("../lib/config")
const { createSessionState, loadSessionState, saveSessionState } = await import("../lib/state")
const { Logger } = await import("../lib/logger")

const { parse: parseJsonc } = await import("jsonc-parser/lib/esm/main.js")

function readGlobalConfig(): any {
    const path = join(process.env.XDG_CONFIG_HOME!, "opencode", "dcp.jsonc")
    return parseJsonc(readFileSync(path, "utf-8"), undefined, { allowTrailingComma: true })
}

test("updateGlobalConfigFile creates the global file and sets keys", () => {
    assert.equal(
        updateGlobalConfigFile({ mode: "message", maxContextLimit: "80%", nudgeFrequency: 9 }),
        true,
    )
    const parsed = readGlobalConfig()
    assert.equal(parsed.compress.mode, "message")
    assert.equal(parsed.compress.maxContextLimit, "80%")
    assert.equal(parsed.compress.nudgeFrequency, 9)
})

test("updateGlobalConfigFile sets and removes model overrides, preserving comments", () => {
    const path = join(process.env.XDG_CONFIG_HOME!, "opencode", "dcp.jsonc")
    const withComment = readFileSync(path, "utf-8")
    writeFileSync(
        path,
        `{\n    // user comment\n${withComment.slice(withComment.indexOf('"compress"'))}`,
    )

    assert.equal(
        updateGlobalConfigFile({
            modelMaxLimit: { modelKey: "anthropic/claude-test", value: "90%" },
        }),
        true,
    )
    let text = readFileSync(path, "utf-8")
    assert.match(text, /user comment/)
    assert.equal(readGlobalConfig().compress.modelMaxLimits["anthropic/claude-test"], "90%")

    assert.equal(
        updateGlobalConfigFile({
            modelMaxLimit: { modelKey: "anthropic/claude-test", value: null },
        }),
        true,
    )
    text = readFileSync(path, "utf-8")
    assert.doesNotMatch(text, /claude-test/)
})

test("updateGlobalConfigFile prefers an existing project dcp file", () => {
    const project = join(home, "project", "sub")
    const projectDir = join(home, "project", ".opencode")
    mkdirSync(project, { recursive: true })
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, "dcp.jsonc"), '{\n    "compress": { "mode": "range" }\n}\n')

    assert.equal(updateGlobalConfigFile({ nudgeFrequency: 7 }, project), true)
    const projectText = readFileSync(join(projectDir, "dcp.jsonc"), "utf-8")
    assert.match(projectText, /"nudgeFrequency": 7/)
    // Global file untouched by the project-scoped write (still 9 from above).
    assert.equal(readGlobalConfig().compress.nudgeFrequency, 9)
})

test("model override removal deletes the key from every layer file", () => {
    const project = join(home, "project", "sub")
    const projectDir = join(home, "project", ".opencode")
    const projectPath = join(projectDir, "dcp.jsonc")

    // Same override present in both the global and project files.
    assert.equal(
        updateGlobalConfigFile({
            modelMaxLimit: { modelKey: "anthropic/claude-test", value: "90%" },
        }),
        true,
    )
    assert.equal(
        updateGlobalConfigFile(
            { modelMaxLimit: { modelKey: "anthropic/claude-test", value: "90%" } },
            project,
        ),
        true,
    )
    assert.match(readFileSync(projectPath, "utf-8"), /claude-test/)

    // Removal via the project-scoped write must not resurrect from global.
    assert.equal(
        updateGlobalConfigFile(
            { modelMaxLimit: { modelKey: "anthropic/claude-test", value: null } },
            project,
        ),
        true,
    )
    assert.doesNotMatch(readFileSync(projectPath, "utf-8"), /claude-test/)
    assert.equal(readGlobalConfig().compress.modelMaxLimits?.["anthropic/claude-test"], undefined)
})

test("per-session settings survive a save/load round-trip", async () => {
    const logger = new Logger(false)
    const state = createSessionState()
    state.sessionId = "ses-panel-scopes-test"
    state.sessionSettings = {
        showCompression: true,
        protectUserMessages: false,
        turnProtection: true,
        footerIndicator: false,
    }
    await saveSessionState(state, logger)

    const persisted = await loadSessionState(state.sessionId, logger)
    assert.deepEqual(persisted?.sessionSettings, state.sessionSettings)
    assert.equal(existsSync(join(home, "data")), true)
})
