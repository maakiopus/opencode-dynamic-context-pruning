import { readFile } from "node:fs/promises"
import { transformAsync } from "@babel/core"
import ts from "@babel/preset-typescript"
import solid from "babel-preset-solid"

/** Compile TSX with the same Solid transform the OpenCode TUI host uses. */
export const solidTsxPlugin = {
    name: "solid-tsx",
    setup(build) {
        build.onLoad({ filter: /\.tsx$/ }, async (args) => {
            const result = await transformAsync(await readFile(args.path, "utf8"), {
                filename: args.path,
                configFile: false,
                babelrc: false,
                sourceMaps: true,
                presets: [[solid, { moduleName: "@opentui/solid", generate: "universal" }], [ts]],
            })
            const inlineMap = result?.map
                ? `\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(
                      JSON.stringify(result.map),
                  ).toString("base64")}`
                : ""
            return { contents: `${result?.code ?? ""}${inlineMap}`, loader: "js" }
        })
    },
}
