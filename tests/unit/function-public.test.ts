import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { resolvePinnedRuntimeDependencies } from "../../packages/adapter/src/function/dependencies.js";
import {
  npmRegistry,
  type Registry,
  type RegistryVersionMetadata,
} from "../../packages/adapter/src/function/registry.js";

// Public builds still run these modules; #113 moves them to the staged ones.
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("public install registry metadata", () => {
  it("uses the configured registry without duplicate trailing slashes", async () => {
    vi.stubEnv("npm_config_registry", "https://mirror.example/npm///");
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ version: "1.0.0" })));
    await npmRegistry.resolve("@scope/pkg", "1.0.0");
    expect(fetch).toHaveBeenCalledWith(
      "https://mirror.example/npm/%40scope/pkg/1.0.0",
      expect.objectContaining({
        headers: { accept: "application/json" },
        signal: expect.any(AbortSignal) as AbortSignal,
      }),
    );
  });

  it("pins missing optional package ranges from registry metadata", async () => {
    vi.stubEnv("npm_config_registry", undefined);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          versions: {
            "1.0.0": {},
            "1.2.0": { os: ["linux"], cpu: ["x64"], libc: ["glibc"] },
            "2.0.0": {},
          },
        }),
      ),
    );
    expect(await npmRegistry.resolve("native-helper", "^1.0.0")).toMatchObject({
      version: "1.2.0",
      os: ["linux"],
      cpu: ["x64"],
      libc: ["glibc"],
    });
    expect(fetch).toHaveBeenCalledWith(
      "https://registry.npmjs.org/native-helper",
      expect.objectContaining({
        headers: { accept: "application/json" },
        signal: expect.any(AbortSignal) as AbortSignal,
      }),
    );
  });

  it("reports an actionable error when a stalled registry request times out", async () => {
    const controller = new AbortController();
    const reason = new DOMException("Registry request timed out", "TimeoutError");
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(controller.signal);
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(reason);
          });
        }),
    );
    const request = npmRegistry.resolve("stalled-package", "1.0.0");
    controller.abort(reason);
    await expect(request).rejects.toMatchObject({
      message:
        'The "install" dependency strategy cannot resolve the runtime package "stalled-package@1.0.0" from the npm registry. Check network access and try again.',
      cause: reason,
    });
    expect(timeout).toHaveBeenCalledWith(30_000);
  });
});

describe("public install dependency resolution", () => {
  it("fails when the flat Function Artifact lockfile cannot represent two versions", async () => {
    const app = await mkdtemp(join(tmpdir(), "astro-yandex-versions-"));
    const writePackage = async (
      directory: string,
      name: string,
      version: string,
    ) => {
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "package.json"),
        JSON.stringify({ name, version }),
      );
    };
    try {
      await writePackage(app, "app", "1.0.0");
      for (const [parent, version] of [
        ["alpha", "1.0.0"],
        ["beta", "2.0.0"],
      ] as const) {
        await writePackage(join(app, "node_modules", parent), parent, "1.0.0");
        await writePackage(
          join(app, "node_modules", parent, "node_modules", "shared"),
          "shared",
          version,
        );
      }
      const registry: Registry = {
        resolve(name): Promise<RegistryVersionMetadata> {
          return Promise.resolve<RegistryVersionMetadata>(
            name === "shared"
              ? {}
              : { dependencies: { shared: "^1.0.0 || ^2.0.0" } },
          );
        },
      };
      await expect(
        resolvePinnedRuntimeDependencies(
          pathToFileURL(`${app}/`),
          new Set(["alpha", "beta"]),
          registry,
        ),
      ).rejects.toThrow(
        /conflicting versions of the runtime package "shared" \(1\.0\.0 and 2\.0\.0\)/,
      );
    } finally {
      await rm(app, { recursive: true, force: true });
    }
  });
});
