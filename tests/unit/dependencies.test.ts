import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { resolvePinnedRuntimeDependencies } from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency";
// The active resolver, until #113 switches builds to the staged one.
import { resolvePinnedRuntimeDependencies as resolveActiveRuntimeDependencies } from "../../packages/adapter/src/function/dependencies.js";
import { formatFunctionPackageJson as formatActiveFunctionPackageJson } from "../../packages/adapter/src/install-lockfile.js";
import {
	formatFunctionPackageJson,
	formatNpmLockfile,
} from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Metadata.ts";
import type {
	Registry,
	RegistryVersionMetadata,
} from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Registry.ts";

describe("install dependency resolution", () => {
	it("preserves two installed versions in nested Function Artifact lockfile locations", async () => {
		const app = await mkdtemp(
			join(tmpdir(), "astro-yandex-versions-"),
		);
		const writePackage = async (
			directory: string,
			name: string,
			version: string,
			dependencies?: Record<string, string>,
		) => {
			await mkdir(directory, { recursive: true });
			await writeFile(
				join(directory, "package.json"),
				JSON.stringify({ name, version, dependencies }),
			);
		};
		try {
			await writePackage(app, "app", "1.0.0");
			for (const [parent, version] of [
				["alpha", "1.0.0"],
				["beta", "2.0.0"],
			] as const) {
				// Each installed parent declares its own shared range.
				await writePackage(
					join(app, "node_modules", parent),
					parent,
					"1.0.0",
					{ shared: `^${version}` },
				);
				await writePackage(
					join(
						app,
						"node_modules",
						parent,
						"node_modules",
						"shared",
					),
					"shared",
					version,
				);
			}
			const registry: Registry = {
				resolve(): Promise<RegistryVersionMetadata> {
					return Promise.resolve<RegistryVersionMetadata>({});
				},
			};
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${app}/`),
				new Set(["alpha", "beta"]),
				registry,
			);
			const lock = JSON.parse(formatNpmLockfile(graph)) as {
				packages: Record<string, RegistryVersionMetadata>;
			};
			expect(lock.packages["node_modules/shared"]?.version).toBe(
				"1.0.0",
			);
			expect(
				lock.packages["node_modules/beta/node_modules/shared"]
					?.version,
			).toBe("2.0.0");
			expect(
				lock.packages["node_modules/alpha"]?.dependencies,
			).toEqual({ shared: "1.0.0" });
			expect(
				lock.packages["node_modules/beta"]?.dependencies,
			).toEqual({ shared: "2.0.0" });
		} finally {
			await rm(app, { recursive: true, force: true });
		}
	});
	it("retains uninstalled native variants and their required children as optional", async () => {
		const app = await mkdtemp(
			join(tmpdir(), "astro-yandex-platforms-"),
		);
		try {
			await mkdir(join(app, "node_modules", "sharp"), {
				recursive: true,
			});
			await writeFile(
				join(app, "package.json"),
				JSON.stringify({ name: "app" }),
			);
			await writeFile(
				join(app, "node_modules", "sharp", "package.json"),
				JSON.stringify({ name: "sharp", version: "1.0.0" }),
			);
			const registry: Registry = {
				resolve(name): Promise<RegistryVersionMetadata> {
					return Promise.resolve<RegistryVersionMetadata>(
						name === "sharp"
							? {
									optionalDependencies: {
										"native-linux": "1.0.0",
										"native-darwin": "1.0.0",
									},
								}
							: name === "native-linux"
								? {
										version: "1.0.0",
										os: ["linux"],
										cpu: ["x64"],
										libc: ["glibc"],
										dependencies: { "native-helper": "^1.0.0" },
									}
								: name === "native-darwin"
									? {
											version: "1.0.0",
											os: ["darwin"],
											cpu: ["arm64"],
										}
									: { version: "1.2.3" },
					);
				},
			};
			const dependencies =
				await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${app}/`),
					new Set(["sharp"]),
					registry,
				);
			const packageJson = JSON.parse(
				formatFunctionPackageJson(dependencies),
			) as {
				dependencies: Record<string, string>;
				optionalDependencies: Record<string, string>;
			};
			expect(packageJson.dependencies).toEqual({
				sharp: "1.0.0",
			});
			expect(packageJson.optionalDependencies).toEqual({
				"native-darwin": "1.0.0",
				"native-helper": "1.2.3",
				"native-linux": "1.0.0",
			});
			const lock = JSON.parse(
				formatNpmLockfile(dependencies),
			) as {
				packages: Record<string, unknown>;
			};
			expect(
				lock.packages["node_modules/native-linux"],
			).toMatchObject({
				version: "1.0.0",
				optional: true,
				os: ["linux"],
				cpu: ["x64"],
				libc: ["glibc"],
				dependencies: { "native-helper": "1.2.3" },
			});
			expect(
				lock.packages["node_modules/native-darwin"],
			).toMatchObject({
				optional: true,
				os: ["darwin"],
			});
			expect(
				lock.packages["node_modules/native-helper"],
			).toMatchObject({
				optional: true,
			});
		} finally {
			await rm(app, { recursive: true, force: true });
		}
	});

	it.each([
		{
			resolver: "staged",
			resolve: resolvePinnedRuntimeDependencies,
			format: formatFunctionPackageJson,
		},
		{
			resolver: "active",
			resolve: resolveActiveRuntimeDependencies,
			format: formatActiveFunctionPackageJson,
		},
	])(
		"keeps a dependency required when an optional edge discovers it first ($resolver resolver)",
		async ({ resolve, format }) => {
			const app = await mkdtemp(
				join(tmpdir(), "astro-yandex-required-"),
			);
			try {
				await writeFile(
					join(app, "package.json"),
					JSON.stringify({ name: "app" }),
				);
				for (const name of ["alpha", "beta", "shared", "leaf"]) {
					const directory = join(app, "node_modules", name);
					await mkdir(directory, { recursive: true });
					await writeFile(
						join(directory, "package.json"),
						JSON.stringify({ name, version: "1.0.0" }),
					);
				}
				const registry: Registry = {
					resolve(name): Promise<RegistryVersionMetadata> {
						return Promise.resolve<RegistryVersionMetadata>(
							name === "alpha"
								? { optionalDependencies: { shared: "1.0.0" } }
								: name === "beta"
									? { dependencies: { shared: "1.0.0" } }
									: name === "shared"
										? { dependencies: { leaf: "1.0.0" } }
										: {},
						);
					},
				};
				const dependencies = await resolve(
					pathToFileURL(`${app}/`),
					new Set(["alpha", "beta"]),
					registry,
				);
				const packageJson = JSON.parse(
					format(dependencies as never),
				) as {
					dependencies: Record<string, string>;
					optionalDependencies?: unknown;
				};
				expect(packageJson.dependencies).toMatchObject({
					shared: "1.0.0",
					leaf: "1.0.0",
				});
				expect(packageJson.optionalDependencies).toBeUndefined();
			} finally {
				await rm(app, { recursive: true, force: true });
			}
		},
	);
});
