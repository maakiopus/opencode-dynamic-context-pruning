import assert from "node:assert/strict"
import test from "node:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

test("all-time stats are cached and refreshed after invalidation", async () => {
    const root = mkdtempSync(join(tmpdir(), "dcp-stats-cache-"))
    const previous = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = root
    try {
        const dir = join(root, "opencode", "storage", "plugin", "dcp")
        mkdirSync(dir, { recursive: true })
        const session = (id: string, tokens: number) =>
            writeFileSync(
                join(dir, `${id}.json`),
                JSON.stringify({
                    stats: { pruneTokenCounter: 0, totalPruneTokens: tokens },
                    prune: {
                        tools: { one: 1 },
                        messages: { byMessageId: { msg: { activeBlockIds: [] } } },
                    },
                }),
            )
        session("ses_a", 100)
        session("ses_b", 50)
        const persistence = await import("../lib/state/persistence")
        const logger = { debug: () => {}, warn: () => {} } as never

        assert.deepEqual(await persistence.loadAllSessionStats(logger), {
            totalTokens: 150,
            totalTools: 2,
            totalMessages: 2,
            sessionCount: 2,
        })

        session("ses_a", 200)
        assert.equal((await persistence.loadAllSessionStats(logger)).totalTokens, 150)

        persistence.invalidateAllSessionStatsCache()
        assert.equal((await persistence.loadAllSessionStats(logger)).totalTokens, 150)
        await new Promise((resolve) => setTimeout(resolve, 50))
        assert.equal((await persistence.loadAllSessionStats(logger)).totalTokens, 250)
    } finally {
        if (previous === undefined) delete process.env.XDG_DATA_HOME
        else process.env.XDG_DATA_HOME = previous
        rmSync(root, { recursive: true, force: true })
    }
})
