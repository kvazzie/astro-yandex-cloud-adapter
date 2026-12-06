import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { expect, it, vi } from "vitest";

import type * as Nft from "../../packages/adapter/node_modules/@vercel/nft";
import { traceRuntimeDependencies } from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Trace.ts";

// The trace drops nft's warnings, which show how a request resolved. Only the
// adapter depends on nft, so the mock names its copy.
const warnings = vi.hoisted(() => [] as string[]);
vi.mock("../../packages/adapter/node_modules/@vercel/nft", async (original) => {
  const nft = await original<typeof Nft>();
  return {
    ...nft,
    nodeFileTrace: async (...args: Parameters<typeof nft.nodeFileTrace>) => {
      const result = await nft.nodeFileTrace(...args);
      warnings.push(...[...result.warnings].map(({ message }) => message));
      return result;
    },
  };
});

// Node 22.12 (probe) loads the builtin for import, but fails a require with
// ERR_INVALID_URL_SCHEME and tries no later entry of the array.
it.each([
  {
    path: "index.mjs",
    contents: "import '#fs';",
    resolved: true,
  },
  {
    path: "index.cjs",
    contents: "require('#fs');",
    resolved: false,
  },
])(
  "reports a builtin that an imports map selects for $contents as Node does",
  async ({ path, contents, resolved }) => {
    warnings.length = 0;
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "yandex-mapped-builtin-")),
    );
    try {
      const output = join(root, "server");
      await mkdir(output);
      // The array's next entry resolves, so tracing it would show.
      const extra = join(root, "node_modules/extra");
      await mkdir(extra, { recursive: true });
      await writeFile(
        join(extra, "package.json"),
        '{"name":"extra","version":"1.0.0"}',
      );
      await writeFile(join(extra, "index.js"), "");
      const trace = await traceRuntimeDependencies(
        [
          {
            path: "package.json",
            contents: JSON.stringify({
              imports: { "#fs": ["fs", "extra"] },
            }),
          },
          { path, contents },
        ],
        pathToFileURL(`${output}/`),
      );
      expect(trace.packages).toEqual(new Set());
      expect(trace.files).toEqual(new Set());
      expect(warnings.filter((message) => message.includes("#fs"))).toEqual(
        resolved
          ? []
          : [expect.stringContaining("Cannot require #fs as a builtin")],
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
