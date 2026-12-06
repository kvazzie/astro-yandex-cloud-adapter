import {
	mkdir,
	mkdtemp,
	rm,
	symlink,
	writeFile,
	lstat,
	realpath,
	rename,
	utimes,
	readFile,
} from "node:fs/promises";
import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { createHash } from "node:crypto";
import { chmod, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { resolvePinnedRuntimeDependencies } from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency";
import {
	ApplicationOverrides,
	applicationDependencyRequirement,
} from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/.overrides.ts";
import {
	externalBundledPeers,
	installedFromArchive,
	planLocalArchives,
	readPackedManifest,
} from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Archive.ts";
import { formatNpmLockfile } from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Metadata.ts";
import {
	NoEligibleVersion,
	RegistryNotFound,
	type RegistryVersionMetadata,
} from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Registry.ts";
import {
	isRegistryAlias,
	parseRegistryRequirement,
} from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Registry.ts";
import {
	createNpmOriginReader,
	inspectInstalledSource,
	pnpmPatched,
	readInstallationManagers,
	readPnpmHoistedLocators,
	readPnpmInstallationBindings,
	readPnpmLocalBindings,
	withoutPeers,
} from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Source.ts";
import { traceRuntimeDependencies } from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Trace.ts";

/** FIFOs and file names with "*" exist only on POSIX file systems. */
const windows = process.platform === "win32";

/** Packs a package folder with npm, as a local tarball request names it. */
async function packed(directory: string): Promise<Buffer> {
	const args = [
		"pack",
		"--json",
		"--ignore-scripts",
		"--pack-destination",
		directory,
	];
	// Windows cannot launch the npm.cmd shim directly; run npm's CLI with Node.
	const { stdout } = await promisify(execFile)(
		windows ? process.execPath : "npm",
		windows
			? [
					join(
						dirname(process.execPath),
						"node_modules/npm/bin/npm-cli.js",
					),
					...args,
				]
			: args,
		// A stalled npm must not outlive the test.
		{ cwd: directory, timeout: 30_000, killSignal: "SIGKILL" },
	);
	// npm 10 prints an array of results, npm 12 an object keyed by name.
	const result = JSON.parse(stdout) as
		| { filename: string }[]
		| Record<string, { filename: string }>;
	const [entry] = Object.values(result);
	return readFile(join(directory, entry!.filename));
}

/** Builds a gzip-compressed tar archive of regular files, as named. */
function tarball(
	entries: readonly (readonly [string, string])[],
	gzip = true,
): Buffer {
	const blocks = entries.flatMap(([name, text]) => {
		const contents = Buffer.from(text);
		const header = Buffer.alloc(512);
		header.write(name, 0);
		header.write("0000644\0", 100);
		header.write(
			`${contents.length.toString(8).padStart(11, "0")}\0`,
			124,
		);
		header.write("0", 156);
		header.fill(" ", 148, 156);
		let sum = 0;
		for (const byte of header) sum += byte;
		header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
		const body = Buffer.alloc(
			Math.ceil(contents.length / 512) * 512,
		);
		contents.copy(body);
		return [header, body];
	});

	const tar = Buffer.concat([...blocks, Buffer.alloc(1024)]);
	return gzip ? gzipSync(tar) : tar;
}

/**
 * Runs a read that must not wait on a pipe. A read still pending at the
 * deadline is waiting: no work these tests do takes that long. The watchdog
 * then releases it, so the test fails on its assertion instead of hanging.
 */
async function withoutWaitingOn<T>(
	pipe: string,
	read: () => Promise<T>,
): Promise<T> {
	let waited = false;
	const attempts: Promise<void>[] = [];
	// A nonblocking writer opens only while a reader waits, so the watchdog
	// keeps trying until the read settles.
	const release = () => {
		attempts.push(
			open(pipe, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK)
				.then((writer) => writer.close())
				.catch(() => undefined),
		);
	};
	let retry: ReturnType<typeof setInterval> | undefined;
	const watchdog = setTimeout(() => {
		waited = true;
		release();
		retry = setInterval(release, 50);
	}, 8_000);
	try {
		return await read();
	} finally {
		clearTimeout(watchdog);
		clearInterval(retry);
		await Promise.all(attempts);
		expect(waited).toBe(false);
	}
}

function resolveWithLocalSources(
	...args: Parameters<typeof resolvePinnedRuntimeDependencies>
) {
	return resolvePinnedRuntimeDependencies(
		args[0],
		args[1],
		args[2],
		true,
	);
}

async function writeManifests(
	root: string,
	manifests: Record<string, Record<string, unknown>>,
): Promise<void> {
	for (const [directory, manifest] of Object.entries(
		manifests,
	)) {
		await mkdir(join(root, directory), { recursive: true });
		await writeFile(
			join(root, directory, "package.json"),
			JSON.stringify(manifest),
		);
	}
}

function registryStub(): {
	resolve: (
		name: string,
		range: string,
	) => Promise<RegistryVersionMetadata>;
} {
	return {
		resolve: (name, range) =>
			Promise.resolve({
				name,
				version: range.replace(/^\^/, ""),
				resolved: `https://registry.example.test/${name}-${range}.tgz`,
			}),
	};
}

describe("runtime dependency regressions", () => {
	it.each([
		{
			spec: "vendor.tar",
			resolved: "file:node_modules/carrier/vendor.tar",
		},
		{
			spec: "github:owner/leaf#v1.0.0",
			resolved:
				"git+https://github.com/owner/leaf.git#0123456789abcdef0123456789abcdef01234567",
		},
		{
			spec: "owner/leaf#v1.0.0",
			resolved:
				"git+https://github.com/owner/leaf.git#0123456789abcdef0123456789abcdef01234567",
		},
	])(
		"requires opt-in and packages the installed contents of $spec",
		async ({ spec, resolved }) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-source-origin-"),
			);
			try {
				await writeManifests(root, {
					"": { dependencies: { carrier: "^1.0.0" } },
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						dependencies: { leaf: spec },
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				if (resolved)
					await writeFile(
						join(root, "package-lock.json"),
						JSON.stringify({
							packages: {
								"node_modules/carrier": {
									version: "1.0.0",
									dependencies: { leaf: spec },
								},
								"node_modules/leaf": {
									version: "1.0.0",
									resolved,
								},
							},
						}),
					);
				const registry = {
					resolve: (name: string) => {
						if (name === "leaf")
							throw new Error("must use the installed source");
						return Promise.resolve({ version: "1.0.0" });
					},
				};
				const app = pathToFileURL(`${root}/`);
				await expect(
					resolvePinnedRuntimeDependencies(
						app,
						new Set(["carrier"]),
						registry,
					),
				).rejects.toThrow(/local runtime package "leaf"/i);
				const graph = await resolveWithLocalSources(
					app,
					new Set(["carrier"]),
					registry,
				);
				expect(
					graph.find(({ name }) => name === "leaf"),
				).toMatchObject({
					localDirectory: await realpath(
						join(root, "node_modules/leaf"),
					),
				});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("reports malformed installed manifests only when the runtime needs them", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "yandex-unused-manifest-"),
		);
		try {
			await writeManifests(root, {
				"": {
					dependencies: { renderer: "^1.0.0" },
					devDependencies: { tool: "^1.0.0" },
				},
				"node_modules/renderer": {
					name: "renderer",
					version: "1.0.0",
				},
				"node_modules/tool": { name: "tool", version: "1.0.0" },
			});
			const invalid = join(
				root,
				"node_modules/tool/package.json",
			);
			await writeFile(invalid, "{");
			const app = pathToFileURL(`${root}/`);
			await expect(
				resolvePinnedRuntimeDependencies(
					app,
					new Set(["renderer"]),
					registryStub(),
				),
			).resolves.toMatchObject([{ name: "renderer" }]);
			await expect(
				resolvePinnedRuntimeDependencies(
					app,
					new Set(["tool"]),
					registryStub(),
				),
			).rejects.toThrow(invalid);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["absent", "unrelated", "requested"] as const)(
		"only plans an optional tarball when its exact local source was installed (%s)",
		async (installation) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-optional-file-"),
			);
			try {
				const tarball = "file:../vendor/leaf.tgz";
				await writeManifests(root, {
					"": { dependencies: { carrier: "^1.0.0" } },
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: { leaf: tarball },
					},
					...(installation === "absent"
						? {}
						: {
								"node_modules/leaf": {
									name: "leaf",
									version: "1.0.0",
								},
							}),
				});
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						packages: {
							"node_modules/carrier": {
								version: "1.0.0",
								optionalDependencies: { leaf: tarball },
							},
							...(installation === "absent"
								? {}
								: {
										"node_modules/leaf": {
											version: "1.0.0",
											resolved:
												installation === "requested"
													? "file:node_modules/vendor/leaf.tgz"
													: "https://registry.example.test/leaf-1.0.0.tgz",
										},
									}),
						},
					}),
				);
				const app = pathToFileURL(`${root}/`);
				const plan = (includeLocal: boolean) =>
					resolvePinnedRuntimeDependencies(
						app,
						new Set(["carrier"]),
						registryStub(),
						includeLocal,
					);
				if (installation === "requested") {
					await expect(plan(true)).resolves.toEqual(
						expect.arrayContaining([
							expect.objectContaining({
								name: "leaf",
								localDirectory: await realpath(
									join(root, "node_modules/leaf"),
								),
							}),
						]),
					);
					await expect(plan(false)).rejects.toThrow(
						/local runtime package "leaf"/i,
					);
				} else {
					await expect(plan(true)).resolves.toMatchObject([
						{ name: "carrier" },
					]);
					await expect(plan(false)).resolves.toMatchObject([
						{ name: "carrier" },
					]);
				}
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([false, true])(
		"keeps a hoisted local link local when a registry range also accepts it (linked=%s)",
		async (linked) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-hoisted-local-link-"),
				),
			);
			try {
				await writeManifests(root, {
					"": {
						dependencies: {
							carrier: "^1.0.0",
							provider: "^1.0.0",
						},
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: {
							leaf: "file:../../vendor/leaf",
						},
					},
					"node_modules/provider": {
						name: "provider",
						version: "1.0.0",
						dependencies: { leaf: "^1.0.0" },
					},
					[linked ? "vendor/leaf" : "node_modules/leaf"]: {
						name: "leaf",
						version: "1.0.0",
					},
				});
				if (linked)
					await symlink(
						join(root, "vendor/leaf"),
						join(root, "node_modules/leaf"),
						"dir",
					);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["provider"]),
					registryStub(),
				);
				const leaf = graph.find(({ name }) => name === "leaf");
				if (linked)
					expect(leaf).toMatchObject({
						localDirectory: join(root, "vendor/leaf"),
					});
				else
					expect(leaf).toMatchObject({
						resolved:
							"https://registry.example.test/leaf-1.0.0.tgz",
					});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ importer: "a", evidence: "current" },
		{ importer: "a", evidence: "registry" },
		{ importer: "a", evidence: "version" },
		{ importer: "a", evidence: "renamed" },
		{ importer: "a", evidence: "changed" },
		{ importer: "provider", evidence: "current" },
		{ importer: "provider", evidence: "changed" },
		{ importer: "provider", evidence: "unreadable" },
	] as const)(
		"uses npm's hidden lockfile for a hoisted workspace tarball: $importer, $evidence",
		async ({ importer, evidence }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-hidden-lock-tarball-"),
				),
			);
			try {
				// Layout written by npm 10.9.0 install --no-package-lock for a
				// workspace member with an optional file: tarball.
				const tarball = "file:./vendor/leaf-1.0.0.tgz";
				await writeManifests(root, {
					"": {
						name: "app",
						private: true,
						workspaces: ["packages/*"],
						dependencies: { a: "1.0.0", provider: "^1.0.0" },
					},
					"packages/a": {
						name: "a",
						version: "1.0.0",
						optionalDependencies: { leaf: tarball },
					},
					"node_modules/provider": {
						name: "provider",
						version: "1.0.0",
						dependencies: { leaf: "^1.0.0" },
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await symlink(
					join(root, "packages/a"),
					join(root, "node_modules/a"),
					"dir",
				);
				await writeFile(
					join(root, "node_modules/.package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						requires: true,
						packages: {
							"node_modules/a": {
								resolved: "packages/a",
								link: true,
							},
							"node_modules/leaf": {
								// npm records name only for an aliased folder.
								...(evidence === "renamed"
									? { name: "other" }
									: {}),
								version:
									evidence === "version" ? "0.9.0" : "1.0.0",
								resolved:
									evidence === "registry"
										? "https://registry.example.test/leaf-1.0.0.tgz"
										: "file:packages/a/vendor/leaf-1.0.0.tgz",
								optional: true,
							},
							"node_modules/provider": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/provider-1.0.0.tgz",
							},
							"packages/a": {
								version: "1.0.0",
								optionalDependencies: { leaf: tarball },
							},
						},
					}),
				);
				const hidden = join(
					root,
					"node_modules/.package-lock.json",
				);
				// npm ignores the file when a package folder is newer than it.
				if (evidence === "changed")
					await utimes(
						join(root, "node_modules/leaf"),
						new Date(),
						new Date(Date.now() + 60_000),
					);
				// A folder in its place cannot be read, whatever the runner's privileges.
				if (evidence === "unreadable") {
					await rm(hidden);
					await mkdir(hidden);
				}
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set([importer]),
					registryStub(),
				);
				const leaf = graph.find(({ name }) => name === "leaf");
				if (evidence === "current")
					expect(leaf).toMatchObject({
						localDirectory: join(root, "node_modules/leaf"),
					});
				else if (importer === "provider")
					expect(leaf).toMatchObject({
						resolved:
							"https://registry.example.test/leaf-1.0.0.tgz",
					});
				else expect(leaf).toBeUndefined();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		"current",
		"other",
		"unrecorded",
		"unrecorded changed",
	] as const)(
		"plans an npm --install-links copy of a workspace member's optional directory (%s)",
		async (recorded) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-install-links-member-"),
				),
			);
			try {
				// Layout written by npm 10.9.0 install --install-links --no-package-lock.
				await writeManifests(root, {
					"": {
						name: "app",
						private: true,
						workspaces: ["packages/*"],
						dependencies: { a: "1.0.0" },
					},
					"packages/a": {
						name: "a",
						version: "1.0.0",
						optionalDependencies: { leaf: "file:./vendor/leaf" },
					},
					"packages/a/vendor/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await symlink(
					join(root, "packages/a"),
					join(root, "node_modules/a"),
					"dir",
				);
				// Without install records, the copy must match the folder's packed files.
				await writeFile(
					join(root, "packages/a/vendor/leaf/index.js"),
					"module.exports = 1;",
				);
				await writeFile(
					join(root, "node_modules/leaf/index.js"),
					recorded === "unrecorded changed"
						? "module.exports = 2;"
						: "module.exports = 1;",
				);
				if (!recorded.startsWith("unrecorded"))
					await writeFile(
						join(root, "node_modules/.package-lock.json"),
						JSON.stringify({
							lockfileVersion: 3,
							requires: true,
							packages: {
								"node_modules/a": {
									resolved: "packages/a",
									link: true,
								},
								// npm records the workspace member's own folder.
								"packages/a": { version: "1.0.0" },
								"node_modules/leaf": {
									version: "1.0.0",
									resolved:
										recorded === "current"
											? "file:packages/a/vendor/leaf"
											: "file:packages/a/vendor/other",
									optional: true,
								},
							},
						}),
					);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["a"]),
					registryStub(),
				);
				const leaf = graph.find(({ name }) => name === "leaf");
				if (recorded === "current" || recorded === "unrecorded")
					expect(leaf).toMatchObject({
						localDirectory: join(root, "node_modules/leaf"),
						optional: true,
					});
				else expect(leaf).toBeUndefined();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ hidden: "old", lock: undefined, planned: false },
		// package-lock.json can predate a --no-package-lock install.
		{ hidden: "new", lock: "old", planned: true },
	] as const)(
		"follows npm's current record of a nested optional tarball (hidden=$hidden, lock=$lock)",
		async ({ hidden, lock, planned }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-nested-recorded-tarball-"),
				),
			);
			try {
				await writeManifests(root, {
					"": {
						name: "app",
						version: "1.0.0",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: { leaf: "file:./new.tgz" },
					},
					"node_modules/carrier/node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await writeFile(
					join(root, "node_modules/.package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						requires: true,
						packages: {
							"node_modules/carrier": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/carrier-1.0.0.tgz",
							},
							"node_modules/carrier/node_modules/leaf": {
								version: "1.0.0",
								resolved: `file:node_modules/carrier/${hidden}.tgz`,
								optional: true,
							},
						},
					}),
				);
				if (lock)
					await writeFile(
						join(root, "package-lock.json"),
						JSON.stringify({
							lockfileVersion: 3,
							packages: {
								"": { name: "app", version: "1.0.0" },
								"node_modules/carrier": {
									version: "1.0.0",
									resolved:
										"https://registry.example.test/carrier-1.0.0.tgz",
								},
								"node_modules/carrier/node_modules/leaf": {
									version: "1.0.0",
									resolved: `file:node_modules/carrier/${lock}.tgz`,
									optional: true,
								},
							},
						}),
					);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				const leaf = graph.find(({ name }) => name === "leaf");
				if (planned)
					expect(leaf).toMatchObject({
						localDirectory: join(
							root,
							"node_modules/carrier/node_modules/leaf",
						),
						optional: true,
					});
				else expect(leaf).toBeUndefined();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		"hidden",
		"package-lock",
		"stale package-lock",
		"removed archive",
	] as const)(
		"resolves an archive-installed package's optional tarball beside its archive (%s)",
		async (record) => {
			const workspace = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-archive-owner-")),
			);
			try {
				// Layout written by npm 10.9.0 for carrier installed from
				// file:../vendor/carrier-1.0.0.tgz with optional file:./leaf-1.0.0.tgz.
				const root = join(workspace, "app");
				await writeManifests(root, {
					"": {
						name: "app",
						version: "1.0.0",
						dependencies: {
							carrier: "file:../vendor/carrier-1.0.0.tgz",
						},
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: {
							leaf: "file:./leaf-1.0.0.tgz",
						},
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				// The archive npm installed carrier from, possibly removed since.
				await mkdir(join(workspace, "vendor"));
				if (record !== "removed archive")
					await writeFile(
						join(workspace, "vendor/carrier-1.0.0.tgz"),
						await packed(join(root, "node_modules/carrier")),
					);
				const packages = {
					"node_modules/carrier": {
						version: "1.0.0",
						resolved: "file:../vendor/carrier-1.0.0.tgz",
						optionalDependencies: {
							leaf: "file:./leaf-1.0.0.tgz",
						},
					},
					"node_modules/leaf": {
						version: "1.0.0",
						resolved: "file:../vendor/leaf-1.0.0.tgz",
						optional: true,
					},
				};
				// The package-lock case checks the public fallback on its own.
				if (
					record !== "package-lock" &&
					record !== "removed archive"
				)
					await writeFile(
						join(root, "node_modules/.package-lock.json"),
						JSON.stringify({
							lockfileVersion: 3,
							requires: true,
							packages,
						}),
					);
				if (record !== "hidden")
					await writeFile(
						join(root, "package-lock.json"),
						JSON.stringify({
							name: "app",
							version: "1.0.0",
							lockfileVersion: 3,
							requires: true,
							packages: {
								"": {
									name: "app",
									version: "1.0.0",
									dependencies: {
										carrier: "file:../vendor/carrier-1.0.0.tgz",
									},
								},
								...packages,
								// An older lock can still name the previous archive.
								...(record === "stale package-lock"
									? {
											"node_modules/carrier": {
												...packages["node_modules/carrier"],
												resolved:
													"file:../vendor/old/carrier-1.0.0.tgz",
											},
										}
									: {}),
							},
						}),
					);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				expect(
					graph.find(({ name }) => name === "leaf"),
				).toMatchObject({
					localDirectory: join(root, "node_modules/leaf"),
					optional: true,
				});
			} finally {
				await rm(workspace, { recursive: true, force: true });
			}
		},
	);

	it.each(["fork", "registry"] as const)(
		"keeps pnpm's hoisted local tarball local when a registry range shares it (%s)",
		async (installed) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-shared-tarball-"),
				),
			);
			try {
				// pnpm 10.34.9 --config.node-linker=hoisted installs only the fork at
				// node_modules/ms, although its lock pins provider to registry ms@2.1.3.
				const fork = "ms@file:../carrier/ms-2.1.3.tgz";
				await writeManifests(root, {
					"": {
						name: "app",
						version: "1.0.0",
						dependencies: {
							carrier: "file:../carrier",
							provider: "file:../provider",
						},
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: { ms: "file:./ms-2.1.3.tgz" },
					},
					"node_modules/provider": {
						name: "provider",
						version: "1.0.0",
						dependencies: { ms: "^2.1.0" },
					},
					"node_modules/ms": { name: "ms", version: "2.1.3" },
				});
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						virtualStoreDir: ".pnpm",
						hoistedLocations: {
							"carrier@file:../carrier": [
								"node_modules/carrier",
							],
							"provider@file:../provider": [
								"node_modules/provider",
							],
							[installed === "fork" ? fork : "ms@2.1.3"]: [
								"node_modules/ms",
							],
						},
					}),
				);
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						snapshots: {
							"carrier@file:../carrier": {
								optionalDependencies: {
									ms: "file:../carrier/ms-2.1.3.tgz",
								},
							},
							"ms@2.1.3": {},
							[fork]: { optional: true },
							"provider@file:../provider": {
								dependencies: { ms: "2.1.3" },
							},
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["provider"]),
					{
						resolve: (name, version) =>
							Promise.resolve({
								name,
								version,
								dist: {
									tarball: `https://registry.example.test/${name}-${version}.tgz`,
								},
							}),
					},
				);
				const ms = graph.find(({ name }) => name === "ms");
				if (installed === "fork")
					expect(ms).toMatchObject({
						localDirectory: join(root, "node_modules/ms"),
					});
				else {
					expect(ms).toMatchObject({
						name: "ms",
						version: "2.1.3",
					});
					expect(ms?.localDirectory).toBeUndefined();
				}
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([true, false])(
		"keeps a root registry range on npm's recorded local copy local (recorded=%s)",
		async (recorded) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-root-range-local-copy-"),
				),
			);
			try {
				// npm 10.9.0 dedupes the root's ms@^2.1.0 onto workspace member a's
				// optional file: fork of ms@2.1.3 in node_modules/ms.
				const resolved = recorded
					? "file:packages/a/vendor/ms-2.1.3.tgz"
					: "https://registry.example.test/ms-2.1.3.tgz";
				await writeManifests(root, {
					"": {
						name: "app",
						private: true,
						workspaces: ["packages/*"],
						dependencies: { ms: "^2.1.0" },
					},
					"packages/a": {
						name: "a",
						version: "1.0.0",
						optionalDependencies: {
							ms: "file:./vendor/ms-2.1.3.tgz",
						},
					},
					"node_modules/ms": { name: "ms", version: "2.1.3" },
				});
				await symlink(
					join(root, "packages/a"),
					join(root, "node_modules/a"),
					"dir",
				);
				await writeFile(
					join(root, "node_modules/.package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						requires: true,
						packages: {
							"node_modules/a": {
								resolved: "packages/a",
								link: true,
							},
							// npm records the workspace member's own folder.
							"packages/a": { version: "1.0.0" },
							"node_modules/ms": { version: "2.1.3", resolved },
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["ms"]),
					registryStub(),
				);
				const ms = graph.find(({ name }) => name === "ms");
				if (recorded)
					expect(ms).toMatchObject({
						localDirectory: join(root, "node_modules/ms"),
					});
				else {
					expect(ms).toMatchObject({
						name: "ms",
						version: "2.1.3",
					});
					expect(ms?.localDirectory).toBeUndefined();
				}
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("reads npm's hidden lockfile row for a scope named @node_modules", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-hidden-lock-scope-")),
		);
		try {
			const name = "@node_modules/tool";
			await writeManifests(root, {
				"": {
					name: "app",
					private: true,
					workspaces: ["packages/*"],
					dependencies: { a: "1.0.0" },
				},
				"packages/a": {
					name: "a",
					version: "1.0.0",
					optionalDependencies: {
						[name]: "file:./vendor/tool.tgz",
					},
				},
				[`node_modules/${name}`]: { name, version: "1.0.0" },
			});
			await symlink(
				join(root, "packages/a"),
				join(root, "node_modules/a"),
				"dir",
			);
			// npm omits name when it matches the slot.
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					requires: true,
					packages: {
						"node_modules/a": {
							resolved: "packages/a",
							link: true,
						},
						// npm records the workspace member's own folder.
						"packages/a": { version: "1.0.0" },
						[`node_modules/${name}`]: {
							version: "1.0.0",
							resolved: "file:packages/a/vendor/tool.tgz",
							optional: true,
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["a"]),
				registryStub(),
			);
			expect(
				graph.find((node) => node.name === name),
			).toMatchObject({
				localDirectory: join(root, "node_modules", name),
				optional: true,
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([true, false])(
		"checks a target that owns a shrinkwrap against the raw request (shrinkwrap=%s)",
		async (shrinkwrap) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-own-shrinkwrap-")),
			);
			try {
				await writeManifests(root, {
					"": {
						name: "app",
						version: "1.0.0",
						dependencies: { carrier: "1.0.0" },
						overrides: { leaf: "2.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						dependencies: { leaf: "1.0.0" },
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				if (shrinkwrap)
					await writeFile(
						join(root, "node_modules/leaf/npm-shrinkwrap.json"),
						JSON.stringify({
							lockfileVersion: 3,
							packages: {
								"": { name: "leaf", version: "1.0.0" },
							},
						}),
					);
				const planning = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					{ resolve: () => Promise.resolve({}) },
				);
				// npm's Edge.satisfiedBy ignores overrides for a shrinkwrapped target.
				if (shrinkwrap)
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({ version: "1.0.0" });
				else await expect(planning).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each(
		(["provider", "carrier"] as const).flatMap((planned) =>
			(
				[
					"matching",
					"different",
					"other contents",
					"empty",
					"absent",
				] as const
			).map((source) => ({ planned, source })),
		),
	)(
		"delivers an unrecorded hoisted copy only from a matching local source ($source, planning $planned)",
		async ({ planned, source }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-unrecorded-local-copy-"),
				),
			);
			try {
				await writeManifests(root, {
					"": {
						dependencies: {
							carrier: "^1.0.0",
							provider: "^1.0.0",
						},
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: {
							leaf: "file:../vendor/leaf.tgz",
						},
					},
					"node_modules/provider": {
						name: "provider",
						version: "1.0.0",
						dependencies: { leaf: "^1.0.0" },
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
					// The tarball's own package, which may differ from the copy.
					fork: {
						name: "leaf",
						version: source === "different" ? "1.1.0" : "1.0.0",
					},
				});
				// The fork and the installed registry copy differ only in their code.
				await writeFile(
					join(root, "node_modules/leaf/index.js"),
					"module.exports = 'registry';",
				);
				await writeFile(
					join(root, "fork/index.js"),
					source === "other contents"
						? "module.exports = 'fork';"
						: "module.exports = 'registry';",
				);
				// No npm or pnpm install record describes node_modules/leaf.
				const tarball = join(
					root,
					"node_modules/vendor/leaf.tgz",
				);
				if (source !== "absent") {
					await mkdir(join(root, "node_modules/vendor"));
					await writeFile(
						tarball,
						source === "empty"
							? ""
							: await packed(join(root, "fork")),
					);
				}
				// carrier declares the tarball; Node finds the hoisted copy from it.
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set([planned]),
					registryStub(),
				);
				const leaf = graph.find(({ name }) => name === "leaf");
				if (source === "matching")
					expect(leaf).toMatchObject({
						localDirectory: join(root, "node_modules/leaf"),
					});
				// Another copy is not carrier's optional archive.
				else if (planned === "carrier")
					expect(leaf).toBeUndefined();
				else
					expect(leaf).toMatchObject({
						resolved:
							"https://registry.example.test/leaf-1.0.0.tgz",
					});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each(["package", "path"] as const)(
		"checks a workspace link a local package loads by %s",
		async (load) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-workspace-link-")),
			);
			try {
				const local = join(root, "packages/apps/local");
				const dep = join(root, "packages/dep");
				for (const [name, directory, code] of [
					[
						"local",
						local,
						load === "package"
							? "import 'dep';"
							: "import '../../../node_modules/dep/index.mjs';",
					],
					["dep", dep, "export default 42;"],
				] as const) {
					await mkdir(directory, { recursive: true });
					await writeFile(
						join(directory, "package.json"),
						JSON.stringify({
							name,
							version: "1.0.0",
							exports: "./index.mjs",
						}),
					);
					await writeFile(join(directory, "index.mjs"), code);
				}
				// npm links file: folders and workspaces from the root node_modules.
				await mkdir(join(root, "node_modules"));
				await symlink(
					local,
					join(root, "node_modules/local"),
					"dir",
				);
				await symlink(
					dep,
					join(root, "node_modules/dep"),
					"dir",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.mjs", contents: "import 'local';" }],
					pathToFileURL(`${output}/`),
				);
				const planning = planLocalArchives(
					[
						{
							name: "local",
							version: "1.0.0",
							location: "node_modules/local",
							localDirectory: local,
						},
						{
							name: "dep",
							version: "1.0.0",
							location: "node_modules/dep",
							localDirectory: dep,
						},
					],
					trace,
				);
				// A load by name finds the emitted root slot; a path through the
				// link outside the package does not survive packing.
				if (load === "package")
					await expect(planning).resolves.toBeDefined();
				else
					await expect(planning).rejects.toThrow(
						/where that load cannot reach it/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		["current", false],
		["stale", false],
		["current", true],
	] as const)(
		"follows pnpm's global virtual store for an optional file: edge (owner: %s, nested app sharing the store: %s)",
		async (owner, nested) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-global-store-"),
				),
			);
			try {
				// The layout and lockfile of a real pnpm 10.34.9 install with
				// enable-global-virtual-store=true: store folders are graph hashes.
				const links = join(root, "store/v10/links/@");
				const carrier = join(
					links,
					"carrier/1.0.0/6d100993c412857c13a49101340455b6cc5c52d80a7424ad04dc3b8c51f2ac8a/node_modules",
				);
				const leaf = join(
					links,
					"leaf/1.0.0/10fa07df5aa333039a3f25b3d64e8543942f9433091e975770747029c3c59b00/node_modules",
				);
				const declared = {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "file:../leaf-1.0.0.tgz",
					},
				};
				await writeManifests(root, {
					"": { dependencies: { carrier: "file:./carrier" } },
					carrier: declared,
					leaf: { name: "leaf", version: "1.0.0" },
				});
				await writeFile(
					join(root, "leaf-1.0.0.tgz"),
					await packed(join(root, "leaf")),
				);
				await mkdir(join(carrier, "carrier"), {
					recursive: true,
				});
				// The installed owner may declare another archive than pnpm locked.
				await writeFile(
					join(carrier, "carrier/package.json"),
					JSON.stringify(
						owner === "current"
							? declared
							: {
									...declared,
									optionalDependencies: {
										leaf: "file:./new.tgz",
									},
								},
					),
				);
				await mkdir(join(leaf, "leaf"), { recursive: true });
				await writeFile(
					join(leaf, "leaf/package.json"),
					JSON.stringify({ name: "leaf", version: "1.0.0" }),
				);
				await symlink(
					join(leaf, "leaf"),
					join(carrier, "leaf"),
					"dir",
				);
				await mkdir(join(root, "node_modules/.pnpm"), {
					recursive: true,
				});
				await symlink(
					join(carrier, "carrier"),
					join(root, "node_modules/carrier"),
					"dir",
				);
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "isolated",
						virtualStoreDir: "../store/v10/links",
						virtualStoreDirMaxLength: 120,
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					[
						"lockfileVersion: '9.0'",
						"importers:",
						"  .:",
						"    dependencies:",
						"      carrier:",
						"        specifier: file:./carrier",
						"        version: file:carrier",
						"packages:",
						"  carrier@file:carrier:",
						"    resolution: {directory: carrier, type: directory}",
						"  leaf@file:leaf-1.0.0.tgz:",
						"    resolution: {tarball: file:leaf-1.0.0.tgz}",
						"    version: 1.0.0",
						"snapshots:",
						"  carrier@file:carrier:",
						"    optionalDependencies:",
						"      leaf: file:leaf-1.0.0.tgz",
						"  leaf@file:leaf-1.0.0.tgz:",
						"    optional: true",
						"",
					].join("\n"),
				);
				// A nested app links its own packages from the same store; only the
				// outer project's lockfile records carrier.
				if (nested) {
					await writeManifests(root, {
						app: { name: "app", version: "1.0.0" },
					});
					await mkdir(join(root, "app/node_modules/.pnpm"), {
						recursive: true,
					});
					await writeFile(
						join(root, "app/node_modules/.modules.yaml"),
						JSON.stringify({
							nodeLinker: "isolated",
							virtualStoreDir: "../../store/v10/links",
							virtualStoreDirMaxLength: 120,
						}),
					);
					await writeFile(
						join(root, "app/node_modules/.pnpm/lock.yaml"),
						[
							"lockfileVersion: '9.0'",
							"importers:",
							"  .: {}",
							"",
						].join("\n"),
					);
				}
				const graph = await resolveWithLocalSources(
					pathToFileURL(nested ? `${root}/app/` : `${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				expect(graph.some(({ name }) => name === "leaf")).toBe(
					owner === "current",
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each(["valid", "missing package"] as const)(
		"reads npm's hidden lockfile only while npm would (%s)",
		async (state) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-hidden-lock-validity-"),
				),
			);
			try {
				await writeManifests(root, {
					"": { name: "app", dependencies: { ms: "2.1.3" } },
					"node_modules/ms": { name: "ms", version: "2.1.3" },
				});
				const before = new Date(Date.now() - 60_000);
				await utimes(
					join(root, "node_modules/ms"),
					before,
					before,
				);
				// npm discards the whole hidden lockfile when a listed folder is gone.
				await writeFile(
					join(root, "node_modules/.package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"node_modules/ms": {
								version: "2.1.3",
								resolved: "file:../ms-2.1.3.tgz",
							},
							...(state === "missing package"
								? {
										"node_modules/gone": {
											version: "1.0.0",
											resolved:
												"https://registry.example.test/gone-1.0.0.tgz",
										},
									}
								: {}),
						},
					}),
				);
				const ms = (
					await resolveWithLocalSources(
						pathToFileURL(`${root}/`),
						new Set(["ms"]),
						registryStub(),
					)
				).find(({ name }) => name === "ms");
				if (state === "valid")
					expect(ms).toMatchObject({
						localDirectory: join(root, "node_modules/ms"),
					});
				else
					expect(ms).toMatchObject({
						resolved:
							"https://registry.example.test/ms-2.1.3.tgz",
					});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each(["fork", "registry"] as const)(
		"checks an older file: row against its archive before taking the copy as local (installed %s)",
		async (installed) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-contradicted-row-"),
				),
			);
			try {
				await writeManifests(root, {
					"": { name: "app", dependencies: { ms: "2.1.3" } },
					"node_modules/ms": { name: "ms", version: "2.1.3" },
					"fork/source": { name: "ms", version: "2.1.3" },
				});
				await writeFile(
					join(root, "fork/source/index.js"),
					"module.exports = 'fork';",
				);
				await writeFile(
					join(root, "node_modules/ms/index.js"),
					`module.exports = '${installed}';`,
				);
				await writeFile(
					join(root, "fork/ms-2.1.3.tgz"),
					await packed(join(root, "fork/source")),
				);
				// No hidden lockfile; package-lock.json names the fork.
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "app" },
							"node_modules/ms": {
								version: "2.1.3",
								resolved: "file:fork/ms-2.1.3.tgz",
							},
						},
					}),
				);
				const ms = (
					await resolveWithLocalSources(
						pathToFileURL(`${root}/`),
						new Set(["ms"]),
						registryStub(),
					)
				).find(({ name }) => name === "ms");
				if (installed === "fork")
					expect(ms).toMatchObject({
						localDirectory: join(root, "node_modules/ms"),
					});
				else
					expect(ms).toMatchObject({
						resolved:
							"https://registry.example.test/ms-2.1.3.tgz",
					});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{
			recorded: "sha512-aW5zdGFsbGVk",
			served: undefined,
			integrity: "sha512-aW5zdGFsbGVk",
		},
		{
			recorded: "sha512-aW5zdGFsbGVk",
			served: "sha512-aW5zdGFsbGVk",
			integrity: "sha512-aW5zdGFsbGVk",
		},
		{
			recorded: "sha512-aW5zdGFsbGVk",
			served: "sha512-b3RoZXI=",
			integrity: undefined,
		},
		// No shared algorithm: npm verifies the tarball against the pin.
		{
			recorded: "sha1-aW5zdGFsbGVk",
			served: "sha512-b3RoZXI=",
			integrity: "sha1-aW5zdGFsbGVk",
		},
	])(
		"keeps the installed digest of a hidden registry row without its URL (registry serves $served)",
		async ({ recorded, served, integrity }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-omitted-resolved-digest-"),
				),
			);
			try {
				await writeManifests(root, {
					"": { name: "app", dependencies: { ms: "2.1.3" } },
					"node_modules/ms": { name: "ms", version: "2.1.3" },
				});
				const before = new Date(Date.now() - 60_000);
				await utimes(
					join(root, "node_modules/ms"),
					before,
					before,
				);
				await writeFile(
					join(root, "node_modules/.package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"node_modules/ms": {
								version: "2.1.3",
								integrity: recorded,
							},
						},
					}),
				);
				const planning = resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["ms"]),
					{
						resolve: (name, version) =>
							Promise.resolve({
								name,
								version,
								resolved: `https://registry.example.test/${name}-${version}.tgz`,
								...(served ? { integrity: served } : {}),
							}),
					},
				);
				if (integrity)
					expect(
						(await planning).find(({ name }) => name === "ms"),
					).toMatchObject({ integrity });
				else
					await expect(planning).rejects.toThrow(
						/other contents/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps an installed manifest's libc string beside a hidden row without it", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-libc-string-")),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { ms: "2.1.3" } },
				"node_modules/ms": {
					name: "ms",
					version: "2.1.3",
					libc: "musl",
				},
			});
			const before = new Date(Date.now() - 60_000);
			await utimes(
				join(root, "node_modules/ms"),
				before,
				before,
			);
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/ms": {
							version: "2.1.3",
							resolved:
								"https://registry.example.test/ms-2.1.3.tgz",
							integrity: "sha512-aW5zdGFsbGVk",
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["ms"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "ms"),
			).toMatchObject({
				libc: ["musl"],
			});
			expect(formatNpmLockfile(graph)).toContain('"musl"');
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("takes a current hidden registry row without its URL over an older file: row", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-omitted-resolved-")),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { ms: "2.1.3" } },
				"node_modules/ms": { name: "ms", version: "2.1.3" },
			});
			// package-lock.json still names an earlier fork at the same version.
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app" },
						"node_modules/ms": {
							version: "2.1.3",
							resolved: "file:fork/ms-2.1.3.tgz",
						},
					},
				}),
			);
			const before = new Date(Date.now() - 60_000);
			await utimes(
				join(root, "node_modules/ms"),
				before,
				before,
			);
			// npm 10.9.0 with omit-lockfile-registry-resolved writes no URL.
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/ms": {
							version: "2.1.3",
							integrity: "sha512-registry",
						},
					},
				}),
			);
			const ms = (
				await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["ms"]),
					registryStub(),
				)
			).find(({ name }) => name === "ms");
			expect(ms).toMatchObject({
				resolved: "https://registry.example.test/ms-2.1.3.tgz",
			});
			expect(ms).not.toHaveProperty("localDirectory");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not take an extraneous hidden row without an origin as registry code", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-extraneous-row-")),
		);
		try {
			await writeManifests(root, {
				"": {
					dependencies: {
						carrier: "^1.0.0",
						provider: "^1.0.0",
					},
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "file:../../vendor/leaf.tgz",
					},
				},
				"node_modules/provider": {
					name: "provider",
					version: "1.0.0",
					dependencies: { leaf: "^1.0.0" },
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
				fork: { name: "leaf", version: "1.0.0" },
			});
			await mkdir(join(root, "vendor"));
			await writeFile(
				join(root, "vendor/leaf.tgz"),
				await packed(join(root, "fork")),
			);
			const before = new Date(Date.now() - 60_000);
			for (const folder of ["carrier", "provider", "leaf", ""])
				await utimes(
					join(root, "node_modules", folder),
					before,
					before,
				);
			// npm records an extraneous folder with neither resolved nor integrity.
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/carrier": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/carrier-1.0.0.tgz",
						},
						"node_modules/provider": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/provider-1.0.0.tgz",
						},
						"node_modules/leaf": {
							version: "1.0.0",
							extraneous: true,
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["provider"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: join(root, "node_modules/leaf"),
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["new.tgz", "old.tgz"])(
		"checks an installed owner's required local child against npm's record of %s",
		async (archive) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-required-local-record-"),
				),
			);
			try {
				const leaf = "node_modules/carrier/node_modules/leaf";
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						dependencies: { leaf: "file:./new.tgz" },
					},
					[leaf]: { name: "leaf", version: "1.0.0" },
				});
				const before = new Date(Date.now() - 60_000);
				for (const folder of [
					"node_modules",
					"node_modules/carrier",
					"node_modules/carrier/node_modules",
					leaf,
				])
					await utimes(join(root, folder), before, before);
				// npm installed leaf from carrier's previous archive request.
				await writeFile(
					join(root, "node_modules/.package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"node_modules/carrier": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/carrier-1.0.0.tgz",
								dependencies: { leaf: "file:./new.tgz" },
							},
							[leaf]: {
								version: "1.0.0",
								resolved: `file:node_modules/carrier/${archive}`,
							},
						},
					}),
				);
				const planning = resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				if (archive === "new.tgz")
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({ localDirectory: join(root, leaf) });
				else await expect(planning).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each(["fork", "registry"] as const)(
		"keeps an optional file: edge's slot only when its archive holds the copy (installed %s)",
		async (installed) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-optional-row-archive-"),
				),
			);
			try {
				const leaf = "node_modules/carrier/node_modules/leaf";
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: {
							leaf: "file:../../fork/leaf-1.0.0.tgz",
						},
					},
					[leaf]: { name: "leaf", version: "1.0.0" },
					"fork/source": { name: "leaf", version: "1.0.0" },
				});
				await writeFile(
					join(root, "fork/source/index.js"),
					"module.exports = 'fork';",
				);
				await writeFile(
					join(root, leaf, "index.js"),
					`module.exports = '${installed}';`,
				);
				await writeFile(
					join(root, "fork/leaf-1.0.0.tgz"),
					await packed(join(root, "fork/source")),
				);
				// No hidden lockfile; package-lock.json still names the fork.
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "app" },
							"node_modules/carrier": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/carrier-1.0.0.tgz",
								optionalDependencies: {
									leaf: "file:../../fork/leaf-1.0.0.tgz",
								},
							},
							[leaf]: {
								version: "1.0.0",
								resolved: "file:fork/leaf-1.0.0.tgz",
								optional: true,
							},
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				const planned = graph.find(
					({ name }) => name === "leaf",
				);
				if (installed === "fork")
					expect(planned).toMatchObject({
						localDirectory: join(root, leaf),
					});
				else expect(planned).toBeUndefined();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each(["recorded", "uppercase", "other"] as const)(
		"checks an installed owner's required Git child against npm's record (%s commit)",
		async (requested) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-required-git-record-"),
				),
			);
			try {
				const recorded = "a".repeat(40);
				// A full object ID names the same commit in either hex case.
				const commit =
					requested === "other"
						? "b".repeat(40)
						: requested === "uppercase"
							? recorded.toUpperCase()
							: recorded;
				const leaf = "node_modules/carrier/node_modules/leaf";
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						dependencies: {
							leaf: `github:owner/leaf#${commit}`,
						},
					},
					[leaf]: { name: "leaf", version: "1.0.0" },
				});
				const before = new Date(Date.now() - 60_000);
				for (const folder of [
					"node_modules",
					"node_modules/carrier",
					"node_modules/carrier/node_modules",
					leaf,
				])
					await utimes(join(root, folder), before, before);
				await writeFile(
					join(root, "node_modules/.package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"node_modules/carrier": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/carrier-1.0.0.tgz",
							},
							[leaf]: {
								version: "1.0.0",
								resolved: `git+ssh://git@github.com/owner/leaf.git#${recorded}`,
							},
						},
					}),
				);
				const planning = resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				if (requested !== "other")
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({
						version: "1.0.0",
						localDirectory: join(root, leaf),
					});
				else await expect(planning).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps a registry pin when an optional file: folder is absent", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-absent-optional-folder-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					dependencies: {
						carrier: "^1.0.0",
						provider: "^1.0.0",
					},
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "file:../../vendor/leaf",
					},
				},
				"node_modules/provider": {
					name: "provider",
					version: "1.0.0",
					dependencies: { leaf: "^1.0.0" },
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			// libnpmpack reports the missing folder as ENOENT: no evidence.
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["provider"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				resolved: "https://registry.example.test/leaf-1.0.0.tgz",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		"archive",
		"registry",
		"registry beside a stale owner row",
	] as const)(
		"checks an installed owner's required archive child without npm's record (installed %s)",
		async (installed) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-required-archive-"),
				),
			);
			try {
				const leaf = "node_modules/carrier/node_modules/leaf";
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						dependencies: { leaf: "file:./new.tgz" },
					},
					[leaf]: { name: "leaf", version: "1.0.0" },
					source: { name: "leaf", version: "1.0.0" },
				});
				await writeFile(
					join(root, "source/index.js"),
					"module.exports = 'archive';",
				);
				await writeFile(
					join(root, leaf, "index.js"),
					`module.exports = '${installed === "archive" ? "archive" : "registry"}';`,
				);
				await writeFile(
					join(root, "node_modules/carrier/new.tgz"),
					await packed(join(root, "source")),
				);
				// An older lock names a removed archive for carrier: its base has no
				// evidence, and the existing new.tgz beside the copy still decides.
				if (installed === "registry beside a stale owner row")
					await writeFile(
						join(root, "package-lock.json"),
						JSON.stringify({
							lockfileVersion: 3,
							packages: {
								"": { name: "app" },
								"node_modules/carrier": {
									version: "1.0.0",
									resolved: "file:old/carrier-1.0.0.tgz",
								},
							},
						}),
					);
				// No hidden lockfile records how leaf was installed.
				const planning = resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				if (installed === "archive")
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({ localDirectory: join(root, leaf) });
				else await expect(planning).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("plans registry dependencies beside unreadable pnpm metadata", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-malformed-modules-yaml-"),
			),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { ms: "2.1.3" } },
				"node_modules/ms": { name: "ms", version: "2.1.3" },
			});
			// A truncated .modules.yaml still marks pnpm but names no store.
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				"nodeLinker: [isolated\n",
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["ms"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "ms"),
			).toMatchObject({
				resolved: "https://registry.example.test/ms-2.1.3.tgz",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.skipIf(windows)(
		"does not wait on a pipe at npm's hidden lockfile path",
		async () => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-hidden-lock-pipe-"),
				),
			);
			const pipe = join(root, "node_modules/.package-lock.json");
			try {
				await writeManifests(root, {
					"node_modules/ms": { name: "ms", version: "2.1.3" },
				});
				// A pipe with no writer where npm writes its hidden lockfile.
				await promisify(execFile)("mkfifo", [pipe]);
				await expect(
					withoutWaitingOn(pipe, () =>
						createNpmOriginReader()(
							join(root, "node_modules/ms"),
							{
								name: "ms",
								version: "2.1.3",
							},
						),
					),
				).resolves.toBeUndefined();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it.skipIf(windows).each([".pnpm/lock.yaml", ".modules.yaml"])(
		"does not wait on a pipe at pnpm's %s",
		async (file) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-metadata-pipe-"),
				),
			);
			const pipe = join(root, "node_modules", file);
			try {
				await mkdir(join(root, "node_modules/.pnpm"), {
					recursive: true,
				});
				if (file !== ".modules.yaml")
					await writeFile(
						join(root, "node_modules/.modules.yaml"),
						JSON.stringify({ nodeLinker: "isolated" }),
					);
				// A pipe with no writer where pnpm writes its metadata.
				await promisify(execFile)("mkfifo", [pipe]);
				await expect(
					withoutWaitingOn(pipe, () =>
						readPnpmLocalBindings(join(root, "node_modules")),
					),
				).resolves.toBeTypeOf("function");
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it.skipIf(windows)(
		"does not wait on a pipe manifest while walking pnpm's global store",
		async () => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-global-pipe-"),
				),
			);
			const other = join(
				root,
				"store/v10/links/@/other/1.0.0/hash/node_modules/other",
			);
			const pipe = join(other, "package.json");
			try {
				await mkdir(other, { recursive: true });
				// An unrelated slot's manifest is a pipe with no writer.
				await promisify(execFile)("mkfifo", [pipe]);
				await mkdir(join(root, "node_modules/.pnpm"), {
					recursive: true,
				});
				await symlink(
					other,
					join(root, "node_modules/other"),
					"dir",
				);
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "isolated",
						virtualStoreDir: "../store/v10/links",
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						importers: {
							".": {
								dependencies: {
									other: {
										specifier: "1.0.0",
										version: "1.0.0",
									},
								},
							},
						},
						snapshots: { "other@1.0.0": {} },
					}),
				);
				await expect(
					withoutWaitingOn(pipe, () =>
						readPnpmLocalBindings(join(root, "node_modules")),
					),
				).resolves.toBeTypeOf("function");
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it.skipIf(windows)(
		"does not read a pipe where package-lock.json names an archive",
		async () => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-lock-archive-pipe-"),
				),
			);
			try {
				await writeManifests(root, {
					"": { name: "app", dependencies: { ms: "2.1.3" } },
					"node_modules/ms": { name: "ms", version: "2.1.3" },
				});
				await mkdir(join(root, "fork"));
				// A pipe with no writer at the archive's path.
				await promisify(execFile)("mkfifo", [
					join(root, "fork/ms-2.1.3.tgz"),
				]);
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "app" },
							"node_modules/ms": {
								version: "2.1.3",
								resolved: "file:fork/ms-2.1.3.tgz",
								// A digest recorded for a regular archive checks nothing here.
								integrity: "sha512-aW5zdGFsbGVk",
							},
						},
					}),
				);
				const graph = await withoutWaitingOn(
					join(root, "fork/ms-2.1.3.tgz"),
					() =>
						resolveWithLocalSources(
							pathToFileURL(`${root}/`),
							new Set(["ms"]),
							registryStub(),
						),
				);
				expect(
					graph.find(({ name }) => name === "ms"),
				).toMatchObject({
					resolved: "https://registry.example.test/ms-2.1.3.tgz",
				});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
		20_000,
	);

	// On Windows chmod leaves a folder traversable.
	it.skipIf(windows)(
		"plans beside an unused package whose index it cannot reach",
		async () => {
			// Root traverses every folder; the case needs an ordinary user.
			if (process.getuid?.() === 0) return;
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-unreachable-index-"),
				),
			);
			const locked = join(root, "locked");
			try {
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { ms: "2.1.3" },
						devDependencies: { tool: "1.0.0" },
					},
					"node_modules/ms": { name: "ms", version: "2.1.3" },
				});
				// tool has no manifest, and its index leads into a folder the
				// build user cannot traverse.
				await mkdir(join(root, "node_modules/tool"));
				await mkdir(locked);
				await writeFile(join(locked, "index.js"), "");
				await symlink(
					"../../locked/index.js",
					join(root, "node_modules/tool/index.js"),
				);
				await chmod(locked, 0o000);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["ms"]),
					registryStub(),
				);
				expect(
					graph.find(({ name }) => name === "ms"),
				).toMatchObject({ version: "2.1.3" });
			} finally {
				await chmod(locked, 0o700).catch(() => {});
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	// On Windows chmod leaves a file readable.
	it.skipIf(windows)(
		"plans registry dependencies beside a pnpm marker it cannot read",
		async () => {
			// Root reads every file; the unreadable case needs an ordinary user.
			if (process.getuid?.() === 0) return;
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-unreadable-modules-yaml-"),
				),
			);
			try {
				await writeManifests(root, {
					"": { name: "app", dependencies: { ms: "2.1.3" } },
					"node_modules/ms": { name: "ms", version: "2.1.3" },
				});
				const marker = join(root, "node_modules/.modules.yaml");
				await writeFile(marker, "layoutVersion: 5\n");
				await chmod(marker, 0o000);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["ms"]),
					registryStub(),
				);
				expect(
					graph.find(({ name }) => name === "ms"),
				).toMatchObject({
					resolved: "https://registry.example.test/ms-2.1.3.tgz",
				});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("reads pnpm bindings beside a non-string virtualStoreDir", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-invalid-virtual-store-"),
			),
		);
		try {
			await mkdir(join(root, "node_modules"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				"virtualStoreDir: false\n",
			);
			await expect(
				readPnpmLocalBindings(join(root, "node_modules")),
			).resolves.toBeTypeOf("function");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps an installed copy that a loose range such as 01.x accepts", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-loose-installed-range-"),
			),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { widget: "01.x" },
				},
				"node_modules/widget": {
					name: "widget",
					version: "1.2.3",
				},
			});
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				{
					resolve: (name, range) =>
						name === "widget" && range !== "1.2.3"
							? Promise.reject(
									new Error(
										`must keep installed widget, not ${range}`,
									),
								)
							: registryStub().resolve(name, range),
				},
			);
			expect(
				graph.find(({ name }) => name === "widget"),
			).toMatchObject({
				version: "1.2.3",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([false, true])(
		"does not take a directory row's unchecked digest as proof of a replaced copy (digest: %s)",
		async (withDigest) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-directory-row-digest-"),
				),
			);
			try {
				await writeManifests(root, {
					"": { name: "app", dependencies: { ms: "2.1.3" } },
					"node_modules/ms": { name: "ms", version: "2.1.3" },
					"fork/source": { name: "ms", version: "2.1.3" },
				});
				await writeFile(
					join(root, "fork/source/index.js"),
					"module.exports = 'fork';",
				);
				// A same-version registry copy replaced npm's --install-links copy.
				await writeFile(
					join(root, "node_modules/ms/index.js"),
					"module.exports = 'registry';",
				);
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "app" },
							"node_modules/ms": {
								version: "2.1.3",
								resolved: "file:fork/source",
								// npm 10.9.0 writes no digest here; a folder cannot be checked
								// against one.
								...(withDigest
									? { integrity: "sha512-unchecked" }
									: {}),
							},
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["ms"]),
					registryStub(),
				);
				const ms = graph.find(({ name }) => name === "ms");
				expect(ms?.localDirectory).toBeUndefined();
				expect(ms).toMatchObject({
					resolved: "https://registry.example.test/ms-2.1.3.tgz",
				});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([true, false])(
		"keeps a local row whose archive was rebuilt since npm recorded its digest (readable digest: %s)",
		async (readable) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-rebuilt-archive-")),
			);
			try {
				await writeManifests(root, {
					"": { name: "app", dependencies: { ms: "2.1.3" } },
					"node_modules/ms": { name: "ms", version: "2.1.3" },
					"fork/source": { name: "ms", version: "2.1.3" },
				});
				await writeFile(
					join(root, "fork/source/index.js"),
					"module.exports = 'fork';",
				);
				await writeFile(
					join(root, "node_modules/ms/index.js"),
					"module.exports = 'fork';",
				);
				// npm installed this archive and recorded its digest.
				const installed = await packed(
					join(root, "fork/source"),
				);
				// An unreadable digest checks nothing: the bytes decide.
				const integrity = readable
					? `sha512-${createHash("sha512").update(installed).digest("base64")}`
					: "garbage";
				// The developer rebuilt the archive at the same path afterwards.
				await writeFile(
					join(root, "fork/source/index.js"),
					"module.exports = 'rebuilt';",
				);
				await writeFile(
					join(root, "fork/ms-2.1.3.tgz"),
					await packed(join(root, "fork/source")),
				);
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "app" },
							"node_modules/ms": {
								version: "2.1.3",
								resolved: "file:fork/ms-2.1.3.tgz",
								integrity,
							},
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["ms"]),
					registryStub(),
				);
				const ms = graph.find(({ name }) => name === "ms");
				if (readable)
					expect(ms).toMatchObject({
						localDirectory: join(root, "node_modules/ms"),
					});
				else expect(ms?.localDirectory).toBeUndefined();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("matches an optional request that reaches the recorded archive through a link", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-optional-archive-alias-"),
			),
		);
		try {
			const leaf = "node_modules/carrier/node_modules/leaf";
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "file:../../vendor/alias.tgz",
					},
				},
				[leaf]: { name: "leaf", version: "1.0.0" },
			});
			await mkdir(join(root, "vendor"));
			await writeFile(join(root, "vendor/leaf.tgz"), "archive");
			await symlink(
				join(root, "vendor/leaf.tgz"),
				join(root, "vendor/alias.tgz"),
			);
			const before = new Date(Date.now() - 60_000);
			for (const folder of [
				"node_modules",
				"node_modules/carrier",
				"node_modules/carrier/node_modules",
				leaf,
			])
				await utimes(join(root, folder), before, before);
			// npm recorded the archive by the path it resolved.
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/carrier": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/carrier-1.0.0.tgz",
						},
						[leaf]: {
							version: "1.0.0",
							resolved: "file:vendor/leaf.tgz",
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: join(root, leaf),
				optional: true,
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("compares an optional archive's contents past an older registry row", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-optional-older-registry-row-"),
			),
		);
		try {
			const leaf = "node_modules/carrier/node_modules/leaf";
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "file:../../vendor/leaf.tgz",
					},
				},
				[leaf]: { name: "leaf", version: "1.0.0" },
				fork: { name: "leaf", version: "1.0.0" },
			});
			await mkdir(join(root, "vendor"));
			await writeFile(
				join(root, "vendor/leaf.tgz"),
				await packed(join(root, "fork")),
			);
			// No hidden lockfile; package-lock.json still names a registry copy.
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app" },
						"node_modules/carrier": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/carrier-1.0.0.tgz",
						},
						[leaf]: {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/leaf-1.0.0.tgz",
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: join(root, leaf),
				optional: true,
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["2.0.0", "1.0.0"])(
		"checks a Git semver: range against the installed manifest version %s like npm",
		async (installedVersion) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-git-semver-range-"),
				),
			);
			try {
				const leaf = "node_modules/carrier/node_modules/leaf";
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						dependencies: {
							leaf: "github:owner/leaf#semver:^2",
						},
					},
					// npm's dep-valid reads the installed manifest's version.
					[leaf]: { name: "leaf", version: installedVersion },
				});
				const before = new Date(Date.now() - 60_000);
				for (const folder of [
					"node_modules",
					"node_modules/carrier",
					"node_modules/carrier/node_modules",
					leaf,
				])
					await utimes(join(root, folder), before, before);
				await writeFile(
					join(root, "node_modules/.package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"node_modules/carrier": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/carrier-1.0.0.tgz",
							},
							[leaf]: {
								version: installedVersion,
								resolved: `git+ssh://git@github.com/owner/leaf.git#${"c".repeat(40)}`,
							},
						},
					}),
				);
				const planning = resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				if (installedVersion === "2.0.0")
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({ localDirectory: join(root, leaf) });
				else await expect(planning).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps the archive base of an owner whose archive was rebuilt since npm recorded it", async () => {
		const workspace = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-rebuilt-owner-archive-"),
			),
		);
		try {
			const root = join(workspace, "app");
			await writeManifests(root, {
				"": {
					name: "app",
					version: "1.0.0",
					dependencies: {
						carrier: "file:../vendor/carrier-1.0.0.tgz",
					},
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "file:./leaf-1.0.0.tgz",
					},
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			// npm installed carrier from this archive and recorded its digest.
			await mkdir(join(workspace, "vendor"));
			const installed = await packed(
				join(root, "node_modules/carrier"),
			);
			const integrity = `sha512-${createHash("sha512").update(installed).digest("base64")}`;
			// The developer rebuilt the archive afterwards.
			await writeManifests(workspace, {
				rebuilt: {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "file:./leaf-1.0.0.tgz",
					},
					description: "rebuilt",
				},
			});
			await writeFile(
				join(workspace, "vendor/carrier-1.0.0.tgz"),
				await packed(join(workspace, "rebuilt")),
			);
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					name: "app",
					version: "1.0.0",
					lockfileVersion: 3,
					packages: {
						"": {
							name: "app",
							version: "1.0.0",
							dependencies: {
								carrier: "file:../vendor/carrier-1.0.0.tgz",
							},
						},
						"node_modules/carrier": {
							version: "1.0.0",
							resolved: "file:../vendor/carrier-1.0.0.tgz",
							integrity,
							optionalDependencies: {
								leaf: "file:./leaf-1.0.0.tgz",
							},
						},
						"node_modules/leaf": {
							version: "1.0.0",
							resolved: "file:../vendor/leaf-1.0.0.tgz",
							optional: true,
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: join(root, "node_modules/leaf"),
				optional: true,
			});
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	});

	it("pins a linked registry copy from its target's current row", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-linked-registry-pin-"),
			),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { x: "1.0.0" } },
				"node_modules/x": {
					name: "x",
					version: "1.0.0",
					dependencies: { ms: "^2.1.0" },
				},
				"node_modules/ms": { name: "ms", version: "2.1.3" },
			});
			await mkdir(join(root, "node_modules/x/node_modules"));
			await symlink(
				join(root, "node_modules/ms"),
				join(root, "node_modules/x/node_modules/ms"),
				"dir",
			);
			const before = new Date(Date.now() - 60_000);
			for (const folder of [
				"node_modules",
				"node_modules/x",
				"node_modules/x/node_modules",
				"node_modules/ms",
			])
				await utimes(join(root, folder), before, before);
			// npm recorded the link without a version; its target names the mirror.
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/x": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/x-1.0.0.tgz",
						},
						"node_modules/x/node_modules/ms": {
							resolved: "node_modules/ms",
							link: true,
						},
						"node_modules/ms": {
							version: "2.1.3",
							resolved:
								"https://mirror.example.test/ms-2.1.3.tgz",
							integrity: "sha512-mirror",
						},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["x"]),
				{
					resolve: (name, range) =>
						name === "ms"
							? Promise.reject(
									new Error("the configured registry has no ms"),
								)
							: registryStub().resolve(name, range),
				},
			);
			expect(
				graph.find(({ name }) => name === "ms"),
			).toMatchObject({
				resolved: "https://mirror.example.test/ms-2.1.3.tgz",
				integrity: "sha512-mirror",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("falls back to the registry when npm's current digest is unreadable", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-invalid-current-digest-"),
			),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { ms: "2.1.3" } },
				"node_modules/ms": { name: "ms", version: "2.1.3" },
			});
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app" },
						"node_modules/ms": {
							version: "2.1.3",
							resolved:
								"https://mirror.example.test/ms-2.1.3.tgz",
							integrity: "sha512-aW5zdGFsbGVk",
						},
					},
				}),
			);
			const before = new Date(Date.now() - 60_000);
			await utimes(
				join(root, "node_modules/ms"),
				before,
				before,
			);
			// ssri cannot parse this digest, so it confirms no public row.
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/ms": {
							version: "2.1.3",
							integrity: "garbage",
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["ms"]),
				registryStub(),
			);
			const ms = graph.find(({ name }) => name === "ms");
			expect(ms).toMatchObject({
				resolved: "https://registry.example.test/ms-2.1.3.tgz",
			});
			expect(ms?.integrity).not.toBe("garbage");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("takes the tarball URL from a public row that the current digest confirms", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-confirmed-public-url-"),
			),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { ms: "2.1.3" } },
				"node_modules/ms": { name: "ms", version: "2.1.3" },
			});
			const integrity = "sha512-aW5zdGFsbGVk";
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app" },
						"node_modules/ms": {
							version: "2.1.3",
							resolved:
								"https://mirror.example.test/ms-2.1.3.tgz",
							integrity,
						},
					},
				}),
			);
			const before = new Date(Date.now() - 60_000);
			await utimes(
				join(root, "node_modules/ms"),
				before,
				before,
			);
			// The current row omits the URL with omit-lockfile-registry-resolved.
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/ms": { version: "2.1.3", integrity },
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["ms"]),
				{
					resolve: () =>
						Promise.reject(
							new Error("the configured registry has no ms"),
						),
				},
			);
			expect(
				graph.find(({ name }) => name === "ms"),
			).toMatchObject({
				resolved: "https://mirror.example.test/ms-2.1.3.tgz",
				integrity,
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("rejects pnpm's registry copy for an installed npm owner's required file: child", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-npm-owner-pnpm-registry-"),
			),
		);
		try {
			const app = join(root, "app");
			// npm installed carrier in the app; pnpm hoisted a registry leaf at the root.
			await writeManifests(root, {
				app: {
					name: "app",
					version: "1.0.0",
					dependencies: { carrier: "1.0.0" },
				},
				"app/node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: "file:./leaf.tgz" },
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"leaf@1.0.0": ["node_modules/leaf"],
					},
				}),
			);
			await expect(
				resolveWithLocalSources(
					pathToFileURL(`${app}/`),
					new Set(["carrier"]),
					registryStub(),
				),
			).rejects.toThrow(/"leaf"/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not take an archive with a corrupt header as the copy's source", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-corrupt-tar-header-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					dependencies: {
						carrier: "^1.0.0",
						provider: "^1.0.0",
					},
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "file:../../vendor/leaf.tar",
					},
				},
				"node_modules/provider": {
					name: "provider",
					version: "1.0.0",
					dependencies: { leaf: "^1.0.0" },
				},
			});
			await mkdir(join(root, "node_modules/leaf"));
			await writeFile(
				join(root, "node_modules/leaf/package.json"),
				'{"name":"leaf","version":"1.0.0"}',
			);
			const archive = tarball(
				[
					[
						"package/package.json",
						'{"name":"leaf","version":"1.0.0"}',
					],
				],
				false,
			);
			// node-tar skips an entry whose header checksum does not match.
			archive[148] = archive[148] === 0x37 ? 0x36 : 0x37;
			await mkdir(join(root, "vendor"));
			await writeFile(join(root, "vendor/leaf.tar"), archive);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["provider"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				resolved: "https://registry.example.test/leaf-1.0.0.tgz",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps a required local child whose archive was rebuilt since npm recorded it", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-required-rebuilt-archive-"),
			),
		);
		try {
			const leaf = "node_modules/carrier/node_modules/leaf";
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: "file:./new.tgz" },
				},
				[leaf]: { name: "leaf", version: "1.0.0" },
				source: { name: "leaf", version: "1.0.0" },
			});
			await writeFile(
				join(root, "source/index.js"),
				"module.exports = 'v1';",
			);
			await writeFile(
				join(root, leaf, "index.js"),
				"module.exports = 'v1';",
			);
			// npm installed this archive and recorded its digest.
			const installed = await packed(join(root, "source"));
			const integrity = `sha512-${createHash("sha512").update(installed).digest("base64")}`;
			// The developer rebuilt the archive afterwards.
			await writeFile(
				join(root, "source/index.js"),
				"module.exports = 'v2';",
			);
			await writeFile(
				join(root, "node_modules/carrier/new.tgz"),
				await packed(join(root, "source")),
			);
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app" },
						"node_modules/carrier": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/carrier-1.0.0.tgz",
						},
						[leaf]: {
							version: "1.0.0",
							resolved: "file:node_modules/carrier/new.tgz",
							integrity,
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: join(root, leaf),
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps a lock-only owner's optional file: child whose archive holds it", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-lock-only-optional-archive-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					version: "1.0.0",
					dependencies: { top: "1.0.0" },
				},
				"node_modules/top": {
					name: "top",
					version: "1.0.0",
					optionalDependencies: { carrier: "1.0.0" },
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
				fork: { name: "leaf", version: "1.0.0" },
			});
			await mkdir(join(root, "vendor"));
			await writeFile(
				join(root, "vendor/leaf.tgz"),
				await packed(join(root, "fork")),
			);
			// carrier is only locked, and no row records leaf.
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app", version: "1.0.0" },
						"node_modules/top": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/top-1.0.0.tgz",
							optionalDependencies: { carrier: "1.0.0" },
						},
						"node_modules/carrier": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/carrier-1.0.0.tgz",
							optional: true,
							optionalDependencies: {
								leaf: "file:../../vendor/leaf.tgz",
							},
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["top"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: join(root, "node_modules/leaf"),
				optional: true,
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["recorded", "other"] as const)(
		"checks an installed owner's required Git child against package-lock.json (%s commit)",
		async (requested) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-required-git-public-"),
				),
			);
			try {
				const recorded = "a".repeat(40);
				const commit =
					requested === "recorded" ? recorded : "b".repeat(40);
				const leaf = "node_modules/carrier/node_modules/leaf";
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						dependencies: {
							leaf: `github:owner/leaf#${commit}`,
						},
					},
					[leaf]: { name: "leaf", version: "1.0.0" },
				});
				// No hidden lockfile; package-lock.json records the installed commit.
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "app" },
							"node_modules/carrier": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/carrier-1.0.0.tgz",
							},
							[leaf]: {
								version: "1.0.0",
								resolved: `git+ssh://git@github.com/owner/leaf.git#${recorded}`,
							},
						},
					}),
				);
				const planning = resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				if (requested === "recorded")
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({ localDirectory: join(root, leaf) });
				else await expect(planning).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		["Git", `github:owner/leaf#${"a".repeat(40)}`],
		["remote tarball", "https://mirror.example.test/leaf.tgz"],
	])(
		"rejects pnpm's registry copy for an installed npm owner's required %s child",
		async (_kind, request) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-npm-owner-pnpm-registry-git-"),
				),
			);
			try {
				const app = join(root, "app");
				await writeManifests(root, {
					app: {
						name: "app",
						version: "1.0.0",
						dependencies: { carrier: "1.0.0" },
					},
					"app/node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						dependencies: { leaf: request },
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				// pnpm hoisted a registry leaf at the root.
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"leaf@1.0.0": ["node_modules/leaf"],
						},
					}),
				);
				await expect(
					resolveWithLocalSources(
						pathToFileURL(`${app}/`),
						new Set(["carrier"]),
						registryStub(),
					),
				).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each(["requested", "other"] as const)(
		"follows pnpm's record of an installed npm owner's optional remote child (%s URL)",
		async (recorded) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-npm-owner-pnpm-remote-"),
				),
			);
			try {
				const url =
					recorded === "requested"
						? "https://mirror.example.test/leaf.tgz"
						: "https://mirror.example.test/other.tgz";
				const key = `leaf@${url}`;
				const app = join(root, "app");
				await writeManifests(root, {
					app: {
						name: "app",
						version: "1.0.0",
						dependencies: { carrier: "1.0.0" },
					},
					"app/node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: {
							leaf: "https://mirror.example.test/leaf.tgz",
						},
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				// pnpm hoisted the tarball leaf at the root.
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: { [key]: ["node_modules/leaf"] },
					}),
				);
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							[key]: {
								resolution: { tarball: url },
								version: "1.0.0",
							},
						},
						snapshots: { [key]: {} },
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${app}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				expect(graph.some(({ name }) => name === "leaf")).toBe(
					recorded === "requested",
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("rejects pnpm's file: archive copy for an installed npm owner's required remote tarball child", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-npm-owner-pnpm-file-remote-"),
			),
		);
		try {
			const app = join(root, "app");
			await writeManifests(root, {
				app: {
					name: "app",
					version: "1.0.0",
					dependencies: { carrier: "1.0.0" },
				},
				"app/node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: {
						leaf: "https://mirror.example.test/leaf.tgz",
					},
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			// pnpm hoisted a local archive at the root, not the requested tarball.
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"leaf@file:leaf.tgz": ["node_modules/leaf"],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"leaf@file:leaf.tgz": {
							resolution: { tarball: "file:leaf.tgz" },
							version: "1.0.0",
						},
					},
					snapshots: { "leaf@file:leaf.tgz": {} },
				}),
			);
			await expect(
				resolveWithLocalSources(
					pathToFileURL(`${app}/`),
					new Set(["carrier"]),
					registryStub(),
				),
			).rejects.toThrow(/"leaf"/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not take a remote tarball at the repository URL as an optional Git child's record", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-optional-git-tarball-row-"),
			),
		);
		try {
			const leaf = "node_modules/carrier/node_modules/leaf";
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "git+https://git.example.test/team/leaf.git#main",
					},
				},
				[leaf]: { name: "leaf", version: "1.0.0" },
			});
			const before = new Date(Date.now() - 60_000);
			for (const folder of [
				"node_modules",
				"node_modules/carrier",
				"node_modules/carrier/node_modules",
				leaf,
			])
				await utimes(join(root, folder), before, before);
			// npm recorded a remote tarball that shares the repository's URL.
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/carrier": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/carrier-1.0.0.tgz",
						},
						[leaf]: {
							version: "1.0.0",
							resolved: "https://git.example.test/team/leaf.git",
							optional: true,
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(graph.some(({ name }) => name === "leaf")).toBe(
				false,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not let another version's lock digest hide a required archive mismatch", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-required-stale-digest-"),
			),
		);
		try {
			const leaf = "node_modules/carrier/node_modules/leaf";
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: "file:./new.tgz" },
				},
				[leaf]: { name: "leaf", version: "1.0.0" },
				source: { name: "leaf", version: "2.0.0" },
			});
			await writeFile(
				join(root, leaf, "index.js"),
				"module.exports = 'registry';",
			);
			await writeFile(
				join(root, "source/index.js"),
				"module.exports = 'archive';",
			);
			await writeFile(
				join(root, "node_modules/carrier/new.tgz"),
				await packed(join(root, "source")),
			);
			// An old row for leaf@0.9.0 recorded another archive's digest.
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app" },
						"node_modules/carrier": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/carrier-1.0.0.tgz",
						},
						[leaf]: {
							version: "0.9.0",
							resolved: "file:node_modules/carrier/new.tgz",
							integrity: "sha512-b2xkZXI=",
						},
					},
				}),
			);
			await expect(
				resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				),
			).rejects.toThrow(/"leaf"/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps a copy local beside the local archive whose recorded digest still matches", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-ambiguous-local-copy-"),
			),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { ms: "2.1.3" } },
				"node_modules/ms": { name: "ms", version: "2.1.3" },
				"fork/source": { name: "ms", version: "2.1.3" },
			});
			await writeFile(
				join(root, "fork/source/index.js"),
				"module.exports = 'fork';",
			);
			// A postinstall step or a registry replacement changed the copy.
			await writeFile(
				join(root, "node_modules/ms/index.js"),
				"module.exports = 'changed';",
			);
			const archive = await packed(join(root, "fork/source"));
			await writeFile(join(root, "fork/ms-2.1.3.tgz"), archive);
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app" },
						"node_modules/ms": {
							version: "2.1.3",
							resolved: "file:fork/ms-2.1.3.tgz",
							integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}`,
						},
					},
				}),
			);
			// npm installed that archive: the changed copy is delivered as
			// installed, never replaced by a registry tarball.
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["ms"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "ms"),
			).toMatchObject({
				localDirectory: join(root, "node_modules/ms"),
			});
			await expect(
				resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["ms"]),
					registryStub(),
				),
			).rejects.toThrow(/"ms"/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not take a pnpm Git record of another version as the replacement's commit", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-stale-git-locator-"),
			),
		);
		try {
			const commit = "a".repeat(40);
			const key = `leaf@https://codeload.github.com/owner/leaf/tar.gz/${commit}`;
			const app = join(root, "app");
			// leaf@2.0.0 replaced the recorded Git leaf@1.0.0 without pnpm.
			await writeManifests(root, {
				app: {
					name: "app",
					version: "1.0.0",
					dependencies: { carrier: "1.0.0" },
				},
				"app/node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: `github:owner/leaf#${commit}` },
				},
				"node_modules/leaf": { name: "leaf", version: "2.0.0" },
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: { [key]: ["node_modules/leaf"] },
				}),
			);
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					packages: {
						[key]: {
							version: "1.0.0",
							resolution: {
								gitHosted: true,
								tarball: key.slice("leaf@".length),
							},
						},
					},
					snapshots: { [key]: {} },
				}),
			);
			await expect(
				resolveWithLocalSources(
					pathToFileURL(`${app}/`),
					new Set(["carrier"]),
					registryStub(),
				),
			).rejects.toThrow(/"leaf"/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		["1.0.0", "removed"],
		["2.0.0", "removed"],
		["1.0.0", "other contents"],
	] as const)(
		"finds an archive-installed declarer's local source beside its archive for another consumer (installed %s, carrier archive: %s)",
		async (installedCarrier, carrierArchive) => {
			const workspace = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-provider-archive-base-"),
				),
			);
			try {
				const root = join(workspace, "app");
				await writeManifests(workspace, {
					app: {
						name: "app",
						dependencies: {
							carrier: "file:../vendor/carrier-1.0.0.tgz",
							provider: "^1.0.0",
						},
					},
					"app/node_modules/carrier": {
						name: "carrier",
						// package-lock.json still records the archive of 1.0.0.
						version: installedCarrier,
						optionalDependencies: {
							leaf: "file:./leaf-1.0.0.tgz",
						},
					},
					"app/node_modules/provider": {
						name: "provider",
						version: "1.0.0",
						dependencies: { leaf: "^1.0.0" },
					},
					"app/node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
					fork: { name: "leaf", version: "1.0.0" },
				});
				// npm installed carrier from vendor/, where its leaf archive lives.
				await mkdir(join(workspace, "vendor"));
				await writeFile(
					join(workspace, "vendor/leaf-1.0.0.tgz"),
					await packed(join(workspace, "fork")),
				);
				// An existing carrier archive whose files the installed carrier
				// lacks did not supply it, so its folder is no request base.
				if (carrierArchive === "other contents") {
					await writeManifests(workspace, {
						"other-carrier": {
							name: "carrier",
							version: "1.0.0",
						},
					});
					await writeFile(
						join(workspace, "other-carrier/index.js"),
						"module.exports = 'other';",
					);
					await writeFile(
						join(workspace, "vendor/carrier-1.0.0.tgz"),
						await packed(join(workspace, "other-carrier")),
					);
				}
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "app" },
							"node_modules/carrier": {
								version: "1.0.0",
								resolved: "file:../vendor/carrier-1.0.0.tgz",
							},
							"node_modules/provider": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/provider-1.0.0.tgz",
							},
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["provider"]),
					registryStub(),
				);
				expect(
					graph.find(({ name }) => name === "leaf"),
				).toMatchObject(
					installedCarrier === "1.0.0" &&
						carrierArchive === "removed"
						? { localDirectory: join(root, "node_modules/leaf") }
						: {
								resolved:
									"https://registry.example.test/leaf-1.0.0.tgz",
							},
				);
			} finally {
				await rm(workspace, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ hidden: false, direct: true },
		{ hidden: true, direct: true },
		// Only the link reaches carrier, so its row alone decides the origin.
		{ hidden: true, direct: false },
	])(
		"reads a linked slot's archive base from its target's row (hidden lockfile: $hidden, app declares carrier: $direct)",
		async ({ hidden, direct }) => {
			const workspace = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-link-target-archive-base-"),
				),
			);
			try {
				const root = join(workspace, "app");
				await writeManifests(workspace, {
					app: {
						name: "app",
						dependencies: {
							...(direct
								? { carrier: "file:../vendor/carrier-1.0.0.tgz" }
								: {}),
							x: "1.0.0",
						},
					},
					"app/node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: {
							leaf: "file:./leaf-1.0.0.tgz",
						},
					},
					// x links the archive-installed carrier folder, which npm reads as
					// the same node: its requests resolve beside carrier's archive.
					"app/node_modules/x": {
						name: "x",
						version: "1.0.0",
						// Without the app's own declaration, x reaches carrier through a
						// registry range that npm satisfied with a link, as after npm link.
						dependencies: {
							carrier: direct ? "file:../carrier" : "^1.0.0",
						},
					},
					"app/node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
					fork: { name: "leaf", version: "1.0.0" },
				});
				await mkdir(join(root, "node_modules/x/node_modules"));
				await symlink(
					join(root, "node_modules/carrier"),
					join(root, "node_modules/x/node_modules/carrier"),
					"dir",
				);
				await mkdir(join(workspace, "vendor"));
				await writeFile(
					join(workspace, "vendor/leaf-1.0.0.tgz"),
					await packed(join(workspace, "fork")),
				);
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "app" },
							"node_modules/carrier": {
								version: "1.0.0",
								resolved: "file:../vendor/carrier-1.0.0.tgz",
							},
							"node_modules/x": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/x-1.0.0.tgz",
							},
							"node_modules/x/node_modules/carrier": {
								resolved: "node_modules/carrier",
								link: true,
							},
							"node_modules/leaf": {
								version: "1.0.0",
								resolved: "file:../vendor/leaf-1.0.0.tgz",
								optional: true,
							},
						},
					}),
				);
				// npm's hidden lockfile records the same link row.
				if (hidden) {
					const { packages } = JSON.parse(
						await readFile(
							join(root, "package-lock.json"),
							"utf8",
						),
					) as { packages: Record<string, unknown> };
					delete packages[""];
					const before = new Date(Date.now() - 60_000);
					for (const folder of [
						"node_modules",
						"node_modules/carrier",
						"node_modules/x",
						"node_modules/x/node_modules",
						"node_modules/leaf",
					])
						await utimes(join(root, folder), before, before);
					await writeFile(
						join(root, "node_modules/.package-lock.json"),
						JSON.stringify({ lockfileVersion: 3, packages }),
					);
					// npm's hidden lockfile alone then records the link and its target.
					if (!direct) await rm(join(root, "package-lock.json"));
				}
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["x"]),
					registryStub(),
				);
				expect(
					graph.find(({ name }) => name === "leaf"),
				).toMatchObject({
					localDirectory: join(root, "node_modules/leaf"),
				});
				// The link's target came from a local archive: carrier is local,
				// not a registry pin.
				expect(
					graph.find(({ name }) => name === "carrier"),
				).toMatchObject({
					localDirectory: join(root, "node_modules/carrier"),
				});
			} finally {
				await rm(workspace, { recursive: true, force: true });
			}
		},
	);

	it("does not take npm's regular row for a slot that is now a link", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-row-now-link-")),
		);
		try {
			await writeManifests(root, {
				"packages/y": { name: "x", version: "1.0.0" },
			});
			await mkdir(join(root, "node_modules"));
			await symlink(
				join(root, "packages/y"),
				join(root, "node_modules/x"),
				"dir",
			);
			const before = new Date(Date.now() - 60_000);
			for (const folder of ["node_modules", "packages/y"])
				await utimes(join(root, folder), before, before);
			// npm recorded a regular registry copy at node_modules/x.
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/x": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/x-1.0.0.tgz",
						},
						"packages/y": { name: "x", version: "1.0.0" },
					},
				}),
			);
			expect(
				await createNpmOriginReader()(
					join(root, "node_modules/x"),
					{
						name: "x",
						version: "1.0.0",
					},
				),
			).toBeUndefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["leaf.tgz", "other.tgz"])(
		"checks an installed owner's required remote tarball against npm's recorded URL (%s)",
		async (recorded) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-required-remote-")),
			);
			try {
				const leaf = "node_modules/carrier/node_modules/leaf";
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						dependencies: {
							leaf: "https://mirror.example.test/leaf.tgz",
						},
					},
					[leaf]: { name: "leaf", version: "1.0.0" },
				});
				const before = new Date(Date.now() - 60_000);
				for (const folder of [
					"node_modules",
					"node_modules/carrier",
					"node_modules/carrier/node_modules",
					leaf,
				])
					await utimes(join(root, folder), before, before);
				await writeFile(
					join(root, "node_modules/.package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"node_modules/carrier": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/carrier-1.0.0.tgz",
							},
							[leaf]: {
								version: "1.0.0",
								resolved: `https://mirror.example.test/${recorded}`,
							},
						},
					}),
				);
				const planning = resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				if (recorded === "leaf.tgz")
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({
						version: "1.0.0",
						localDirectory: join(root, leaf),
					});
				else await expect(planning).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps the archive base of an owner whose installed files changed after the recorded archive", async () => {
		const workspace = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-changed-owner-archive-"),
			),
		);
		try {
			const root = join(workspace, "app");
			const declared = {
				name: "carrier",
				version: "1.0.0",
				optionalDependencies: { leaf: "file:./leaf-1.0.0.tgz" },
			};
			await writeManifests(workspace, {
				app: {
					name: "app",
					version: "1.0.0",
					dependencies: {
						carrier: "file:../vendor/carrier-1.0.0.tgz",
					},
				},
				"app/node_modules/carrier": declared,
				"app/node_modules/leaf": {
					name: "leaf",
					version: "1.0.0",
				},
				source: declared,
			});
			await writeFile(
				join(workspace, "source/index.js"),
				"module.exports = 1;",
			);
			await mkdir(join(workspace, "vendor"));
			const archive = await packed(join(workspace, "source"));
			await writeFile(
				join(workspace, "vendor/carrier-1.0.0.tgz"),
				archive,
			);
			// A postinstall step changed the installed carrier afterwards.
			await writeFile(
				join(root, "node_modules/carrier/index.js"),
				"module.exports = 2;",
			);
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app", version: "1.0.0" },
						"node_modules/carrier": {
							version: "1.0.0",
							resolved: "file:../vendor/carrier-1.0.0.tgz",
							integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}`,
						},
						"node_modules/leaf": {
							version: "1.0.0",
							resolved: "file:../vendor/leaf-1.0.0.tgz",
							optional: true,
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: join(root, "node_modules/leaf"),
				optional: true,
			});
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	});

	it("does not take a stale pnpm locator of another package as the folder's local origin", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-locator-name-")),
		);
		try {
			// other@1.0.0 from the registry replaced the recorded local widget@1.0.0.
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: { widget: "npm:other@1.0.0" },
				},
				"node_modules/widget": {
					name: "other",
					version: "1.0.0",
				},
			});
			const key = "widget@file:../widget.tgz";
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: { [key]: ["node_modules/widget"] },
				}),
			);
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					packages: {
						[key]: {
							version: "1.0.0",
							resolution: { tarball: "file:../widget.tgz" },
						},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["widget"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "widget"),
			).not.toHaveProperty("localDirectory");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps a required local child whose recorded archive npm installed before a postinstall change", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-required-postinstall-"),
			),
		);
		try {
			const leaf = "node_modules/carrier/node_modules/leaf";
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: "file:./new.tgz" },
				},
				[leaf]: { name: "leaf", version: "1.0.0" },
				source: { name: "leaf", version: "1.0.0" },
			});
			await writeFile(
				join(root, "source/index.js"),
				"module.exports = 1;",
			);
			const archive = await packed(join(root, "source"));
			await writeFile(
				join(root, "node_modules/carrier/new.tgz"),
				archive,
			);
			// A postinstall step changed the installed copy afterwards.
			await writeFile(
				join(root, leaf, "index.js"),
				"module.exports = 2;",
			);
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app" },
						"node_modules/carrier": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/carrier-1.0.0.tgz",
						},
						[leaf]: {
							version: "1.0.0",
							resolved: "file:node_modules/carrier/new.tgz",
							integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}`,
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: join(root, leaf),
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not take a stale pnpm patch locator of another package as the folder's", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-stale-patch-name-"),
			),
		);
		try {
			// other@1.0.0 from the registry replaced the patched widget@1.0.0.
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: { widget: "npm:other@1.0.0" },
				},
				"node_modules/widget": {
					name: "other",
					version: "1.0.0",
				},
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"widget@1.0.0(patch_hash=abc123)": [
							"node_modules/widget",
						],
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["widget"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "widget"),
			).not.toHaveProperty("localDirectory");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["leaf.tgz", "other.tgz"])(
		"checks an optional remote tarball child against npm's current URL (%s)",
		async (recorded) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-optional-remote-")),
			);
			try {
				const leaf = "node_modules/carrier/node_modules/leaf";
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: {
							leaf: "https://mirror.example.test/leaf.tgz",
						},
					},
					[leaf]: { name: "leaf", version: "1.0.0" },
				});
				const before = new Date(Date.now() - 60_000);
				for (const folder of [
					"node_modules",
					"node_modules/carrier",
					"node_modules/carrier/node_modules",
					leaf,
				])
					await utimes(join(root, folder), before, before);
				await writeFile(
					join(root, "node_modules/.package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"node_modules/carrier": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/carrier-1.0.0.tgz",
							},
							[leaf]: {
								version: "1.0.0",
								resolved: `https://mirror.example.test/${recorded}`,
								optional: true,
							},
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				expect(graph.some(({ name }) => name === "leaf")).toBe(
					recorded === "leaf.tgz",
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each(["requested", "other"] as const)(
		"follows pnpm's record of a lock-only owner's remote tarball child (%s URL)",
		async (recorded) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-lock-only-pnpm-remote-"),
				),
			);
			try {
				const url =
					recorded === "requested"
						? "https://mirror.example.test/leaf.tgz"
						: "https://mirror.example.test/other.tgz";
				// pnpm 10.34.9 keys a remote tarball dependency by its URL.
				const key = `leaf@${url}`;
				const store = join(
					root,
					"node_modules/.pnpm",
					key.replaceAll(/[/:]/g, "+"),
					"node_modules/leaf",
				);
				const app = join(root, "app");
				await writeManifests(root, {
					app: {
						name: "app",
						version: "1.0.0",
						dependencies: { top: "1.0.0" },
					},
					"app/node_modules/top": {
						name: "top",
						version: "1.0.0",
						optionalDependencies: { carrier: "1.0.0" },
					},
					[relative(root, store)]: {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await symlink(
					store,
					join(root, "node_modules/leaf"),
					"dir",
				);
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "isolated",
						virtualStoreDir: ".pnpm",
						virtualStoreDirMaxLength: 120,
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							[key]: {
								resolution: { tarball: url },
								version: "1.0.0",
							},
						},
						snapshots: { [key]: {} },
					}),
				);
				// The optional carrier is only in the npm app's package-lock.json.
				await writeFile(
					join(app, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "app", version: "1.0.0" },
							"node_modules/top": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/top-1.0.0.tgz",
								optionalDependencies: { carrier: "1.0.0" },
							},
							"node_modules/carrier": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/carrier-1.0.0.tgz",
								optional: true,
								dependencies: {
									leaf: "https://mirror.example.test/leaf.tgz",
								},
							},
						},
					}),
				);
				const planning = resolveWithLocalSources(
					pathToFileURL(`${app}/`),
					new Set(["top"]),
					registryStub(),
				);
				if (recorded === "requested")
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({ version: "1.0.0" });
				else await expect(planning).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("checks a lock-only owner's remote tarball child against npm's current URL", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-lock-only-remote-")),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					version: "1.0.0",
					dependencies: { top: "1.0.0" },
				},
				"node_modules/top": {
					name: "top",
					version: "1.0.0",
					optionalDependencies: { carrier: "1.0.0" },
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			const top = {
				version: "1.0.0",
				resolved: "https://registry.example.test/top-1.0.0.tgz",
				optionalDependencies: { carrier: "1.0.0" },
			};
			// package-lock.json names the requested URL; npm's current record does not.
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app", version: "1.0.0" },
						"node_modules/top": top,
						"node_modules/carrier": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/carrier-1.0.0.tgz",
							optional: true,
							dependencies: {
								leaf: "https://mirror.example.test/leaf.tgz",
							},
						},
						"node_modules/leaf": {
							version: "1.0.0",
							resolved: "https://mirror.example.test/leaf.tgz",
						},
					},
				}),
			);
			const before = new Date(Date.now() - 60_000);
			for (const folder of [
				"node_modules",
				"node_modules/top",
				"node_modules/leaf",
			])
				await utimes(join(root, folder), before, before);
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/top": top,
						"node_modules/leaf": {
							version: "1.0.0",
							resolved: "https://mirror.example.test/other.tgz",
						},
					},
				}),
			);
			await expect(
				resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["top"]),
					registryStub(),
				),
			).rejects.toThrow(/"leaf"/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("finds a declarer's archive base from npm's hidden lockfile for another consumer", async () => {
		const workspace = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-provider-hidden-archive-"),
			),
		);
		try {
			const root = join(workspace, "app");
			await writeManifests(workspace, {
				app: {
					name: "app",
					dependencies: {
						carrier: "file:../vendor/carrier-1.0.0.tgz",
						provider: "^1.0.0",
					},
				},
				"app/node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "file:./leaf-1.0.0.tgz",
					},
				},
				"app/node_modules/provider": {
					name: "provider",
					version: "1.0.0",
					dependencies: { leaf: "^1.0.0" },
				},
				"app/node_modules/leaf": {
					name: "leaf",
					version: "1.0.0",
				},
				fork: { name: "leaf", version: "1.0.0" },
			});
			await mkdir(join(workspace, "vendor"));
			await writeFile(
				join(workspace, "vendor/leaf-1.0.0.tgz"),
				await packed(join(workspace, "fork")),
			);
			const before = new Date(Date.now() - 60_000);
			for (const folder of ["carrier", "provider", "leaf", ""])
				await utimes(
					join(root, "node_modules", folder),
					before,
					before,
				);
			// Only npm's hidden lockfile records carrier's archive; leaf has no origin.
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/carrier": {
							version: "1.0.0",
							resolved: "file:../vendor/carrier-1.0.0.tgz",
						},
						"node_modules/provider": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/provider-1.0.0.tgz",
						},
						"node_modules/leaf": {
							version: "1.0.0",
							extraneous: true,
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["provider"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: join(root, "node_modules/leaf"),
			});
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	});

	it.each(["old.tgz", "new.tgz"])(
		"checks a removed required archive against the row describing the copy (%s)",
		async (archive) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-removed-required-"),
				),
			);
			try {
				const leaf = "node_modules/carrier/node_modules/leaf";
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						dependencies: { leaf: "file:./new.tgz" },
					},
					[leaf]: { name: "leaf", version: "1.0.0" },
				});
				// Both archives were removed after npm installed leaf.
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "app" },
							"node_modules/carrier": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/carrier-1.0.0.tgz",
							},
							[leaf]: {
								version: "1.0.0",
								resolved: `file:node_modules/carrier/${archive}`,
							},
						},
					}),
				);
				const planning = resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				if (archive === "new.tgz")
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({ localDirectory: join(root, leaf) });
				else await expect(planning).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("takes only the archive base npm's current record names for another consumer", async () => {
		const workspace = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-provider-current-base-"),
			),
		);
		try {
			const root = join(workspace, "app");
			await writeManifests(workspace, {
				app: {
					name: "app",
					dependencies: {
						carrier: "file:../vendor/carrier-1.0.0.tgz",
						provider: "^1.0.0",
					},
				},
				"app/node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "file:./leaf-1.0.0.tgz",
					},
				},
				"app/node_modules/provider": {
					name: "provider",
					version: "1.0.0",
					dependencies: { leaf: "^1.0.0" },
				},
				"app/node_modules/leaf": {
					name: "leaf",
					version: "1.0.0",
				},
				fork: { name: "leaf", version: "1.0.0" },
			});
			// The matching tarball sits only inside the installed carrier folder;
			// npm resolves carrier's request beside its archive in vendor/.
			await writeFile(
				join(root, "node_modules/carrier/leaf-1.0.0.tgz"),
				await packed(join(workspace, "fork")),
			);
			const before = new Date(Date.now() - 60_000);
			for (const folder of ["carrier", "provider", "leaf", ""])
				await utimes(
					join(root, "node_modules", folder),
					before,
					before,
				);
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/carrier": {
							version: "1.0.0",
							resolved: "file:../vendor/carrier-1.0.0.tgz",
						},
						"node_modules/provider": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/provider-1.0.0.tgz",
						},
						"node_modules/leaf": {
							version: "1.0.0",
							extraneous: true,
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["provider"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				resolved: "https://registry.example.test/leaf-1.0.0.tgz",
			});
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	});

	it.each([
		[
			"another version",
			{ name: "leaf", version: "2.0.0" },
			false,
		],
		// npm omits a row's name when it matches the slot: the row describes leaf.
		[
			"another package",
			{ name: "other", version: "1.0.0" },
			false,
		],
		[
			"the recorded package",
			{ name: "leaf", version: "1.0.0" },
			true,
		],
	] as const)(
		"takes package-lock.json's URL for an optional remote child only while the row describes it (%s)",
		async (_case, installed, kept) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-optional-remote-identity-"),
				),
			);
			try {
				const leaf = "node_modules/carrier/node_modules/leaf";
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: {
							leaf: "https://mirror.example.test/leaf.tgz",
						},
					},
					// Another copy may have replaced the recorded leaf@1.0.0.
					[leaf]: installed,
				});
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "app" },
							"node_modules/carrier": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/carrier-1.0.0.tgz",
							},
							[leaf]: {
								version: "1.0.0",
								resolved: "https://mirror.example.test/leaf.tgz",
								optional: true,
							},
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				expect(graph.some(({ name }) => name === "leaf")).toBe(
					kept,
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("drops an optional remote tarball child that no lockfile records", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-optional-remote-unrecorded-"),
			),
		);
		try {
			const leaf = "node_modules/carrier/node_modules/leaf";
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "https://mirror.example.test/leaf.tgz",
					},
				},
				[leaf]: { name: "leaf", version: "1.0.0" },
			});
			// No npm lockfile records which URL supplied leaf.
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(graph.some(({ name }) => name === "leaf")).toBe(
				false,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not take another package's archive row as the declarer's base for another consumer", async () => {
		const workspace = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-provider-declarer-name-"),
			),
		);
		try {
			const root = join(workspace, "app");
			await writeManifests(workspace, {
				app: {
					name: "app",
					dependencies: {
						carrier: "npm:other@1.0.0",
						provider: "^1.0.0",
					},
				},
				// other@1.0.0 replaced the recorded carrier@1.0.0 in its slot.
				"app/node_modules/carrier": {
					name: "other",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "file:./leaf-1.0.0.tgz",
					},
				},
				"app/node_modules/provider": {
					name: "provider",
					version: "1.0.0",
					dependencies: { leaf: "^1.0.0" },
				},
				"app/node_modules/leaf": {
					name: "leaf",
					version: "1.0.0",
				},
				fork: { name: "leaf", version: "1.0.0" },
			});
			await mkdir(join(workspace, "vendor"));
			await writeFile(
				join(workspace, "vendor/leaf-1.0.0.tgz"),
				await packed(join(workspace, "fork")),
			);
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app" },
						"node_modules/carrier": {
							version: "1.0.0",
							resolved: "file:../vendor/carrier-1.0.0.tgz",
						},
						"node_modules/provider": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/provider-1.0.0.tgz",
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["provider"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				resolved: "https://registry.example.test/leaf-1.0.0.tgz",
			});
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	});

	it("keeps a local tarball's origin after npm install --package-lock-only", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-lock-only-origin-")),
		);
		try {
			// npm 10.9.0 state after installing file:../ms-2.1.3.tgz, declaring
			// ms@2.1.3 and running npm install --package-lock-only: the satisfied
			// installed copy keeps its file: row in both rewritten lockfiles.
			const row = {
				version: "2.1.3",
				resolved: "file:../ms-2.1.3.tgz",
			};
			await writeManifests(root, {
				"": { name: "app", dependencies: { ms: "2.1.3" } },
				"node_modules/ms": { name: "ms", version: "2.1.3" },
			});
			await writeFile(
				join(root, "node_modules/ms/index.js"),
				"module.exports='fork';",
			);
			const lock = JSON.stringify({
				lockfileVersion: 3,
				packages: { "node_modules/ms": row },
			});
			await writeFile(join(root, "package-lock.json"), lock);
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				lock,
			);
			const before = new Date(Date.now() - 60_000);
			await utimes(
				join(root, "node_modules/ms"),
				before,
				before,
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["ms"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "ms"),
			).toMatchObject({
				localDirectory: join(root, "node_modules/ms"),
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["current", "stale"] as const)(
		"checks a lock-only owner's Git child against npm's hidden lockfile (requests the %s commit)",
		async (requested) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-lock-only-git-")),
			);
			try {
				const stale = "1".repeat(40);
				const current = "2".repeat(40);
				const commit = requested === "current" ? current : stale;
				await writeManifests(root, {
					"": {
						name: "app",
						version: "1.0.0",
						dependencies: { top: "1.0.0" },
					},
					"node_modules/top": {
						name: "top",
						version: "1.0.0",
						optionalDependencies: { carrier: "1.0.0" },
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				const row = (sha: string) => ({
					version: "1.0.0",
					resolved: `git+ssh://git@github.com/owner/leaf.git#${sha}`,
				});
				const packages = {
					"": { name: "app", version: "1.0.0" },
					"node_modules/top": {
						version: "1.0.0",
						resolved:
							"https://registry.example.test/top-1.0.0.tgz",
						optionalDependencies: { carrier: "1.0.0" },
					},
					// carrier is only locked: an optional package npm did not install.
					"node_modules/carrier": {
						version: "1.0.0",
						resolved:
							"https://registry.example.test/carrier-1.0.0.tgz",
						optional: true,
						dependencies: {
							leaf: `github:owner/leaf#${commit}`,
						},
					},
				};
				// package-lock.json predates an npm install --no-package-lock run.
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							...packages,
							"node_modules/leaf": row(stale),
						},
					}),
				);
				const before = new Date(Date.now() - 60_000);
				await utimes(
					join(root, "node_modules/leaf"),
					before,
					before,
				);
				await writeFile(
					join(root, "node_modules/.package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							// npm's hidden lockfile lists only installed folders.
							"node_modules/top": packages["node_modules/top"],
							"node_modules/leaf": row(current),
						},
					}),
				);
				const planning = resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["top"]),
					registryStub(),
				);
				if (requested === "current")
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({
						version: "1.0.0",
						localDirectory: join(root, "node_modules/leaf"),
					});
				else await expect(planning).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("reports a local source that cannot be packed instead of skipping it", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-unpackable-source-")),
		);
		try {
			await writeManifests(root, {
				"": {
					dependencies: {
						carrier: "^1.0.0",
						provider: "^1.0.0",
					},
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { leaf: "file:../../fork" },
				},
				"node_modules/provider": {
					name: "provider",
					version: "1.0.0",
					dependencies: { leaf: "^1.0.0" },
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
				fork: {},
			});
			// The source folder exists, but npm cannot pack it.
			await writeFile(
				join(root, "fork/package.json"),
				"{ invalid",
			);
			await expect(
				resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["provider"]),
					registryStub(),
				),
			).rejects.toThrow(/package\.json/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("reads pnpm references from a lockfile-dir outside the app", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-lockfile-dir-")),
		);
		try {
			// Layout of a real pnpm 10.34.9 install run in app/ with
			// --lockfile-dir=..: the store and references live in the parent.
			const store = join(root, "node_modules/.pnpm");
			const carrier = join(
				store,
				"carrier@file+carrier/node_modules",
			);
			const leaf = join(
				store,
				"leaf@file+carrier+leaf-1.0.0.tgz/node_modules",
			);
			const declared = {
				name: "carrier",
				version: "1.0.0",
				optionalDependencies: { leaf: "file:./leaf-1.0.0.tgz" },
			};
			await writeManifests(root, {
				app: {
					name: "app",
					dependencies: { carrier: "file:../carrier" },
				},
				carrier: declared,
				[relative(root, join(carrier, "carrier"))]: declared,
				[relative(root, join(leaf, "leaf"))]: {
					name: "leaf",
					version: "1.0.0",
				},
			});
			await symlink(
				join(leaf, "leaf"),
				join(carrier, "leaf"),
				"dir",
			);
			await mkdir(join(root, "app/node_modules"));
			await symlink(
				join(carrier, "carrier"),
				join(root, "app/node_modules/carrier"),
				"dir",
			);
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "isolated",
					virtualStoreDir: ".pnpm",
					virtualStoreDirMaxLength: 120,
				}),
			);
			await writeFile(
				join(store, "lock.yaml"),
				[
					"lockfileVersion: '9.0'",
					"importers:",
					"  app:",
					"    dependencies:",
					"      carrier:",
					"        specifier: file:../carrier",
					"        version: file:carrier",
					"packages:",
					"  carrier@file:carrier:",
					"    resolution: {directory: carrier, type: directory}",
					"  leaf@file:carrier/leaf-1.0.0.tgz:",
					"    resolution: {tarball: file:carrier/leaf-1.0.0.tgz}",
					"    version: 1.0.0",
					"snapshots:",
					"  carrier@file:carrier:",
					"    optionalDependencies:",
					"      leaf: file:carrier/leaf-1.0.0.tgz",
					"  leaf@file:carrier/leaf-1.0.0.tgz:",
					"    optional: true",
					"",
				].join("\n"),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/app/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				optional: true,
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{
			case: "top folder widget/",
			entries: [
				[
					"widget/package.json",
					'{"name":"leaf","version":"1.0.0"}',
				],
				["widget/index.js", "module.exports = 1;"],
			],
			installed: [["index.js", "module.exports = 1;"]],
		},
		{
			case: ".gitignore",
			entries: [
				[
					"package/package.json",
					'{"name":"leaf","version":"1.0.0"}',
				],
				["package/.gitignore", "dist\n"],
			],
			installed: [[".npmignore", "dist\n"]],
		},
	] as const)(
		"compares a local tarball at the paths npm extracts it to ($case)",
		async ({ entries, installed }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-extracted-paths-")),
			);
			try {
				await writeManifests(root, {
					"": {
						dependencies: {
							carrier: "^1.0.0",
							provider: "^1.0.0",
						},
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: {
							leaf: "file:../vendor/leaf.tgz",
						},
					},
					"node_modules/provider": {
						name: "provider",
						version: "1.0.0",
						dependencies: { leaf: "^1.0.0" },
					},
				});
				// pacote strips the first component and renames .gitignore.
				await mkdir(join(root, "node_modules/leaf"));
				await writeFile(
					join(root, "node_modules/leaf/package.json"),
					'{"name":"leaf","version":"1.0.0"}',
				);
				for (const [path, text] of installed)
					await writeFile(
						join(root, "node_modules/leaf", path),
						text,
					);
				await mkdir(join(root, "node_modules/vendor"));
				await writeFile(
					join(root, "node_modules/vendor/leaf.tgz"),
					tarball(entries),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["provider"]),
					registryStub(),
				);
				expect(
					graph.find(({ name }) => name === "leaf"),
				).toMatchObject({
					localDirectory: join(root, "node_modules/leaf"),
				});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("removes pnpm's patch and peer suffixes to find a package's resolution", () => {
		// pnpm 10.34.9 keys packages without either suffix.
		expect(
			withoutPeers(
				`leaf@https://codeload.github.com/owner/leaf/tar.gz/${"a".repeat(40)}(patch_hash=abc)(peer@1.0.0)`,
			),
		).toBe(
			`leaf@https://codeload.github.com/owner/leaf/tar.gz/${"a".repeat(40)}`,
		);
	});

	it.skipIf(windows)(
		"does not read a pipe in a local tarball's installed copy",
		async () => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-installed-pipe-")),
			);
			try {
				await writeManifests(root, {
					"": {
						dependencies: {
							carrier: "^1.0.0",
							provider: "^1.0.0",
						},
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: {
							leaf: "file:../../vendor/leaf.tgz",
						},
					},
					"node_modules/provider": {
						name: "provider",
						version: "1.0.0",
						dependencies: { leaf: "^1.0.0" },
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await mkdir(join(root, "vendor"));
				await writeFile(
					join(root, "vendor/leaf.tgz"),
					tarball([
						[
							"package/package.json",
							'{"name":"leaf","version":"1.0.0"}',
						],
						["package/index.js", "module.exports = 1;"],
					]),
				);
				// A pipe with no writer at the archive entry's path.
				await promisify(execFile)("mkfifo", [
					join(root, "node_modules/leaf/index.js"),
				]);
				const graph = await withoutWaitingOn(
					join(root, "node_modules/leaf/index.js"),
					() =>
						resolveWithLocalSources(
							pathToFileURL(`${root}/`),
							new Set(["provider"]),
							registryStub(),
						),
				);
				expect(
					graph.find(({ name }) => name === "leaf"),
				).toMatchObject({
					resolved:
						"https://registry.example.test/leaf-1.0.0.tgz",
				});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it.each([
		{
			key: `leaf@git+git://git.example.test/leaf.git#${"a".repeat(40)}`,
			resolution: {
				type: "git",
				repo: "git://git.example.test/leaf.git",
				commit: "a".repeat(40),
			},
			origin: `git://git.example.test/leaf.git#${"a".repeat(40)}`,
		},
		{
			key: `leaf@https://codeload.github.com/gist/abc123/tar.gz/${"b".repeat(40)}`,
			resolution: {
				tarball: `https://codeload.github.com/gist/abc123/tar.gz/${"b".repeat(40)}`,
			},
			origin: `gist:abc123#${"b".repeat(40)}`,
		},
		// pnpm 10.34.9's hosted-git-info builds these tarballs for a public
		// repository's commit and marks the record gitHosted.
		{
			key: `leaf@https://bitbucket.org/team/leaf/get/${"c".repeat(40)}.tar.gz`,
			resolution: {
				tarball: `https://bitbucket.org/team/leaf/get/${"c".repeat(40)}.tar.gz`,
				gitHosted: true,
			},
			origin: `bitbucket:team/leaf#${"c".repeat(40)}`,
		},
		{
			key: `leaf@https://gitlab.com/api/v4/projects/team%2Fleaf/repository/archive.tar.gz?sha=${"d".repeat(40)}`,
			resolution: {
				tarball: `https://gitlab.com/api/v4/projects/team%2Fleaf/repository/archive.tar.gz?sha=${"d".repeat(40)}`,
				gitHosted: true,
			},
			origin: `gitlab:team/leaf#${"d".repeat(40)}`,
		},
	])(
		"names pnpm's Git origin as npm reads it: $origin",
		async ({ key, resolution, origin }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-pnpm-git-origin-")),
			);
			try {
				await mkdir(join(root, "node_modules/.pnpm"), {
					recursive: true,
				});
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: { [key]: ["node_modules/leaf"] },
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						packages: {
							[key]: { resolution, version: "1.0.0" },
						},
						snapshots: { [key]: {} },
					}),
				);
				const bindings = await readPnpmLocalBindings(
					join(root, "node_modules"),
				);
				expect(
					bindings.gitOrigin(
						join(root, "node_modules/leaf"),
						join(root, "node_modules/leaf"),
					),
				).toBe(origin);
				expect(isRegistryAlias(origin)).toBe(false);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("reads a package named constructor only from the field that declares it", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-own-declaration-")),
		);
		try {
			const application = {
				name: "app",
				dependencies: {
					constructor: "file:./vendor/constructor.tgz",
				},
				optionalDependencies: { other: "1.0.0" },
			};
			await writeManifests(root, {
				"": application,
				"node_modules/constructor": {
					name: "constructor",
					version: "1.0.0",
				},
			});
			expect(
				applicationDependencyRequirement(
					application,
					"constructor",
				),
			).toBe("file:./vendor/constructor.tgz");
			const source = await inspectInstalledSource(
				join(root, "package.json"),
				"constructor",
			);
			expect(source?.local).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["hoisted", "isolated"] as const)(
		"locates pnpm %s packages beside a custom virtual store",
		async (nodeLinker) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-custom-store-"),
				),
			);
			try {
				// pnpm 10.34.9 with virtual-store-dir=node_modules/.vs and the global
				// virtual store off still writes node_modules/.pnpm/lock.yaml.
				const app = join(root, "app");
				const location = (name: string) =>
					nodeLinker === "hoisted"
						? join(app, "node_modules", name)
						: join(
								app,
								"node_modules/.vs",
								`${name}@file+..+${name}`,
								"node_modules",
								name,
							);
				for (const name of ["a", "b"]) {
					await mkdir(location(name), { recursive: true });
					await writeFile(
						join(location(name), "package.json"),
						JSON.stringify({ name, version: "1.0.0" }),
					);
					if (nodeLinker === "isolated")
						await symlink(
							location(name),
							join(app, "node_modules", name),
							"dir",
						);
				}
				await mkdir(join(app, "node_modules/.pnpm"), {
					recursive: true,
				});
				await writeFile(
					join(app, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker,
						virtualStoreDir: ".vs",
						virtualStoreDirMaxLength: 120,
						storeDir: join(root, "store/v10"),
						...(nodeLinker === "hoisted"
							? {
									hoistedLocations: {
										"a@file:../a": ["node_modules/a"],
										"b@file:../b": ["node_modules/b"],
									},
								}
							: {}),
					}),
				);
				await writeFile(
					join(app, "node_modules/.pnpm/lock.yaml"),
					[
						"lockfileVersion: '9.0'",
						"importers:",
						"  .:",
						"    dependencies:",
						"      a:",
						"        specifier: file:../a",
						"        version: file:../a",
						"      b:",
						"        specifier: file:../b",
						"        version: file:../b",
						"packages:",
						"  a@file:../a:",
						"    resolution: {directory: ../a, type: directory}",
						"  b@file:../b:",
						"    resolution: {directory: ../b, type: directory}",
						"snapshots:",
						"  a@file:../a: {}",
						"  b@file:../b: {}",
						"",
					].join("\n"),
				);
				const bindings = await readPnpmLocalBindings(
					join(app, "node_modules"),
				);
				for (const name of ["a", "b"])
					expect(
						bindings.keyOf(location(name), location(name)),
					).toBe(`${name}@file:../${name}`);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("binds a pnpm file: edge named constructor from the field that declares it", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-binding-own-")),
		);
		try {
			const key = "constructor@file:constructor.tgz";
			await mkdir(join(root, "node_modules/.pnpm"), {
				recursive: true,
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@file:carrier": ["node_modules/carrier"],
						[key]: ["node_modules/constructor"],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@file:carrier": {
							resolution: {
								directory: "carrier",
								type: "directory",
							},
						},
						[key]: {
							resolution: { tarball: "file:constructor.tgz" },
							version: "1.0.0",
						},
					},
					snapshots: {
						// optionalDependencies inherits a "constructor" member.
						"carrier@file:carrier": {
							dependencies: {
								constructor: "file:constructor.tgz",
							},
							optionalDependencies: { other: "1.0.0" },
						},
						[key]: {},
					},
				}),
			);
			const bindings = await readPnpmLocalBindings(
				join(root, "node_modules"),
			);
			const child = join(root, "node_modules/constructor");
			expect(
				bindings(
					join(root, "node_modules/carrier"),
					"constructor",
					{
						directory: child,
						location: child,
						manifest: { name: "constructor", version: "1.0.0" },
					} as Parameters<typeof bindings>[2],
					() => join(root, "constructor.tgz"),
				),
			).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		[{ name: "leaf", version: "1.0.0" }, true],
		// A later install replaced the slot's contents under the old key.
		[{ name: "leaf", version: "2.0.0" }, false],
		[{ name: "other", version: "1.0.0" }, false],
	] as const)(
		"binds a pnpm file: edge only to the package its key records (%j)",
		async (installed, bound) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-binding-identity-"),
				),
			);
			try {
				await mkdir(join(root, "node_modules/.pnpm"), {
					recursive: true,
				});
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"carrier@file:carrier": ["node_modules/carrier"],
							"leaf@file:leaf.tgz": ["node_modules/leaf"],
						},
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							"carrier@file:carrier": {
								resolution: {
									directory: "carrier",
									type: "directory",
								},
							},
							"leaf@file:leaf.tgz": {
								resolution: { tarball: "file:leaf.tgz" },
								version: "1.0.0",
							},
						},
						snapshots: {
							"carrier@file:carrier": {
								optionalDependencies: { leaf: "file:leaf.tgz" },
							},
							"leaf@file:leaf.tgz": { optional: true },
						},
					}),
				);
				const bindings = await readPnpmLocalBindings(
					join(root, "node_modules"),
				);
				const leaf = join(root, "node_modules/leaf");
				expect(
					bindings(
						join(root, "node_modules/carrier"),
						"leaf",
						{
							directory: leaf,
							location: leaf,
							manifest: installed,
						} as Parameters<typeof bindings>[2],
						() => join(root, "leaf.tgz"),
					),
				).toBe(bound);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([true, false])(
		"keeps a pnpm Git copy that an override installs for a range (includeLocal: %s)",
		async (includeLocal) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-git-override-"),
				),
			);
			try {
				const commit = "1".repeat(40);
				const tarball = `https://codeload.github.com/owner/leaf/tar.gz/${commit}`;
				const key = `leaf@${tarball}`;
				await writeManifests(root, {
					"": {
						name: "app",
						version: "1.0.0",
						dependencies: { leaf: "^1" },
						pnpm: {
							overrides: { leaf: `github:owner/leaf#${commit}` },
						},
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: { [key]: ["node_modules/leaf"] },
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						importers: {
							".": {
								dependencies: {
									leaf: {
										specifier: `github:owner/leaf#${commit}`,
										version: tarball,
									},
								},
							},
						},
						packages: {
							[key]: {
								resolution: { tarball },
								version: "1.0.0",
							},
						},
						snapshots: { [key]: {} },
					}),
				);
				const planning = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["leaf"]),
					{
						// The registry would serve other code at the same version.
						resolve: () =>
							Promise.reject(
								new Error("leaf must stay installed"),
							),
					},
					includeLocal,
				);
				if (includeLocal)
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({
						localDirectory: join(root, "node_modules/leaf"),
					});
				else
					await expect(planning).rejects.toThrow(/includeLocal/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps an isolated pnpm tarball that an override installs for a range", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-isolated-local-"),
			),
		);
		try {
			// pnpm.overrides replaced leaf@^1 with a local tarball at the same version.
			const key = "leaf@file:leaf.tgz";
			const store = join(
				root,
				"node_modules/.pnpm/leaf@file+leaf.tgz/node_modules/leaf",
			);
			await writeManifests(root, {
				"": {
					name: "app",
					version: "1.0.0",
					dependencies: { leaf: "^1" },
					pnpm: { overrides: { leaf: "file:leaf.tgz" } },
				},
				[relative(root, store)]: {
					name: "leaf",
					version: "1.0.0",
				},
			});
			await symlink(
				store,
				join(root, "node_modules/leaf"),
				"dir",
			);
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "isolated",
					virtualStoreDir: ".pnpm",
					virtualStoreDirMaxLength: 120,
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					overrides: { leaf: "file:leaf.tgz" },
					importers: {
						".": {
							dependencies: {
								leaf: {
									specifier: "file:leaf.tgz",
									version: "file:leaf.tgz",
								},
							},
						},
					},
					packages: {
						[key]: {
							resolution: { tarball: "file:leaf.tgz" },
							version: "1.0.0",
						},
					},
					snapshots: { [key]: {} },
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["leaf"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: store,
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		["a missing lockfile", undefined, undefined],
		[
			"a snapshot without the edge",
			{ "carrier@1.0.0": {} },
			false,
		],
	] as const)(
		"tells %s apart in pnpm's owner record",
		async (_case, snapshots, expected) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-missing-snapshot-"),
				),
			);
			try {
				await mkdir(join(root, "node_modules/.pnpm"), {
					recursive: true,
				});
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"carrier@1.0.0": ["node_modules/carrier"],
							"leaf@1.0.0": ["node_modules/leaf"],
						},
					}),
				);
				if (snapshots)
					await writeFile(
						join(root, "node_modules/.pnpm/lock.yaml"),
						JSON.stringify({
							lockfileVersion: "9.0",
							snapshots,
						}),
					);
				const bindings = await readPnpmLocalBindings(
					join(root, "node_modules"),
				);
				const leaf = join(root, "node_modules/leaf");
				expect(
					bindings(
						join(root, "node_modules/carrier"),
						"leaf",
						{
							directory: leaf,
							location: leaf,
							manifest: { name: "leaf", version: "1.0.0" },
						} as Parameters<typeof bindings>[2],
						() => undefined,
					),
				).toBe(expected);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		[
			"the recorded URL",
			"https://mirror.example.test/helper.tgz",
			true,
		],
		// The owner now requests file:./helper.tgz, which names no URL.
		["a file: request", undefined, false],
	] as const)(
		"binds pnpm's remote record only to %s",
		async (_case, requestedUrl, bound) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-remote-kind-"),
				),
			);
			try {
				const key =
					"helper@https://mirror.example.test/helper.tgz";
				await mkdir(join(root, "node_modules/.pnpm"), {
					recursive: true,
				});
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"carrier@1.0.0": ["node_modules/carrier"],
							[key]: ["node_modules/helper"],
						},
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						snapshots: {
							"carrier@1.0.0": {
								dependencies: {
									helper:
										"https://mirror.example.test/helper.tgz",
								},
							},
							[key]: {},
						},
					}),
				);
				const bindings = await readPnpmLocalBindings(
					join(root, "node_modules"),
				);
				const helper = join(root, "node_modules/helper");
				expect(
					bindings(
						join(root, "node_modules/carrier"),
						"helper",
						{
							directory: helper,
							location: helper,
							manifest: { name: "helper", version: "1.0.0" },
						} as Parameters<typeof bindings>[2],
						() => join(root, "node_modules/carrier/helper.tgz"),
						requestedUrl,
					),
				).toBe(bound);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		["the recorded owner", "1.0.0", false],
		// carrier@2.0.0 replaced the hoisted 1.0.0 that the snapshot describes.
		["a replaced owner", "2.0.0", undefined],
	] as const)(
		"reads a pnpm snapshot without the edge only for %s",
		async (_case, installedVersion, expected) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-stale-owner-"),
				),
			);
			try {
				await writeManifests(root, {
					"node_modules/carrier": {
						name: "carrier",
						version: installedVersion,
						dependencies: { leaf: "file:./leaf.tgz" },
					},
				});
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"carrier@1.0.0": ["node_modules/carrier"],
							"leaf@1.0.0": ["node_modules/leaf"],
						},
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						snapshots: { "carrier@1.0.0": {}, "leaf@1.0.0": {} },
					}),
				);
				const bindings = await readPnpmLocalBindings(
					join(root, "node_modules"),
				);
				const leaf = join(root, "node_modules/leaf");
				expect(
					bindings(
						join(root, "node_modules/carrier"),
						"leaf",
						{
							directory: leaf,
							location: leaf,
							manifest: { name: "leaf", version: "1.0.0" },
						} as Parameters<typeof bindings>[2],
						() => join(root, "node_modules/carrier/leaf.tgz"),
						undefined,
						{ name: "carrier", version: installedVersion },
					),
				).toBe(expected);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("drops an optional Git child whose pnpm slot records a file: archive", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-git-vs-file-")),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					version: "1.0.0",
					dependencies: { carrier: "1.0.0" },
				},
				// carrier now asks for leaf from Git; pnpm nested the old archive.
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: {
						leaf: `github:owner/leaf#${"a".repeat(40)}`,
					},
				},
				"node_modules/carrier/node_modules/leaf": {
					name: "leaf",
					version: "1.0.0",
				},
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
						"leaf@file:leaf.tgz": [
							"node_modules/carrier/node_modules/leaf",
						],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"leaf@file:leaf.tgz": {
							resolution: { tarball: "file:leaf.tgz" },
							version: "1.0.0",
						},
					},
					snapshots: {
						"carrier@1.0.0": {
							optionalDependencies: { leaf: "file:leaf.tgz" },
						},
						"leaf@file:leaf.tgz": { optional: true },
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(graph.some(({ name }) => name === "leaf")).toBe(
				false,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("reads pnpm bindings when a file stands where node_modules/.pnpm belongs", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-folder-is-file-"),
			),
		);
		try {
			await mkdir(join(root, "node_modules"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({ nodeLinker: "isolated" }),
			);
			// An incomplete restore left a file in place of the folder.
			await writeFile(join(root, "node_modules/.pnpm"), "");
			await expect(
				readPnpmLocalBindings(join(root, "node_modules")),
			).resolves.toBeTypeOf("function");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("binds a tarball owner's file: child that pnpm resolves from the project root", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-tarball-owner-"),
			),
		);
		try {
			// The layout and lockfile of a real pnpm 10.34.9 install: carrier from
			// file:vendor/carrier.tgz requires file:./leaf.tgz, which pnpm resolves
			// from the project root because an archive has no folder of its own.
			const store = join(root, "node_modules/.pnpm");
			const carrier = join(
				store,
				"carrier@file+vendor+carrier.tgz/node_modules/carrier",
			);
			const leaf = join(
				store,
				"leaf@file+leaf.tgz/node_modules/leaf",
			);
			await writeManifests(root, {
				"": {
					name: "app",
					version: "1.0.0",
					dependencies: { carrier: "file:vendor/carrier.tgz" },
				},
				[relative(root, carrier)]: {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: "file:./leaf.tgz" },
				},
				[relative(root, leaf)]: {
					name: "leaf",
					version: "1.0.0",
				},
			});
			await symlink(leaf, join(carrier, "../leaf"), "dir");
			await symlink(
				carrier,
				join(root, "node_modules/carrier"),
				"dir",
			);
			await writeFile(
				join(root, "leaf.tgz"),
				await packed(leaf),
			);
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "isolated",
					virtualStoreDir: ".pnpm",
					virtualStoreDirMaxLength: 120,
				}),
			);
			await writeFile(
				join(store, "lock.yaml"),
				[
					"lockfileVersion: '9.0'",
					"importers:",
					"  .:",
					"    dependencies:",
					"      carrier:",
					"        specifier: file:vendor/carrier.tgz",
					"        version: file:vendor/carrier.tgz",
					"packages:",
					"  carrier@file:vendor/carrier.tgz:",
					"    resolution: {integrity: sha512-carrier, tarball: file:vendor/carrier.tgz}",
					"    version: 1.0.0",
					"  leaf@file:leaf.tgz:",
					"    resolution: {integrity: sha512-leaf, tarball: file:leaf.tgz}",
					"    version: 1.0.0",
					"snapshots:",
					"  carrier@file:vendor/carrier.tgz:",
					"    dependencies:",
					"      leaf: file:leaf.tgz",
					"  leaf@file:leaf.tgz: {}",
					"",
				].join("\n"),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				{
					resolve: () =>
						Promise.reject(
							new Error("must use installed local sources"),
						),
				},
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: leaf,
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps pnpm's remote tarball copy local when a registry range reaches it", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-remote-for-range-"),
			),
		);
		try {
			const url = "https://mirror.example.test/leaf.tgz";
			const key = `leaf@${url}`;
			const app = join(root, "app");
			// npm installed carrier in the app; pnpm hoisted a remote tarball leaf.
			await writeManifests(root, {
				app: {
					name: "app",
					version: "1.0.0",
					dependencies: { carrier: "1.0.0" },
				},
				"app/node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: "^1" },
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: { [key]: ["node_modules/leaf"] },
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						[key]: {
							resolution: { tarball: url },
							version: "1.0.0",
						},
					},
					snapshots: { [key]: {} },
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${app}/`),
				new Set(["carrier"]),
				{
					// The registry's leaf@1.0.0 can hold other code than the tarball.
					resolve: (name, range) =>
						name === "leaf"
							? Promise.reject(
									new Error("leaf must stay installed"),
								)
							: registryStub().resolve(name, range),
				},
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: join(root, "node_modules/leaf"),
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	// pnpm 10.33.2 (probe) records http://LocalHost:47811/./leaf.tgz?x=1 as
	// the WHATWG URL http://localhost:47811/leaf.tgz?x=1; npm keeps the spelling.
	it.each([
		{
			recorded: "http://localhost:47811/leaf.tgz?x=1",
			same: true,
		},
		{
			recorded: "http://localhost:47811/leaf.tgz?x=2",
			same: false,
		},
		{
			recorded: "http://localhost:47811/other/leaf.tgz?x=1",
			same: false,
		},
	])(
		"matches a remote tarball request against pnpm's normalized record ($recorded)",
		async ({ recorded, same }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-pnpm-remote-url-")),
			);
			try {
				const key = `leaf@${recorded}`;
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "file:./carrier" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						dependencies: {
							leaf: "http://LocalHost:47811/./leaf.tgz?x=1",
						},
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"carrier@file:carrier": ["node_modules/carrier"],
							[key]: ["node_modules/leaf"],
						},
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							"carrier@file:carrier": {
								resolution: {
									directory: "carrier",
									type: "directory",
								},
							},
							[key]: {
								resolution: { tarball: recorded },
								version: "1.0.0",
							},
						},
						snapshots: {
							"carrier@file:carrier": {
								dependencies: { leaf: recorded },
							},
							[key]: {},
						},
					}),
				);
				const resolving = resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				if (same)
					expect(
						(await resolving).find(
							({ name }) => name === "leaf",
						),
					).toMatchObject({
						localDirectory: join(root, "node_modules/leaf"),
					});
				else await expect(resolving).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	// On Windows chmod leaves a file readable.
	it.skipIf(windows)(
		"pins a registry package beside a pnpm lockfile it cannot read",
		async () => {
			// Root reads every file; the unreadable case needs an ordinary user.
			if (process.getuid?.() === 0) return;
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-unreadable-lock-"),
				),
			);
			const lock = join(root, "node_modules/.pnpm/lock.yaml");
			try {
				await writeManifests(root, {
					"": { name: "app", dependencies: { ms: "2.1.3" } },
					"node_modules/ms": { name: "ms", version: "2.1.3" },
				});
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"ms@2.1.3": ["node_modules/ms"],
						},
					}),
				);
				await writeFile(lock, "lockfileVersion: '9.0'\n");
				await chmod(lock, 0o000);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["ms"]),
					registryStub(),
				);
				expect(
					graph.find(({ name }) => name === "ms"),
				).toMatchObject({
					resolved: "https://registry.example.test/ms-2.1.3.tgz",
				});
			} finally {
				await chmod(lock, 0o644).catch(() => undefined);
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		// A tag's tarball is a plain remote tarball.
		["a tag", "refs/tags/v1.0.0", false, true],
		// pnpm 10.34.9 records a direct tarball request without gitHosted.
		["a commit", "1".repeat(40), false, true],
		// A gitHosted record is pnpm's record of a Git dependency.
		["a commit marked gitHosted", "1".repeat(40), true, false],
	] as const)(
		"reads a GitHub codeload tarball of %s as a remote origin only when it is no Git record",
		async (_case, ref, gitHosted, remote) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-codeload-tag-"),
				),
			);
			try {
				const url = `https://codeload.github.com/owner/leaf/tar.gz/${ref}`;
				const key = `leaf@${url}`;
				await mkdir(join(root, "node_modules/.pnpm"), {
					recursive: true,
				});
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: { [key]: ["node_modules/leaf"] },
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							[key]: {
								resolution: {
									tarball: url,
									...(gitHosted ? { gitHosted } : {}),
								},
								version: "1.0.0",
							},
						},
						snapshots: { [key]: {} },
					}),
				);
				const bindings = await readPnpmLocalBindings(
					join(root, "node_modules"),
				);
				const leaf = join(root, "node_modules/leaf");
				const manifest = { name: "leaf", version: "1.0.0" };
				expect(bindings.remoteOrigin(leaf, leaf, manifest)).toBe(
					remote ? url : undefined,
				);
				// A Git request for the commit still reads the record as Git.
				expect(bindings.gitOrigin(leaf, leaf, manifest)).toBe(
					ref.startsWith("refs/")
						? undefined
						: `github:owner/leaf#${ref}`,
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("checks an overridden local edge's source from the override root for another consumer", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-provenance-override-base-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: { carrier: "1.0.0", provider: "1.0.0" },
					// npm resolves the overridden request from the app root.
					overrides: {
						carrier: { leaf: "file:./vendor/leaf.tgz" },
					},
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: "^1" },
				},
				"node_modules/provider": {
					name: "provider",
					version: "1.0.0",
					dependencies: { leaf: "^1.0.0" },
				},
				// The hoisted fork matches the app's tarball, and no lockfile records it.
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			await writeFile(
				join(root, "node_modules/leaf/index.js"),
				"module.exports = 'fork';",
			);
			await mkdir(join(root, "vendor"));
			await writeFile(
				join(root, "vendor/leaf.tgz"),
				await packed(join(root, "node_modules/leaf")),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["provider"]),
				{
					resolve: (name, range) =>
						name === "leaf"
							? Promise.reject(
									new Error("leaf must stay installed"),
								)
							: registryStub().resolve(name, range),
				},
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: join(root, "node_modules/leaf"),
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([true, false])(
		"skips an optional local child without a version, and rejects a required one (optional: %s)",
		async (optional) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-versionless-local-child-"),
				),
			);
			try {
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						[optional ? "optionalDependencies" : "dependencies"]:
							{
								leaf: "file:./leaf.tgz",
							},
					},
					// The installed child's manifest records no version.
					"node_modules/carrier/node_modules/leaf": {
						name: "leaf",
					},
				});
				const planning = resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				if (optional)
					expect(
						(await planning).some(({ name }) => name === "leaf"),
					).toBe(false);
				else await expect(planning).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps an npm remote tarball copy local for another consumer's registry range", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-remote-provenance-consumer-"),
			),
		);
		try {
			const url = "https://mirror.example.test/leaf.tgz";
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: { carrier: "1.0.0", provider: "1.0.0" },
				},
				// carrier asked for the tarball; provider reaches the same hoisted copy.
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: url },
				},
				"node_modules/provider": {
					name: "provider",
					version: "1.0.0",
					dependencies: { leaf: "^1.0.0" },
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			const before = new Date(Date.now() - 60_000);
			for (const folder of [
				"node_modules",
				"node_modules/carrier",
				"node_modules/provider",
				"node_modules/leaf",
			])
				await utimes(join(root, folder), before, before);
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/carrier": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/carrier-1.0.0.tgz",
							dependencies: { leaf: url },
						},
						"node_modules/provider": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/provider-1.0.0.tgz",
							dependencies: { leaf: "^1.0.0" },
						},
						"node_modules/leaf": {
							version: "1.0.0",
							resolved: url,
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["provider"]),
				{
					// The registry's leaf@1.0.0 can hold other code than the tarball.
					resolve: (name, range) =>
						name === "leaf"
							? Promise.reject(
									new Error("leaf must stay installed"),
								)
							: registryStub().resolve(name, range),
				},
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: join(root, "node_modules/leaf"),
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("ignores a non-string pnpm source directory", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-directory-false-"),
			),
		);
		try {
			await mkdir(join(root, "node_modules/.pnpm"), {
				recursive: true,
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@file:carrier": ["node_modules/carrier"],
						"leaf@file:leaf.tgz": ["node_modules/leaf"],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@file:carrier": {
							resolution: { directory: false },
						},
					},
					snapshots: {
						"carrier@file:carrier": {
							optionalDependencies: { leaf: "file:leaf.tgz" },
						},
						"leaf@file:leaf.tgz": { optional: true },
					},
				}),
			);
			const bindings = await readPnpmLocalBindings(
				join(root, "node_modules"),
			);
			const leaf = join(root, "node_modules/leaf");
			expect(() =>
				bindings(
					join(root, "node_modules/carrier"),
					"leaf",
					{
						directory: leaf,
						location: leaf,
						manifest: { name: "leaf", version: "1.0.0" },
					} as Parameters<typeof bindings>[2],
					(base) => join(base, "leaf.tgz"),
				),
			).not.toThrow();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("reads a shared-store key's version from the lockfile that located it", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-shared-key-version-"),
			),
		);
		try {
			const key = "leaf@file:leaf.tgz";
			const leaf = join(
				root,
				"store/v10/links/@/leaf/1.0.0/hash/node_modules/leaf",
			);
			await writeManifests(root, {
				[relative(root, leaf)]: {
					name: "leaf",
					version: "1.0.0",
				},
			});
			// The outer project links leaf; the nested app records the same key
			// for another archive at 2.0.0 and links nothing.
			for (const [modules, linked, version] of [
				[join(root, "app/node_modules"), false, "2.0.0"],
				[join(root, "node_modules"), true, "1.0.0"],
			] as const) {
				await mkdir(join(modules, ".pnpm"), { recursive: true });
				const store = relative(
					modules,
					join(root, "store/v10/links"),
				);
				await writeFile(
					join(modules, ".modules.yaml"),
					JSON.stringify({
						nodeLinker: "isolated",
						virtualStoreDir: store,
					}),
				);
				if (linked)
					await symlink(leaf, join(modules, "leaf"), "dir");
				await writeFile(
					join(modules, ".pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						importers: {
							".": linked
								? {
										dependencies: {
											leaf: {
												specifier: "file:leaf.tgz",
												version: "file:leaf.tgz",
											},
										},
									}
								: {},
						},
						packages: {
							[key]: {
								resolution: { tarball: "file:leaf.tgz" },
								version,
							},
						},
						snapshots: { [key]: {} },
					}),
				);
			}
			const bindings = await readPnpmInstallationBindings([
				join(root, "app/node_modules"),
				join(root, "node_modules"),
			]);
			expect(bindings.keyOf(leaf, leaf)).toBe(key);
			expect(bindings.versionOfAt(key, leaf, leaf)).toBe(
				"1.0.0",
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("applies the overrides of the shared-store installation that records the package", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-shared-overrides-"),
			),
		);
		try {
			const links = join(root, "store/v10/links/@");
			const top = join(links, "top/1.0.0/hash/node_modules");
			const carrier = join(
				links,
				"carrier/1.0.0/hash/node_modules",
			);
			const leaf = join(links, "leaf/2.0.0/hash/node_modules");
			// pnpm applied the outer project's carrier>leaf rule while reading
			// carrier, whose manifest still declares ^1.
			await writeManifests(root, {
				"": { name: "outer", dependencies: { top: "1.0.0" } },
				app: { name: "app", version: "1.0.0" },
				[relative(root, join(top, "top"))]: {
					name: "top",
					version: "1.0.0",
					dependencies: { carrier: "1.0.0" },
				},
				[relative(root, join(carrier, "carrier"))]: {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: "^1.0.0" },
				},
				[relative(root, join(leaf, "leaf"))]: {
					name: "leaf",
					version: "2.0.0",
				},
			});
			await symlink(
				join(leaf, "leaf"),
				join(carrier, "leaf"),
				"dir",
			);
			await symlink(
				join(carrier, "carrier"),
				join(top, "carrier"),
				"dir",
			);
			// Only the outer project's lockfile records carrier and the rule.
			for (const [modules, outer] of [
				[join(root, "node_modules"), true],
				[join(root, "app/node_modules"), false],
			] as const) {
				await mkdir(join(modules, ".pnpm"), { recursive: true });
				await writeFile(
					join(modules, ".modules.yaml"),
					JSON.stringify({
						nodeLinker: "isolated",
						virtualStoreDir: relative(
							modules,
							join(root, "store/v10/links"),
						),
					}),
				);
				await writeFile(
					join(modules, ".pnpm/lock.yaml"),
					JSON.stringify(
						outer
							? {
									lockfileVersion: "9.0",
									overrides: { "carrier>leaf": "2.0.0" },
									importers: {
										".": {
											dependencies: {
												top: {
													specifier: "1.0.0",
													version: "1.0.0",
												},
											},
										},
									},
									packages: {
										"top@1.0.0": {
											resolution: { integrity: "sha512-top" },
										},
										"carrier@1.0.0": {
											resolution: {
												integrity: "sha512-carrier",
											},
										},
										"leaf@2.0.0": {
											resolution: { integrity: "sha512-leaf" },
										},
									},
									snapshots: {
										"top@1.0.0": {
											dependencies: { carrier: "1.0.0" },
										},
										"carrier@1.0.0": {
											dependencies: { leaf: "2.0.0" },
										},
										"leaf@2.0.0": {},
									},
								}
							: {
									lockfileVersion: "9.0",
									importers: { ".": {} },
								},
					),
				);
			}
			await symlink(
				join(top, "top"),
				join(root, "node_modules/top"),
				"dir",
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/app/`),
				new Set(["top"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({ version: "2.0.0" });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("ignores pnpm Git and tarball resolutions with non-string fields", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-bad-resolution-"),
			),
		);
		try {
			const gitKey = `leaf@git+https://git.example.test/leaf.git#${"a".repeat(40)}`;
			const tarKey =
				"other@https://mirror.example.test/other.tgz";
			await mkdir(join(root, "node_modules/.pnpm"), {
				recursive: true,
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						[gitKey]: ["node_modules/leaf"],
						[tarKey]: ["node_modules/other"],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						[gitKey]: {
							resolution: {
								type: "git",
								repo: true,
								commit: "a".repeat(40),
							},
							version: "1.0.0",
						},
						[tarKey]: {
							resolution: { tarball: 42 },
							version: "1.0.0",
						},
					},
					snapshots: { [gitKey]: {}, [tarKey]: {} },
				}),
			);
			const bindings = await readPnpmLocalBindings(
				join(root, "node_modules"),
			);
			const leaf = join(root, "node_modules/leaf");
			const other = join(root, "node_modules/other");
			expect(
				bindings.gitOrigin(leaf, leaf, {
					name: "leaf",
					version: "1.0.0",
				}),
			).toBeUndefined();
			// The key itself still names the requested URL.
			expect(
				bindings.remoteOrigin(other, other, {
					name: "other",
					version: "1.0.0",
				}),
			).toBe("https://mirror.example.test/other.tgz");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("reads pnpm's current project lockfile over a leftover store lockfile", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-leftover-store-lock-"),
			),
		);
		try {
			await writeManifests(root, {
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			await mkdir(join(root, "node_modules/.vs"));
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					virtualStoreDir: ".vs",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
						"leaf@file:leaf.tgz": ["node_modules/leaf"],
					},
				}),
			);
			const lockfile = (edges: Record<string, string>) =>
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"leaf@file:leaf.tgz": {
							resolution: { tarball: "file:leaf.tgz" },
							version: "1.0.0",
						},
					},
					snapshots: {
						"carrier@1.0.0": { optionalDependencies: edges },
						"leaf@file:leaf.tgz": { optional: true },
					},
				});
			// An older pnpm left a store lockfile without the edge; pnpm 10.34.9
			// writes the current one under node_modules/.pnpm.
			await writeFile(
				join(root, "node_modules/.vs/lock.yaml"),
				lockfile({}),
			);
			const before = new Date(Date.now() - 60_000);
			await utimes(
				join(root, "node_modules/.vs/lock.yaml"),
				before,
				before,
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				lockfile({ leaf: "file:leaf.tgz" }),
			);
			const bindings = await readPnpmLocalBindings(
				join(root, "node_modules"),
			);
			const leaf = join(root, "node_modules/leaf");
			expect(
				bindings(
					join(root, "node_modules/carrier"),
					"leaf",
					{
						directory: leaf,
						location: leaf,
						manifest: { name: "leaf", version: "1.0.0" },
					} as Parameters<typeof bindings>[2],
					() => join(root, "leaf.tgz"),
				),
			).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("skips an optional local child whose manifest cannot be read", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-optional-malformed-manifest-"),
			),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { leaf: "file:./leaf.tgz" },
				},
			});
			await mkdir(
				join(root, "node_modules/carrier/node_modules/leaf"),
				{
					recursive: true,
				},
			);
			await writeFile(
				join(
					root,
					"node_modules/carrier/node_modules/leaf/package.json",
				),
				"{ not json",
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(graph.some(({ name }) => name === "leaf")).toBe(
				false,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("pins an optional registry child from the lock when its installed copy has no version", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-optional-versionless-registry-"),
			),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { leaf: "^1" },
				},
				// The installed child's manifest records no version.
				"node_modules/carrier/node_modules/leaf": {
					name: "leaf",
				},
			});
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app" },
						"node_modules/carrier": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/carrier-1.0.0.tgz",
							optionalDependencies: { leaf: "^1" },
						},
						"node_modules/carrier/node_modules/leaf": {
							version: "1.0.0",
							// A mirror the registry stub does not use, so only the
							// lock pin can name it.
							resolved:
								"https://mirror.example.test/leaf-1.0.0.tgz",
							integrity: "sha512-mirror",
							optional: true,
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				version: "1.0.0",
				resolved: "https://mirror.example.test/leaf-1.0.0.tgz",
				optional: true,
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("takes no evidence from an older pnpm lockfile when the newer one is truncated", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-newer-truncated-lock-"),
			),
		);
		try {
			await mkdir(join(root, "node_modules/.vs"), {
				recursive: true,
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					virtualStoreDir: ".vs",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
						"leaf@file:leaf.tgz": ["node_modules/leaf"],
					},
				}),
			);
			// The older store lockfile records the edge; the newer project one
			// was cut short while pnpm wrote it.
			await writeFile(
				join(root, "node_modules/.vs/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"leaf@file:leaf.tgz": {
							resolution: { tarball: "file:leaf.tgz" },
							version: "1.0.0",
						},
					},
					snapshots: {
						"carrier@1.0.0": {
							optionalDependencies: { leaf: "file:leaf.tgz" },
						},
						"leaf@file:leaf.tgz": { optional: true },
					},
				}),
			);
			const before = new Date(Date.now() - 60_000);
			await utimes(
				join(root, "node_modules/.vs/lock.yaml"),
				before,
				before,
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				"{ truncated",
			);
			const bindings = await readPnpmLocalBindings(
				join(root, "node_modules"),
			);
			const leaf = join(root, "node_modules/leaf");
			expect(
				bindings(
					join(root, "node_modules/carrier"),
					"leaf",
					{
						directory: leaf,
						location: leaf,
						manifest: { name: "leaf", version: "1.0.0" },
					} as Parameters<typeof bindings>[2],
					() => join(root, "leaf.tgz"),
				),
			).toBeUndefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["unreadable", "rewritten during the read"] as const)(
		"takes no evidence from an older pnpm lockfile when the newer one is %s",
		async (mode) => {
			// On Windows chmod leaves a file readable.
			if (
				mode === "unreadable" &&
				(windows || process.getuid?.() === 0)
			)
				return;
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-pnpm-newer-lock-")),
			);
			const projectLock = join(
				root,
				"node_modules/.pnpm/lock.yaml",
			);
			const handle = await open(join(root));
			const prototype = Object.getPrototypeOf(handle) as {
				readFile: (...args: unknown[]) => Promise<unknown>;
			};
			await handle.close();
			const readFile = prototype.readFile;
			try {
				await mkdir(join(root, "node_modules/.vs"), {
					recursive: true,
				});
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						virtualStoreDir: ".vs",
						hoistedLocations: {
							"carrier@1.0.0": ["node_modules/carrier"],
							"leaf@file:leaf.tgz": ["node_modules/leaf"],
						},
					}),
				);
				const record = JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"leaf@file:leaf.tgz": {
							resolution: { tarball: "file:leaf.tgz" },
							version: "1.0.0",
						},
					},
					snapshots: {
						"carrier@1.0.0": {
							optionalDependencies: { leaf: "file:leaf.tgz" },
						},
						"leaf@file:leaf.tgz": { optional: true },
					},
				});
				// Only the older store lockfile records the edge.
				await writeFile(
					join(root, "node_modules/.vs/lock.yaml"),
					record,
				);
				await utimes(
					join(root, "node_modules/.vs/lock.yaml"),
					new Date(Date.now() - 30_000),
					new Date(Date.now() - 30_000),
				);
				await writeFile(
					projectLock,
					JSON.stringify({ lockfileVersion: "9.0" }),
				);
				let rewrites = 0;
				if (mode === "unreadable")
					await chmod(projectLock, 0o000);
				else {
					// pnpm rewrites the project lockfile in place while it is read:
					// the time taken before reading is older than the store's.
					const old = new Date(Date.now() - 60_000);
					await utimes(projectLock, old, old);
					prototype.readFile = async function (
						this: unknown,
						...args: unknown[]
					) {
						const text = await readFile.apply(this, args);
						if (
							String(text).includes('"lockfileVersion":"9.0"}')
						) {
							await utimes(projectLock, new Date(), new Date());
							rewrites++;
						}
						return text;
					};
				}
				const bindings = await readPnpmLocalBindings(
					join(root, "node_modules"),
				);
				const leaf = join(root, "node_modules/leaf");
				expect(
					bindings(
						join(root, "node_modules/carrier"),
						"leaf",
						{
							directory: leaf,
							location: leaf,
							manifest: { name: "leaf", version: "1.0.0" },
						} as Parameters<typeof bindings>[2],
						() => join(root, "leaf.tgz"),
					),
				).toBeUndefined();
				if (mode !== "unreadable")
					expect(rewrites).toBeGreaterThan(0);
			} finally {
				prototype.readFile = readFile;
				await chmod(projectLock, 0o644).catch(() => {});
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("skips an unreadable optional child below a lock-only parent", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-lock-only-unreadable-child-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					version: "1.0.0",
					dependencies: { top: "1.0.0" },
				},
				"node_modules/top": {
					name: "top",
					version: "1.0.0",
					optionalDependencies: { carrier: "1.0.0" },
				},
			});
			// The optional child's installed manifest cannot be read.
			await mkdir(join(root, "node_modules/leaf"), {
				recursive: true,
			});
			await writeFile(
				join(root, "node_modules/leaf/package.json"),
				"{ not json",
			);
			// carrier exists only in package-lock.json.
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app", version: "1.0.0" },
						"node_modules/top": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/top-1.0.0.tgz",
							optionalDependencies: { carrier: "1.0.0" },
						},
						"node_modules/carrier": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/carrier-1.0.0.tgz",
							optional: true,
							optionalDependencies: { leaf: "file:./leaf.tgz" },
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["top"]),
				registryStub(),
			);
			expect(graph.some(({ name }) => name === "leaf")).toBe(
				false,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("ignores a stale npm row for a declarer that pnpm links into its slot", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-linked-declarer-row-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: {
						carrier: "workspace:*",
						provider: "1.0.0",
					},
				},
				"packages/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: "file:./leaf.tgz" },
				},
				"node_modules/provider": {
					name: "provider",
					version: "1.0.0",
					dependencies: { leaf: "^1.0.0" },
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
				fork: { name: "leaf", version: "1.0.0" },
			});
			await symlink(
				join(root, "packages/carrier"),
				join(root, "node_modules/carrier"),
				"dir",
			);
			// Only the stale npm row's removed archive folder holds a matching leaf.
			await mkdir(join(root, "vendor"));
			await writeFile(
				join(root, "vendor/leaf.tgz"),
				await packed(join(root, "fork")),
			);
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app" },
						"packages/carrier": {
							version: "1.0.0",
							resolved: "file:vendor/carrier.tgz",
						},
					},
				}),
			);
			// pnpm manages the installation now.
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["provider"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				resolved: "https://registry.example.test/leaf-1.0.0.tgz",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("ignores a non-string pnpm snapshot reference", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-numeric-reference-"),
			),
		);
		try {
			await mkdir(join(root, "node_modules/.pnpm"), {
				recursive: true,
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
						"leaf@1.0.0": ["node_modules/leaf"],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				[
					"lockfileVersion: '9.0'",
					"snapshots:",
					"  carrier@1.0.0:",
					"    optionalDependencies:",
					"      leaf: 1",
					"  leaf@1.0.0: {}",
					"",
				].join("\n"),
			);
			const bindings = await readPnpmLocalBindings(
				join(root, "node_modules"),
			);
			const leaf = join(root, "node_modules/leaf");
			expect(
				bindings(
					join(root, "node_modules/carrier"),
					"leaf",
					{
						directory: leaf,
						location: leaf,
						manifest: { name: "leaf", version: "1.0.0" },
					} as Parameters<typeof bindings>[2],
					() => undefined,
				),
			).toBe(false);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("skips malformed pnpm hoisted locations", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-hoisted-malformed-"),
			),
		);
		try {
			await mkdir(join(root, "node_modules/.pnpm"), {
				recursive: true,
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				"nodeLinker: hoisted\nhoistedLocations:\n  pkg@1.0.0: false\n  ok@1.0.0:\n    - node_modules/ok\n",
			);
			const locators = await readPnpmHoistedLocators(
				join(root, "node_modules"),
			);
			expect([...locators]).toEqual([
				[join(root, "node_modules/ok"), "ok@1.0.0"],
			]);
			await expect(
				readPnpmLocalBindings(join(root, "node_modules")),
			).resolves.toBeTypeOf("function");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("reads a pnpm patch of the package itself, not of a peer", () => {
		expect(
			pnpmPatched("dep@1.0.0(patch_hash=abc)(peer@1.0.0)"),
		).toBe(true);
		expect(
			pnpmPatched("carrier@1.0.0(peer@2.0.0(patch_hash=abc))"),
		).toBe(false);
		expect(pnpmPatched("dep@1.0.0")).toBe(false);
	});

	it("keeps a package whose peer pnpm patched as its registry copy", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-peer-patched-")),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
				},
			});
			// Only the peer carries the patch; carrier's own contents are the registry's.
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0(peer@2.0.0(patch_hash=abc123))": [
							"node_modules/carrier",
						],
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "carrier"),
			).toMatchObject({
				resolved:
					"https://registry.example.test/carrier-1.0.0.tgz",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not read stale pnpm hoisted metadata as the folder's registry install", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-stale-hoisted-"),
			),
		);
		try {
			await mkdir(join(root, "node_modules/.pnpm"), {
				recursive: true,
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"widget@1.0.0": ["node_modules/widget"],
					},
				}),
			);
			const bindings = await readPnpmLocalBindings(
				join(root, "node_modules"),
			);
			const slot = join(root, "node_modules/widget");
			// widget@2.0.0 replaced the recorded 1.0.0 without pnpm.
			expect(
				bindings.registryInstall(slot, slot, {
					name: "widget",
					version: "2.0.0",
				}),
			).toBe(false);
			expect(
				bindings.registryInstall(slot, slot, {
					name: "widget",
					version: "1.0.0",
				}),
			).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("reads pnpm keys through a virtual store reached by a link", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-linked-store-")),
		);
		try {
			const real = join(root, "real-store");
			const leaf = join(real, "leaf@1.0.0/node_modules/leaf");
			await writeManifests(root, {
				[relative(root, leaf)]: {
					name: "leaf",
					version: "1.0.0",
				},
			});
			await symlink(real, join(root, "store-link"), "dir");
			await mkdir(join(root, "node_modules"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "isolated",
					virtualStoreDir: join(root, "store-link"),
				}),
			);
			await writeFile(
				join(real, "lock.yaml"),
				JSON.stringify({ snapshots: { "leaf@1.0.0": {} } }),
			);
			const bindings = await readPnpmLocalBindings(
				join(root, "node_modules"),
			);
			expect(bindings.keyOf(leaf, leaf)).toBe("leaf@1.0.0");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not take stale pnpm hoisted metadata as a replacement's local origin", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-stale-local-locator-"),
			),
		);
		try {
			// widget@2.0.0 from the registry replaced the recorded local 1.0.0.
			await writeManifests(root, {
				"": { name: "app", dependencies: { widget: "2.0.0" } },
				"node_modules/widget": {
					name: "widget",
					version: "2.0.0",
				},
			});
			const key = "widget@file:../widget.tgz";
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: { [key]: ["node_modules/widget"] },
				}),
			);
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					packages: {
						[key]: {
							version: "1.0.0",
							resolution: { tarball: "file:../widget.tgz" },
						},
					},
					snapshots: { [key]: {} },
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["widget"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "widget"),
			).toMatchObject({
				resolved:
					"https://registry.example.test/widget-2.0.0.tgz",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("skips an optional file: child that pnpm records as a registry install", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-optional-pnpm-registry-"),
			),
		);
		try {
			const app = join(root, "app");
			// npm installed carrier; pnpm hoisted a registry leaf with the same bytes.
			await writeManifests(root, {
				app: {
					name: "app",
					version: "1.0.0",
					dependencies: { carrier: "1.0.0" },
				},
				"app/node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { leaf: "file:./leaf.tgz" },
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
				fork: { name: "leaf", version: "1.0.0" },
			});
			await writeFile(
				join(app, "node_modules/carrier/leaf.tgz"),
				await packed(join(root, "fork")),
			);
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"leaf@1.0.0": ["node_modules/leaf"],
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${app}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(graph.some(({ name }) => name === "leaf")).toBe(
				false,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not take a pnpm patch recorded for another version as the installed copy's", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-stale-patch-")),
		);
		try {
			// dep@2.0.0 replaced the patched 1.0.0 without pnpm.
			await writeManifests(root, {
				"": { name: "app", dependencies: { dep: "2.0.0" } },
				"node_modules/dep": { name: "dep", version: "2.0.0" },
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"dep@1.0.0(patch_hash=abc123)": ["node_modules/dep"],
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["dep"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "dep"),
			).toMatchObject({
				resolved: "https://registry.example.test/dep-2.0.0.tgz",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not take pnpm's Git record of another package as the folder's", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-git-other-name-"),
			),
		);
		try {
			const key = `widget@https://codeload.github.com/owner/widget/tar.gz/${"a".repeat(40)}`;
			await mkdir(join(root, "node_modules/.pnpm"), {
				recursive: true,
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: { [key]: ["node_modules/widget"] },
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					packages: {
						[key]: {
							version: "1.0.0",
							resolution: {
								tarball: key.slice("widget@".length),
							},
						},
					},
				}),
			);
			const bindings = await readPnpmLocalBindings(
				join(root, "node_modules"),
			);
			const slot = join(root, "node_modules/widget");
			expect(
				bindings.gitOrigin(slot, slot, {
					name: "other",
					version: "1.0.0",
				}),
			).toBeUndefined();
			expect(
				bindings.gitOrigin(slot, slot, {
					name: "widget",
					version: "1.0.0",
				}),
			).toBe(`github:owner/widget#${"a".repeat(40)}`);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("reads pnpm bindings beside a truncated current lockfile", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-truncated-lock-"),
			),
		);
		try {
			await mkdir(join(root, "node_modules/.pnpm"), {
				recursive: true,
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "isolated",
					virtualStoreDir: ".pnpm",
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				"packages: [\n",
			);
			await expect(
				readPnpmLocalBindings(join(root, "node_modules")),
			).resolves.toBeTypeOf("function");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	// npm's arborist 8 loads an unparseable lockfile as empty, and pnpm never
	// reads one, so neither install takes evidence from it.
	it.each(["npm", "pnpm"])(
		"plans a %s installation beside a truncated package-lock.json",
		async (manager) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-truncated-npm-lock-"),
				),
			);
			try {
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "^1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
					},
				});
				if (manager === "pnpm")
					await writeFile(
						join(root, "node_modules/.modules.yaml"),
						JSON.stringify({
							nodeLinker: "hoisted",
							hoistedLocations: {
								"carrier@1.0.0": ["node_modules/carrier"],
							},
						}),
					);
				await writeFile(
					join(root, "package-lock.json"),
					'{"lockfileVersion": 3, "packages": {',
				);
				const graph = await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				expect(
					graph.find(({ name }) => name === "carrier"),
				).toMatchObject({ version: "1.0.0" });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("reads a pnpm global store whose lockfile has an empty dependency value", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-null-ref-")),
		);
		try {
			await mkdir(join(root, "node_modules/.pnpm"), {
				recursive: true,
			});
			await mkdir(join(root, "store/links"), {
				recursive: true,
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({ virtualStoreDir: "../store/links" }),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				"importers:\n  .:\n    dependencies:\n      leaf:\n",
			);
			await expect(
				readPnpmLocalBindings(join(root, "node_modules")),
			).resolves.toBeTypeOf("function");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("reads an old GNU tar header without a ustar filename prefix", () => {
		const archive = tarball(
			[
				[
					"package/package.json",
					'{"name":"leaf","version":"1.0.0"}',
				],
			],
			false,
		);
		// GNU magic, and an access time where ustar keeps the prefix.
		archive.write("ustar  \0", 257, "latin1");
		archive.write("14672233741\0", 345, "latin1");
		archive.fill(" ", 148, 156);
		let sum = 0;
		for (let index = 0; index < 512; index++)
			sum += archive[index]!;
		archive.write(
			`${sum.toString(8).padStart(6, "0")}\0 `,
			148,
			"latin1",
		);
		expect(readPackedManifest(archive)).toMatchObject({
			name: "leaf",
		});
	});

	it.each(["linux", "win32"] as const)(
		"applies npm's ignore-file rename to tar names as node-tar reads them on %s",
		async (platform) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-tar-ignore-names-"),
				),
			);
			const original = Object.getOwnPropertyDescriptor(
				process,
				"platform",
			)!;
			try {
				const manifest = '{"name":"leaf","version":"1.0.0"}';
				const archive = tarball(
					[
						["package\\package.json", manifest],
						["package\\sub\\.gitignore", "dist"],
					],
					false,
				);
				// On Windows npm extracts sub/.npmignore; elsewhere the backslashes
				// stay in one top-level name, which leaves nothing of the package.
				await writeFile(join(root, "package.json"), manifest);
				await mkdir(join(root, "sub"));
				await writeFile(join(root, "sub/.npmignore"), "dist");
				Object.defineProperty(process, "platform", {
					value: platform,
				});
				expect(await installedFromArchive(archive, root)).toBe(
					platform === "win32",
				);
			} finally {
				Object.defineProperty(process, "platform", original);
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([0, 1])(
		"reads a tar that ends cleanly after %i zero blocks, as node-tar does",
		(zeroBlocks) => {
			const manifest = '{"name":"leaf","version":"1.0.0"}';
			const archive = Buffer.concat([
				tarball(
					[["package/package.json", manifest]],
					false,
				).subarray(0, -1024),
				Buffer.alloc(512 * zeroBlocks),
			]);
			expect(readPackedManifest(archive)).toMatchObject({
				name: "leaf",
			});
		},
	);

	it.each(["5", "0"])(
		"reads a directory header of type %s as bodiless, as node-tar does",
		(type) => {
			const block = (
				name: string,
				size: number,
				kind: string,
			) => {
				const header = Buffer.alloc(512);
				header.write(name, 0);
				header.write("0000755\0", 100);
				header.write(
					`${size.toString(8).padStart(11, "0")}\0`,
					124,
				);
				header.write(kind, 156);
				header.write("ustar\0", 257);
				header.write("00", 263);
				header.fill(" ", 148, 156);
				let sum = 0;
				for (const byte of header) sum += byte;
				header.write(
					`${sum.toString(8).padStart(6, "0")}\0 `,
					148,
				);
				return header;
			};
			const manifest = Buffer.from(
				'{"name":"leaf","version":"1.0.0"}',
			);
			// Some tar writers record a directory's stat size; node-tar 6.2.1
			// reads the next block as the following header.
			const archive = Buffer.concat([
				block("package/dir/", 512, type),
				block("package/package.json", manifest.length, "0"),
				Buffer.concat([
					manifest,
					Buffer.alloc(512 - manifest.length),
				]),
				Buffer.alloc(1024),
			]);
			expect(readPackedManifest(archive)).toMatchObject({
				name: "leaf",
			});
		},
	);

	// node-tar 6.2.1 (probe) strips the first component, but for an absolute
	// name it then takes the original name without its root instead.
	it.each([
		["//package.json", "leaf"],
		["/package.json", "leaf"],
		["//package/package.json", undefined],
	])(
		"reads the manifest of an absolute entry %s as node-tar extracts it",
		(name, manifestName) => {
			const archive = tarball([
				[name, '{"name":"leaf","version":"1.0.0"}'],
			]);
			expect(readPackedManifest(archive)?.name).toBe(
				manifestName,
			);
		},
	);

	it("does not count an entry that npm skips after stripping the first component", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-tar-doubled-root-")),
		);
		try {
			const manifest = '{"name":"leaf","version":"1.0.0"}';
			// node-tar 6.2.1 strips package//package.json to /package.json and
			// skips it as escaping the extraction folder.
			const archive = tarball([
				["package//package.json", manifest],
				["package/index.js", "module.exports = 1;"],
			]);
			await writeFile(join(root, "package.json"), manifest);
			await writeFile(
				join(root, "index.js"),
				"module.exports = 1;",
			);
			expect(await installedFromArchive(archive, root)).toBe(
				false,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("applies a global PAX size, but not a global path, as node-tar does", () => {
		const block = (name: string, size: number, type: string) => {
			const header = Buffer.alloc(512);
			header.write(name, 0);
			header.write("0000644\0", 100);
			header.write(
				`${size.toString(8).padStart(11, "0")}\0`,
				124,
			);
			header.write(type, 156);
			header.write("ustar\0", 257);
			header.write("00", 263);
			header.fill(" ", 148, 156);
			let sum = 0;
			for (const byte of header) sum += byte;
			header.write(
				`${sum.toString(8).padStart(6, "0")}\0 `,
				148,
			);
			return header;
		};
		const padded = (body: Buffer) =>
			Buffer.concat([
				body,
				Buffer.alloc((512 - (body.length % 512)) % 512),
			]);
		const record = (key: string, value: string) => {
			const line = ` ${key}=${value}\n`;
			let length = line.length;
			length += String(length + String(length).length).length;
			return `${length}${line}`;
		};
		const manifest = Buffer.from(
			'{"name":"leaf","version":"1.0.0"}',
		);
		// node-tar 6.2.1 reads the manifest with the global size, although its
		// own header records 0 bytes, and keeps its own name.
		const global = Buffer.from(
			record("size", String(manifest.length)) +
				record("path", "package/elsewhere.json"),
		);
		const archive = Buffer.concat([
			block("pax_global_header", global.length, "g"),
			padded(global),
			block("package/package.json", 0, "0"),
			padded(manifest),
			Buffer.alloc(1024),
		]);
		expect(readPackedManifest(archive)).toMatchObject({
			name: "leaf",
		});
	});

	it.each(["1.0.0", "2.0.0"])(
		"lets an emitted ancestor provide a bundled child's peer (host@%s)",
		async (hostVersion) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-bundled-root-peer-"),
				),
			);
			try {
				// variant is absent on this host; its archive bundles child, whose
				// host peer Node finds at the artifact root.
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { owner: "1.0.0", host: hostVersion },
					},
					"node_modules/owner": {
						name: "owner",
						version: "1.0.0",
						optionalDependencies: { variant: "1.0.0" },
					},
					"node_modules/host": {
						name: "host",
						version: hostVersion,
					},
				});
				const archive = join(root, "variant-1.0.0.tgz");
				await writeFile(
					archive,
					tarball([
						[
							"package/package.json",
							JSON.stringify({
								name: "variant",
								version: "1.0.0",
								dependencies: { child: "1.0.0" },
								bundleDependencies: ["child"],
							}),
						],
						[
							"package/node_modules/child/package.json",
							JSON.stringify({
								name: "child",
								version: "1.0.0",
								peerDependencies: { host: "^1.0.0" },
							}),
						],
					]),
				);
				const resolving = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["owner", "host"]),
					{
						resolve: (name, range) =>
							Promise.resolve(
								name === "variant"
									? {
											version: "1.0.0",
											resolved: archive,
											dependencies: { child: "1.0.0" },
											bundleDependencies: ["child"],
										}
									: {
											version: range,
											resolved: `https://registry.example.test/${name}-${range}.tgz`,
										},
							),
					},
				);
				if (hostVersion === "1.0.0")
					expect(
						(await resolving).find(
							({ name }) => name === "variant",
						),
					).toMatchObject({ version: "1.0.0", optional: true });
				else
					await expect(resolving).rejects.toThrow(
						/needs external peer host@\^1\.0\.0/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		// An optional peer may be absent, but a present provider must match.
		{
			peer: "optional",
			host: "1.0.0",
			hostOs: undefined,
			accepted: true,
		},
		{
			peer: "optional",
			host: "2.0.0",
			hostOs: undefined,
			accepted: false,
		},
		{
			peer: "optional",
			host: undefined,
			hostOs: undefined,
			accepted: true,
		},
		// A required peer whose only provider is darwin-only is missing
		// wherever else the bundle runs.
		{
			peer: "required",
			host: "1.0.0",
			hostOs: ["darwin"],
			accepted: false,
		},
		{
			peer: "required",
			host: "1.0.0",
			hostOs: undefined,
			accepted: true,
		},
		// npm-install-checks reads ["any"] as every platform.
		{
			peer: "required",
			host: "1.0.0",
			hostOs: ["any"],
			accepted: true,
		},
		{
			peer: "required",
			host: "1.0.0",
			hostOs: ["!win32"],
			accepted: false,
		},
		// npm can skip an optional provider whose engines reject the runtime.
		{
			peer: "required",
			host: "1.0.0",
			hostOs: undefined,
			hostEngines: { node: ">=99" },
			accepted: false,
		},
		{
			peer: "required",
			host: "1.0.0",
			hostOs: undefined,
			hostEngines: { npm: ">=999" },
			accepted: false,
		},
		// npm rejects any libc list where it detects no libc, unless the bundle
		// owner would be rejected there too.
		{
			peer: "required",
			host: "1.0.0",
			hostOs: undefined,
			hostLibc: ["any"],
			accepted: false,
		},
		{
			peer: "required",
			host: "1.0.0",
			hostOs: undefined,
			hostLibc: ["any"],
			variantLibc: ["glibc"],
			accepted: true,
		},
	])(
		"checks a bundled child's $peer peer against an optional provider (host@$host, os $hostOs)",
		async ({ peer, host, hostOs, accepted, ...row }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-bundled-optional-peer-"),
				),
			);
			try {
				// owner optionally installs variant, which bundles child, and
				// host, which Node finds for child at the artifact root.
				await writeManifests(root, {
					"": { name: "app", dependencies: { owner: "1.0.0" } },
					"node_modules/owner": {
						name: "owner",
						version: "1.0.0",
						optionalDependencies: {
							variant: "1.0.0",
							...(host ? { host } : {}),
						},
					},
				});
				const archive = join(root, "variant-1.0.0.tgz");
				await writeFile(
					archive,
					tarball([
						[
							"package/package.json",
							JSON.stringify({
								name: "variant",
								version: "1.0.0",
								dependencies: { child: "1.0.0" },
								bundleDependencies: ["child"],
							}),
						],
						[
							"package/node_modules/child/package.json",
							JSON.stringify({
								name: "child",
								version: "1.0.0",
								peerDependencies: { host: "^1.0.0" },
								...(peer === "optional"
									? {
											peerDependenciesMeta: {
												host: { optional: true },
											},
										}
									: {}),
							}),
						],
					]),
				);
				const resolving = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["owner"]),
					{
						resolve: (name, range) =>
							Promise.resolve(
								name === "variant"
									? {
											version: "1.0.0",
											resolved: archive,
											dependencies: { child: "1.0.0" },
											bundleDependencies: ["child"],
											...("variantLibc" in row
												? { libc: row.variantLibc }
												: {}),
										}
									: {
											version: range,
											...("hostLibc" in row
												? { libc: row.hostLibc }
												: {}),
											resolved: `https://registry.example.test/${name}-${range}.tgz`,
											...(hostOs ? { os: hostOs } : {}),
											...("hostEngines" in row
												? {
														engines: {
															...row.hostEngines,
														} as Record<string, string>,
													}
												: {}),
										},
							),
					},
				);
				if (accepted)
					expect(
						(await resolving).find(
							({ name }) => name === "variant",
						),
					).toMatchObject({ version: "1.0.0", optional: true });
				else
					await expect(resolving).rejects.toThrow(
						/needs external peer host@\^1\.0\.0/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([true, false])(
		"checks a bundled optional peer in the archive and reports it otherwise (supplied=%s)",
		(supplied) => {
			const archive = tarball([
				[
					"package/package.json",
					JSON.stringify({
						name: "variant",
						version: "1.0.0",
						bundleDependencies: ["panel", "api"],
					}),
				],
				[
					"package/node_modules/panel/package.json",
					JSON.stringify({
						name: "panel",
						version: "1.0.0",
						peerDependencies: { api: "^2.0.0" },
						peerDependenciesMeta: { api: { optional: true } },
					}),
				],
				...(supplied
					? ([
							[
								"package/node_modules/api/package.json",
								JSON.stringify({
									name: "api",
									version: "1.0.0",
								}),
							],
						] as const)
					: []),
			]);
			if (supplied)
				expect(() => externalBundledPeers(archive)).toThrow(
					/api@\^2\.0\.0.*api@1\.0\.0/,
				);
			// The resolver checks a provider outside the archive, if any.
			else
				expect(externalBundledPeers(archive)).toEqual([
					{
						child: "node_modules/panel",
						name: "api",
						range: "^2.0.0",
						optional: true,
					},
				]);
		},
	);

	it.each([undefined, "1.0.0"])(
		"does not take a bundled child's own nested copy as its peer (sibling %s)",
		(sibling) => {
			// Arborist marks a peer edge that only the child's own node_modules
			// could satisfy as PEER LOCAL, which is unsatisfied.
			const archive = tarball([
				[
					"package/package.json",
					'{"name":"owner","version":"1.0.0"}',
				],
				[
					"package/node_modules/panel/package.json",
					JSON.stringify({
						name: "panel",
						version: "1.0.0",
						peerDependencies: { api: "^2.0.0" },
					}),
				],
				[
					"package/node_modules/panel/node_modules/api/package.json",
					'{"name":"api","version":"2.0.0"}',
				],
				...(sibling
					? ([
							[
								"package/node_modules/api/package.json",
								JSON.stringify({
									name: "api",
									version: sibling,
								}),
							],
						] as const)
					: []),
			]);
			if (sibling)
				expect(() => externalBundledPeers(archive)).toThrow(
					/api@\^2\.0\.0.*api@1\.0\.0/,
				);
			else
				expect(externalBundledPeers(archive)).toEqual([
					{
						child: "node_modules/panel",
						name: "api",
						range: "^2.0.0",
						optional: false,
					},
				]);
		},
	);

	it.each([
		// npm replaces a peer edge with an ordinary one of the same name.
		{ field: "dependencies", rejected: false },
		{ field: "optionalDependencies", rejected: false },
		{ field: "devDependencies", rejected: true },
	])(
		"checks a bundled peer that the child also lists in $field",
		({ field, rejected }) => {
			const archive = tarball([
				[
					"package/package.json",
					'{"name":"owner","version":"1.0.0"}',
				],
				[
					"package/node_modules/plugin/package.json",
					JSON.stringify({
						name: "plugin",
						version: "1.0.0",
						[field]: { react: "19.0.0" },
						peerDependencies: { react: "^18.0.0" },
					}),
				],
				[
					"package/node_modules/react/package.json",
					'{"name":"react","version":"19.0.0"}',
				],
			]);
			if (rejected)
				expect(() => externalBundledPeers(archive)).toThrow(
					/react@\^18/,
				);
			else expect(externalBundledPeers(archive)).toEqual([]);
		},
	);

	// npm 10.9.0 (probe) skips a path over 1,024 components once the first is
	// stripped, counting each ".".
	it.each([
		{ dots: 1023, name: "later" },
		{ dots: 1024, name: "leaf" },
	])(
		"reads an entry below $dots current-folder components as npm extracts it",
		({ dots, name }) => {
			const path = `package/${"./".repeat(dots)}package.json`;
			const metadata = tarball(
				[["././@LongLink", `${path}\0`]],
				false,
			).subarray(0, -1024);
			metadata.write("L", 156);
			metadata.fill(" ", 148, 156);
			let sum = 0;
			for (const byte of metadata.subarray(0, 512)) sum += byte;
			metadata.write(
				`${sum.toString(8).padStart(6, "0")}\0 `,
				148,
			);
			expect(
				readPackedManifest(
					Buffer.concat([
						tarball(
							[["package/package.json", '{"name":"leaf"}']],
							false,
						).subarray(0, -1024),
						metadata,
						tarball(
							[["package/short", '{"name":"later"}']],
							false,
						),
					]),
				),
			).toMatchObject({ name });
		},
	);

	it("keeps a PAX size across a later path-only PAX header, as node-tar does", () => {
		const block = (name: string, size: number, type: string) => {
			const header = Buffer.alloc(512);
			header.write(name, 0);
			header.write("0000644\0", 100);
			header.write(
				`${size.toString(8).padStart(11, "0")}\0`,
				124,
			);
			header.write(type, 156);
			header.write("ustar\0", 257);
			header.write("00", 263);
			header.fill(" ", 148, 156);
			let sum = 0;
			for (const byte of header) sum += byte;
			header.write(
				`${sum.toString(8).padStart(6, "0")}\0 `,
				148,
			);
			return header;
		};
		const padded = (body: Buffer) =>
			Buffer.concat([
				body,
				Buffer.alloc((512 - (body.length % 512)) % 512),
			]);
		const record = (key: string, value: string) => {
			const line = ` ${key}=${value}\n`;
			let length = line.length;
			length += String(length + String(length).length).length;
			return `${length}${line}`;
		};
		const manifest = Buffer.from(
			'{"name":"leaf","version":"1.0.0"}',
		);
		const size = Buffer.from(
			record("size", String(manifest.length)),
		);
		const path = Buffer.from(
			record("path", "package/package.json"),
		);
		// node-tar 6.2.1 merges both records into the next file entry, whose own
		// header records 5 bytes (probe).
		const archive = Buffer.concat([
			block("PaxHeader/size", size.length, "x"),
			padded(size),
			block("PaxHeader/path", path.length, "x"),
			padded(path),
			block("package/other.json", 5, "0"),
			padded(manifest),
			Buffer.alloc(1024),
		]);
		expect(readPackedManifest(archive)).toMatchObject({
			name: "leaf",
		});
	});

	describe("node-tar 6.2.1 metadata records", () => {
		const block = (name: string, size: number, type: string) => {
			const header = Buffer.alloc(512);
			header.write(name, 0);
			header.write("0000644\0", 100);
			header.write(
				`${size.toString(8).padStart(11, "0")}\0`,
				124,
			);
			header.write(type, 156);
			header.write("ustar\0", 257);
			header.write("00", 263);
			header.fill(" ", 148, 156);
			let sum = 0;
			for (const byte of header) sum += byte;
			header.write(
				`${sum.toString(8).padStart(6, "0")}\0 `,
				148,
			);
			return header;
		};
		const padded = (body: Buffer) =>
			Buffer.concat([
				body,
				Buffer.alloc((512 - (body.length % 512)) % 512),
			]);
		const record = (key: string, value: string) => {
			const line = ` ${key}=${value}\n`;
			let length = line.length;
			length += String(length + String(length).length).length;
			return `${length}${line}`;
		};
		const manifest = Buffer.from(
			'{"name":"leaf","version":"1.0.0"}',
		);
		const meta = (name: string, type: string, body: string) => {
			const contents = Buffer.from(body);
			return [
				block(name, contents.length, type),
				padded(contents),
			];
		};

		// node-tar 6.2.1 stores `size || null`, so a zero size leaves the
		// header's own size in place (probe).
		it.each(["x", "g"])(
			"ignores a zero PAX size (type %s)",
			(type) => {
				const archive = Buffer.concat([
					...meta("PaxHeader/size", type, record("size", "0")),
					block("package/package.json", manifest.length, "0"),
					padded(manifest),
					Buffer.alloc(1024),
				]);
				expect(readPackedManifest(archive)).toMatchObject({
					name: "leaf",
				});
			},
		);

		// node-tar 6.2.1 (probe) reads an empty size like a zero one: the
		// header's own size applies, also after an earlier global size.
		it.each([
			["global empty", [["g", "size", ""]], manifest.length],
			[
				// A stale size of 20 still frames the empty record (node-tar also
				// applies it to that header), but would cut the manifest short.
				"global, then empty global",
				[
					["g", "size", "20"],
					["g", "size", ""],
				],
				manifest.length,
			],
			["local empty", [["x", "size", ""]], manifest.length],
		] as const)(
			"clears a PAX size with an empty record (%s)",
			(_case, records, size) => {
				const archive = Buffer.concat([
					...records.flatMap(([type, key, value]) =>
						meta(`PaxHeader/${key}`, type, record(key, value)),
					),
					block("package/package.json", size, "0"),
					padded(manifest),
					Buffer.alloc(1024),
				]);
				expect(readPackedManifest(archive)).toMatchObject({
					name: "leaf",
				});
			},
		);

		// node-tar 6.2.1 (probe) applies a global size after the entry's own,
		// so the global one frames the body.
		it("lets a global PAX size win over the entry's own, as node-tar does", () => {
			// The manifest's own size of 12 would cut it short; node-tar frames
			// it with the global size, the manifest's full length (probe).
			const archive = Buffer.concat([
				...meta(
					"pax_global_header",
					"g",
					record("size", String(manifest.length)),
				),
				...meta(
					"PaxHeader/package.json",
					"x",
					record("size", "12"),
				),
				// Its header names a third size, so neither other one is used.
				block("package/package.json", 5, "0"),
				padded(manifest),
				Buffer.alloc(1024),
			]);
			expect(readPackedManifest(archive)).toMatchObject({
				name: "leaf",
			});
		});

		// node-tar 6.2.1 (probe) reads an all-digit path as a number, so a zero
		// one is no path.
		it.each(["0", "000"])(
			"ignores a PAX path of %s, as node-tar does",
			(path) => {
				expect(
					readPackedManifest(
						Buffer.concat([
							...meta(
								"PaxHeader/package.json",
								"x",
								record("path", path),
							),
							block(
								"package/package.json",
								manifest.length,
								"0",
							),
							padded(manifest),
							Buffer.alloc(1024),
						]),
					),
				).toMatchObject({ name: "leaf" });
			},
		);

		it("names the next file from an old GNU long-name record", () => {
			const archive = Buffer.concat([
				...meta("././@LongLink", "N", "package/package.json\0"),
				block("package/placeholder", manifest.length, "0"),
				padded(manifest),
				Buffer.alloc(1024),
			]);
			expect(readPackedManifest(archive)).toMatchObject({
				name: "leaf",
			});
		});
	});

	it("reads tar entries past a single zero block, as node-tar does", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-tar-single-null-")),
		);
		try {
			const manifest = '{"name":"leaf","version":"1.0.0"}';
			// One zero block between entries; node-tar ends only at two in a row.
			const archive = Buffer.concat([
				tarball(
					[["package/package.json", manifest]],
					false,
				).subarray(0, -1024),
				Buffer.alloc(512),
				tarball(
					[["package/index.js", "module.exports = 1;"]],
					false,
				),
			]);
			await writeFile(join(root, "package.json"), manifest);
			await writeFile(
				join(root, "index.js"),
				"module.exports = 2;",
			);
			expect(await installedFromArchive(archive, root)).toBe(
				false,
			);
			await writeFile(
				join(root, "index.js"),
				"module.exports = 1;",
			);
			expect(await installedFromArchive(archive, root)).toBe(
				true,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("reads a tar entry whose size is base-256 encoded", () => {
		const archive = tarball(
			[
				[
					"package/package.json",
					'{"name":"leaf","version":"1.0.0"}',
				],
			],
			false,
		);
		const size = '{"name":"leaf","version":"1.0.0"}'.length;
		// node-tar's base-256 size: a 0x80 flag byte, then big-endian bytes.
		archive.fill(0, 124, 136);
		archive[124] = 0x80;
		archive[135] = size;
		archive.fill(" ", 148, 156);
		let sum = 0;
		for (let index = 0; index < 512; index++)
			sum += archive[index]!;
		archive.write(
			`${sum.toString(8).padStart(6, "0")}\0 `,
			148,
			"latin1",
		);
		expect(readPackedManifest(archive)).toMatchObject({
			name: "leaf",
		});
	});

	it.each([
		["the recorded link", "linked-child", true],
		// The manifest names the real folder that link:linked-child reaches.
		["the real folder", "real-child", true],
		["another folder", "other-child", false],
	] as const)(
		"matches a pnpm link: target recorded through another link, requested as %s",
		async (_case, requested, bound) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-link-through-link-"),
				),
			);
			try {
				const owner = join(
					root,
					"node_modules/.pnpm/carrier@file+carrier/node_modules/carrier",
				);
				await writeManifests(root, {
					[relative(root, owner)]: {
						name: "carrier",
						version: "1.0.0",
					},
					"real-child": { name: "child", version: "1.0.0" },
					"other-child": { name: "child", version: "1.0.0" },
				});
				// pnpm recorded link:linked-child, itself a link to real-child.
				await symlink(
					join(root, "real-child"),
					join(root, "linked-child"),
					"dir",
				);
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "isolated",
						virtualStoreDir: ".pnpm",
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						packages: {
							"carrier@file:carrier": {
								resolution: { directory: "carrier" },
							},
						},
						snapshots: {
							"carrier@file:carrier": {
								optionalDependencies: {
									child: "link:linked-child",
								},
							},
						},
					}),
				);
				const bindings = await readPnpmLocalBindings(
					join(root, "node_modules"),
				);
				expect(
					bindings(
						owner,
						"child",
						{
							directory: join(root, "real-child"),
							location: join(dirname(owner), "child"),
							manifest: { name: "child", version: "1.0.0" },
							version: "1.0.0",
						} as never,
						() => join(root, requested),
					),
				).toBe(bound);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each(["old", "new"] as const)(
		"follows pnpm's optional remote tarball only for the requested URL (%s)",
		async (requested) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-remote-optional-"),
				),
			);
			try {
				const oldUrl = "https://example.org/helper-old.tgz";
				const childKey = `helper@${oldUrl}`;
				const helper =
					"node_modules/carrier/node_modules/helper";
				await writeManifests(root, {
					"": { dependencies: { carrier: "file:../carrier" } },
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: {
							helper: `https://example.org/helper-${requested}.tgz`,
						},
					},
					[helper]: { name: "helper", version: "1.0.0" },
				});
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						virtualStoreDir: ".pnpm",
						hoistedLocations: {
							"carrier@file:../carrier": [
								"node_modules/carrier",
							],
							[childKey]: [helper],
						},
					}),
				);
				await mkdir(join(root, "node_modules/.pnpm"));
				// pnpm installed helper from the old URL.
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						packages: {
							"carrier@file:../carrier": {
								resolution: { directory: "../carrier" },
							},
						},
						snapshots: {
							"carrier@file:../carrier": {
								optionalDependencies: { helper: oldUrl },
							},
							[childKey]: { optional: true },
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				expect(graph.some(({ name }) => name === "helper")).toBe(
					requested === "old",
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("assigns a pnpm store inside an npm node_modules to pnpm", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-nested-pnpm-store-")),
		);
		try {
			await writeManifests(root, {
				"": { name: "repo" },
				app: { name: "app" },
			});
			// npm installed /repo; app's pnpm store lives in /repo/node_modules.
			await mkdir(join(root, "node_modules"));
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({ lockfileVersion: 3, packages: {} }),
			);
			await mkdir(join(root, "app/node_modules"));
			await writeFile(
				join(root, "app/node_modules/.modules.yaml"),
				JSON.stringify({
					virtualStoreDir: "../../node_modules/app-store",
				}),
			);
			const installedAt = await readInstallationManagers(
				join(root, "app/package.json"),
			);
			expect(
				installedAt(
					join(
						root,
						"node_modules/app-store/leaf@1.0.0/node_modules/leaf",
					),
				),
			).toEqual({
				directory: join(root, "app/node_modules"),
				directories: [join(root, "app/node_modules")],
				manager: "pnpm",
			});
			expect(
				installedAt(join(root, "node_modules/other")),
			).toEqual({
				directory: join(root, "node_modules"),
				directories: [join(root, "node_modules")],
				manager: "npm",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(
		(
			[
				{
					case: "plain tar",
					file: "leaf.tar",
					archive: tarball(
						[
							[
								"package/package.json",
								'{"name":"leaf","version":"1.0.0"}',
							],
							["package/index.js", "module.exports = 1;"],
						],
						false,
					),
					installed: [["index.js", "module.exports = 1;"]],
				},
				{
					// pacote renames two/.gitignore before stripping prefixes, so it
					// replaces one/.npmignore at the extracted .npmignore.
					case: "ignore files under two prefixes",
					file: "leaf.tgz",
					archive: tarball([
						[
							"one/package.json",
							'{"name":"leaf","version":"1.0.0"}',
						],
						["one/.npmignore", "first\n"],
						["two/.gitignore", "second\n"],
					]),
					installed: [[".npmignore", "second\n"]],
				},
				{
					// lib/./index.js and lib/index.js name one extracted file.
					case: "equivalent paths",
					file: "leaf.tgz",
					archive: tarball([
						[
							"package/package.json",
							'{"name":"leaf","version":"1.0.0"}',
						],
						["package/lib/index.js", "old"],
						["package/lib/./index.js", "new"],
					]),
					installed: [["lib/index.js", "new"]],
				},
				{
					// A file header named with a trailing "/" is a directory to node-tar.
					case: "legacy directory entry",
					file: "leaf.tgz",
					archive: tarball([
						[
							"package/package.json",
							'{"name":"leaf","version":"1.0.0"}',
						],
						["package/lib/", ""],
						["package/lib/index.js", "module.exports = 1;"],
					]),
					installed: [["lib/index.js", "module.exports = 1;"]],
				},
				{
					// node-tar writes a doubled separator inside the package as one.
					case: "doubled separator",
					file: "leaf.tgz",
					archive: tarball([
						[
							"package/package.json",
							'{"name":"leaf","version":"1.0.0"}',
						],
						["package/lib//index.js", "module.exports = 1;"],
					]),
					installed: [["lib/index.js", "module.exports = 1;"]],
				},
				{
					// node-tar on Linux keeps a backslash as part of one filename;
					// Windows reads it as a separator, so the row is POSIX-only.
					case: "backslash in a name",
					posix: true,
					file: "leaf.tgz",
					archive: tarball([
						[
							"package/package.json",
							'{"name":"leaf","version":"1.0.0"}',
						],
						["package/docs\\..\\notes.txt", "notes"],
					]),
					installed: [["docs\\..\\notes.txt", "notes"]],
				},
			] as const
		).filter((row) => !windows || !("posix" in row)),
	)(
		"compares a local archive as npm extracts it ($case)",
		async ({ file, archive, installed }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-extracted-archive-"),
				),
			);
			try {
				await writeManifests(root, {
					"": {
						dependencies: {
							carrier: "^1.0.0",
							provider: "^1.0.0",
						},
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: {
							leaf: `file:../../vendor/${file}`,
						},
					},
					"node_modules/provider": {
						name: "provider",
						version: "1.0.0",
						dependencies: { leaf: "^1.0.0" },
					},
				});
				await mkdir(join(root, "node_modules/leaf"));
				await writeFile(
					join(root, "node_modules/leaf/package.json"),
					'{"name":"leaf","version":"1.0.0"}',
				);
				for (const [path, text] of installed) {
					await mkdir(
						dirname(join(root, "node_modules/leaf", path)),
						{
							recursive: true,
						},
					);
					await writeFile(
						join(root, "node_modules/leaf", path),
						text,
					);
				}
				await mkdir(join(root, "vendor"));
				await writeFile(join(root, "vendor", file), archive);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["provider"]),
					registryStub(),
				);
				expect(
					graph.find(({ name }) => name === "leaf"),
				).toMatchObject({
					localDirectory: join(root, "node_modules/leaf"),
				});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([true, false])(
		"delivers a pnpm-patched package from its installed contents (local sources: %s)",
		async (includeLocal) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-pnpm-patched-")),
			);
			try {
				await writeManifests(root, {
					"": { name: "app", dependencies: { dep: "1.0.0" } },
					"node_modules/dep": { name: "dep", version: "1.0.0" },
				});
				// pnpm applied a patch: the registry tarball lacks its change.
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"dep@1.0.0(patch_hash=abc123)": [
								"node_modules/dep",
							],
						},
					}),
				);
				const planning = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["dep"]),
					registryStub(),
					includeLocal,
				);
				if (includeLocal)
					expect(
						(await planning).find(({ name }) => name === "dep"),
					).toMatchObject({
						localDirectory: join(root, "node_modules/dep"),
					});
				else await expect(planning).rejects.toThrow(/"dep"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("accepts npm's current link row for a lock-only owner's required folder", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-lock-only-link-row-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					version: "1.0.0",
					dependencies: { top: "1.0.0" },
				},
				"node_modules/top": {
					name: "top",
					version: "1.0.0",
					optionalDependencies: { carrier: "1.0.0" },
				},
				"packages/leaf": { name: "leaf", version: "1.0.0" },
			});
			await symlink(
				join(root, "packages/leaf"),
				join(root, "node_modules/leaf"),
				"dir",
			);
			const top = {
				version: "1.0.0",
				resolved: "https://registry.example.test/top-1.0.0.tgz",
				optionalDependencies: { carrier: "1.0.0" },
			};
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app", version: "1.0.0" },
						"node_modules/top": top,
						// carrier is only locked: an optional package npm did not install.
						"node_modules/carrier": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/carrier-1.0.0.tgz",
							optional: true,
							dependencies: { leaf: "file:../../packages/leaf" },
						},
					},
				}),
			);
			const before = new Date(Date.now() - 60_000);
			for (const folder of [
				"node_modules",
				"node_modules/top",
				"packages/leaf",
			])
				await utimes(join(root, folder), before, before);
			// npm records the linked folder by its target.
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/top": top,
						"node_modules/leaf": {
							resolved: "packages/leaf",
							link: true,
						},
						"packages/leaf": { version: "1.0.0" },
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["top"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: join(root, "packages/leaf"),
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("accepts a file the loading package's own archive delivers at the requested path", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-caller-archive-path-"),
			),
		);
		try {
			const local = join(root, "node_modules/a");
			const vendored = join(local, "vendor/b");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					main: "index.cjs",
				},
				"node_modules/a/vendor/b": {
					name: "b",
					version: "1.0.0",
				},
			});
			await writeFile(
				join(local, "index.cjs"),
				"require('./vendor/b/config.json');",
			);
			await writeFile(join(vendored, "config.json"), "{}");
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('a');" }],
				pathToFileURL(`${output}/`),
			);
			// The plan also places b by itself; a's archive still holds the file.
			await expect(
				planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory: local,
						},
						{
							name: "b",
							version: "1.0.0",
							location: "node_modules/b",
							installedDirectory: vendored,
						},
					],
					trace,
				),
			).resolves.toBeDefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("lets require load a nearer plugin.js before a farther package's exports", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-nearer-cjs-file-")),
		);
		try {
			const app = join(root, "app");
			await mkdir(join(app, "node_modules"), {
				recursive: true,
			});
			await writeFile(
				join(app, "node_modules/plugin.js"),
				"module.exports = 1;",
			);
			await writeManifests(root, {
				"node_modules/plugin": {
					name: "plugin",
					version: "1.0.0",
					exports: "./main.cjs",
				},
			});
			await writeFile(
				join(root, "node_modules/plugin/main.cjs"),
				"module.exports = 2;",
			);
			const output = join(app, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('plugin');" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(
				join(app, "node_modules/plugin.js"),
			);
			expect(trace.files).not.toContain(
				join(root, "node_modules/plugin/main.cjs"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not require imports of a JavaScript file that is only read as text", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-text-template-")),
		);
		try {
			const local = join(root, "node_modules/a");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					main: "index.cjs",
					files: ["index.cjs", "template.mjs"],
				},
			});
			await writeFile(
				join(local, "index.cjs"),
				"module.exports = require('fs').readFileSync(require('path').join(__dirname, 'template.mjs'), 'utf8');",
			);
			await writeFile(
				join(local, "template.mjs"),
				"import './preview.mjs';",
			);
			await writeFile(join(local, "preview.mjs"), "export {};");
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('a');" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(join(local, "template.mjs"));
			expect(trace.files).not.toContain(
				join(local, "preview.mjs"),
			);
			await expect(
				planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory: local,
						},
					],
					trace,
				),
			).resolves.toBeDefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not check a text-only template's import of a file the server loads", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-text-template-parent-"),
			),
		);
		try {
			const local = join(root, "node_modules/a");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					main: "index.cjs",
					files: ["index.cjs", "template.mjs"],
				},
			});
			await writeFile(
				join(local, "index.cjs"),
				"module.exports = require('fs').readFileSync(require('path').join(__dirname, 'template.mjs'), 'utf8');",
			);
			// Node never runs this import: the template is only read as text.
			await writeFile(
				join(local, "template.mjs"),
				"import '../../server/shared.mjs';",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "index.mjs",
						contents: "import './shared.mjs'; import 'a';",
					},
					{ path: "shared.mjs", contents: "export {};" },
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(join(local, "template.mjs"));
			await expect(
				planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory: local,
						},
					],
					trace,
				),
			).resolves.toBeDefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.skipIf(windows)(
		"keeps the shared libraries of a native addon that node-gyp-build loads",
		async () => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-native-sharedlib-"),
				),
			);
			try {
				const addon = join(root, "node_modules/addon");
				await writeManifests(root, {
					"node_modules/addon": {
						name: "addon",
						version: "1.0.0",
						main: "index.js",
					},
					"node_modules/node-gyp-build": {
						name: "node-gyp-build",
						version: "4.8.0",
						main: "index.js",
					},
				});
				await writeFile(
					join(root, "node_modules/node-gyp-build/index.js"),
					"module.exports = () => ({});",
				);
				await writeFile(
					join(addon, "index.js"),
					"module.exports = require('node-gyp-build')(__dirname);",
				);
				await mkdir(join(addon, "build/Release"), {
					recursive: true,
				});
				await writeFile(
					join(addon, "build/Release/addon.node"),
					"native",
				);
				// nft emits the binary as an asset of index.js, and the
				// package's shared libraries with the binary as their parent.
				await writeFile(
					join(addon, "build/Release/libcodec.so"),
					"library",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.cjs", contents: "require('addon');" }],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(
					join(addon, "build/Release/addon.node"),
				);
				expect(trace.files).toContain(
					join(addon, "build/Release/libcodec.so"),
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("checks a traced .gitignore read against the name npm installs it under", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-packed-gitignore-")),
		);
		try {
			const local = join(root, "node_modules/a");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					main: "index.cjs",
					files: ["index.cjs", ".gitignore"],
				},
			});
			await writeFile(
				join(local, "index.cjs"),
				"require('fs').readFileSync(require('path').join(__dirname, '.gitignore'));",
			);
			await writeFile(join(local, ".gitignore"), "dist\n");
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('a');" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(join(local, ".gitignore"));
			// pacote installs the packed .gitignore as .npmignore.
			await expect(
				planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory: local,
						},
					],
					trace,
				),
			).rejects.toThrow(/\.gitignore/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("checks loads from a vendored file the package's own archive delivers", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-vendored-loader-")),
		);
		try {
			const local = join(root, "node_modules/a");
			const vendored = join(local, "vendor/b");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					main: "index.cjs",
					// npm pack leaves out the data file the vendored entry reads.
					files: [
						"index.cjs",
						"vendor/b/entry.cjs",
						"vendor/b/package.json",
					],
				},
				"node_modules/a/vendor/b": {
					name: "b",
					version: "1.0.0",
				},
			});
			await writeFile(
				join(local, "index.cjs"),
				"require('./vendor/b/entry.cjs');",
			);
			await writeFile(
				join(vendored, "entry.cjs"),
				"require('./data.json');",
			);
			await writeFile(join(vendored, "data.json"), "{}");
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('a');" }],
				pathToFileURL(`${output}/`),
			);
			// The separate b at node_modules/b does not supply a/vendor/b/data.json.
			await expect(
				planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory: local,
						},
						{
							name: "b",
							version: "1.0.0",
							location: "node_modules/b",
							installedDirectory: vendored,
						},
					],
					trace,
				),
			).rejects.toThrow(/data\.json/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("checks a vendored package's self-reference against the loading archive", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-vendored-self-reference-"),
			),
		);
		try {
			const local = join(root, "node_modules/a");
			const vendored = join(local, "vendor/b");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					exports: "./index.mjs",
					// npm pack leaves out the file the vendored self-reference loads.
					files: [
						"index.mjs",
						"vendor/b/entry.mjs",
						"vendor/b/package.json",
					],
				},
				"node_modules/a/vendor/b": {
					name: "b",
					version: "1.0.0",
					exports: {
						"./entry": "./entry.mjs",
						"./data": "./data.mjs",
					},
				},
			});
			await writeFile(
				join(local, "index.mjs"),
				"import './vendor/b/entry.mjs';",
			);
			// Node resolves b/data through vendor/b's own exports, inside a.
			await writeFile(
				join(vendored, "entry.mjs"),
				"import 'b/data';",
			);
			await writeFile(
				join(vendored, "data.mjs"),
				"export default 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'a';" }],
				pathToFileURL(`${output}/`),
			);
			// The separate b at node_modules/b does not supply a/vendor/b/data.mjs.
			await expect(
				planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory: local,
						},
						{
							name: "b",
							version: "1.0.0",
							location: "node_modules/b",
							installedDirectory: vendored,
						},
					],
					trace,
				),
			).rejects.toThrow(/data\.mjs/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("looks a subfolder loader's package up through the package's own node_modules", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-subfolder-loader-lookup-"),
			),
		);
		try {
			const local = join(root, "node_modules/a");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					main: "lib/index.cjs",
					dependencies: { b: "1.0.0" },
				},
				"node_modules/a/node_modules/b": {
					name: "b",
					version: "1.0.0",
					main: "index.js",
				},
			});
			await mkdir(join(local, "lib"));
			// Node probes a/lib/node_modules, then a/node_modules, where b is.
			await writeFile(
				join(local, "lib/index.cjs"),
				"require('b');",
			);
			await writeFile(
				join(local, "node_modules/b/index.js"),
				"module.exports = 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('a');" }],
				pathToFileURL(`${output}/`),
			);
			await expect(
				planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory: local,
						},
						{
							name: "b",
							version: "1.0.0",
							location: "node_modules/a/node_modules/b",
							installedDirectory: join(local, "node_modules/b"),
						},
					],
					trace,
				),
			).resolves.toBeDefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("looks a bundled loader's package up from its own folder in the artifact", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-bundled-loader-lookup-"),
			),
		);
		try {
			const local = join(root, "node_modules/a");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					main: "index.cjs",
					dependencies: { b: "1.0.0", c: "1.0.0" },
					bundleDependencies: ["b", "c"],
				},
				"node_modules/a/node_modules/b": {
					name: "b",
					version: "1.0.0",
					main: "index.cjs",
					dependencies: { c: "2.0.0" },
				},
				// b's private c@2, which Node loads from b's entry.
				"node_modules/a/node_modules/b/node_modules/c": {
					name: "c",
					version: "2.0.0",
				},
				"node_modules/a/node_modules/c": {
					name: "c",
					version: "1.0.0",
				},
			});
			await writeFile(join(local, "index.cjs"), "require('b');");
			await writeFile(
				join(local, "node_modules/b/index.cjs"),
				"require('c');",
			);
			for (const c of [
				"node_modules/b/node_modules/c",
				"node_modules/c",
			])
				await writeFile(
					join(local, c, "index.js"),
					"module.exports = 1;",
				);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('a');" }],
				pathToFileURL(`${output}/`),
			);
			await expect(
				planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory: local,
						},
						{
							name: "b",
							version: "1.0.0",
							location: "node_modules/a/node_modules/b",
							installedDirectory: join(local, "node_modules/b"),
						},
						{
							name: "c",
							version: "2.0.0",
							location:
								"node_modules/a/node_modules/b/node_modules/c",
							installedDirectory: join(
								local,
								"node_modules/b/node_modules/c",
							),
						},
						{
							name: "c",
							version: "1.0.0",
							location: "node_modules/a/node_modules/c",
							installedDirectory: join(local, "node_modules/c"),
						},
					],
					trace,
				),
			).resolves.toBeDefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("requires the packed manifest whose exports a nested self-reference uses", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-selected-export-manifest-"),
			),
		);
		try {
			const local = join(root, "node_modules/a");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					exports: "./index.mjs",
					// npm pack leaves out the manifest that maps internal/impl.
					files: [
						"index.mjs",
						"plugins/run.mjs",
						"plugins/impl.mjs",
					],
				},
				"node_modules/a/plugins": {
					name: "internal",
					exports: { "./impl": "./impl.mjs" },
				},
			});
			await writeFile(
				join(local, "index.mjs"),
				"import './plugins/run.mjs';",
			);
			await writeFile(
				join(local, "plugins/run.mjs"),
				"import 'internal/impl';",
			);
			await writeFile(
				join(local, "plugins/impl.mjs"),
				"export default 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'a';" }],
				pathToFileURL(`${output}/`),
			);
			await expect(
				planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory: local,
						},
					],
					trace,
				),
			).rejects.toThrow(/plugins\/package\.json/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("requires a bundled package's loaded file in the bundling archive", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-bundled-file-archive-"),
			),
		);
		try {
			const local = join(root, "node_modules/a");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					exports: "./index.mjs",
					dependencies: { b: "1.0.0" },
					bundleDependencies: ["b"],
				},
				// npm pack applies b's own rules to the bundled copy: feature.mjs stays out.
				"node_modules/a/node_modules/b": {
					name: "b",
					version: "1.0.0",
					files: ["index.mjs"],
				},
			});
			await writeFile(
				join(local, "index.mjs"),
				"import 'b/feature.mjs';",
			);
			await writeFile(
				join(local, "node_modules/b/index.mjs"),
				"export default 1;",
			);
			await writeFile(
				join(local, "node_modules/b/feature.mjs"),
				"export default 2;",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'a';" }],
				pathToFileURL(`${output}/`),
			);
			await expect(
				planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory: local,
						},
						{
							name: "b",
							version: "1.0.0",
							location: "node_modules/a/node_modules/b",
							installedDirectory: join(local, "node_modules/b"),
							inBundle: true,
						},
					],
					trace,
				),
			).rejects.toThrow(/feature\.mjs/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("accepts a file the loading package reaches through its own exports", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-self-export-archive-"),
			),
		);
		try {
			const local = join(root, "node_modules/a");
			const vendored = join(local, "vendor/b");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					exports: {
						".": "./index.cjs",
						"./data": "./vendor/b/data.cjs",
					},
				},
				"node_modules/a/vendor/b": {
					name: "b",
					version: "1.0.0",
				},
			});
			// Node loads a/data through a's own exports, from a's folder.
			await writeFile(
				join(local, "index.cjs"),
				"require('a/data');",
			);
			await writeFile(
				join(vendored, "data.cjs"),
				"module.exports = 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('a');" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(join(vendored, "data.cjs"));
			// The plan also places b by itself; a's archive still holds the file.
			await expect(
				planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory: local,
						},
						{
							name: "b",
							version: "1.0.0",
							location: "node_modules/b",
							installedDirectory: vendored,
						},
					],
					trace,
				),
			).resolves.toBeDefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not take npm's link row for a slot relinked to another folder", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-relinked-slot-")),
		);
		try {
			await writeManifests(root, {
				"packages/a": { name: "x", version: "1.0.0" },
				"packages/b": { name: "x", version: "1.0.0" },
			});
			await mkdir(join(root, "node_modules"));
			// The links were swapped after npm recorded them.
			await symlink(
				join(root, "packages/b"),
				join(root, "node_modules/x"),
				"dir",
			);
			await symlink(
				join(root, "packages/a"),
				join(root, "node_modules/y"),
				"dir",
			);
			const before = new Date(Date.now() - 60_000);
			for (const folder of [
				"node_modules",
				"packages/a",
				"packages/b",
			])
				await utimes(join(root, folder), before, before);
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/x": {
							resolved: "packages/a",
							link: true,
						},
						"node_modules/y": {
							resolved: "packages/b",
							link: true,
						},
						"packages/a": { name: "x", version: "1.0.0" },
						"packages/b": { name: "x", version: "1.0.0" },
					},
				}),
			);
			const origin = await createNpmOriginReader()(
				join(root, "node_modules/x"),
				{ name: "x", version: "1.0.0" },
			);
			expect(origin).toBeUndefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ name: "leaf", version: "2.0.0" },
		{ name: "other", version: "1.0.0" },
	])(
		"does not take pnpm's global-store key for a folder of another package ($name@$version)",
		async (restored) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-global-version-"),
				),
			);
			try {
				const store = join(
					root,
					"store/v10/links/@/leaf/1.0.0/hash/node_modules",
				);
				// A partial restore linked the slot to a 2.0.0 folder.
				await writeManifests(root, {
					"": { name: "app", dependencies: { leaf: "1.0.0" } },
					[relative(root, join(store, "leaf"))]: restored,
				});
				await mkdir(join(root, "node_modules/.pnpm"), {
					recursive: true,
				});
				await symlink(
					join(store, "leaf"),
					join(root, "node_modules/leaf"),
					"dir",
				);
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						virtualStoreDir: "../store/v10/links",
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						importers: {
							".": { dependencies: { leaf: "1.0.0" } },
						},
						packages: {
							"leaf@1.0.0": {
								resolution: { integrity: "sha512-x" },
							},
						},
						snapshots: { "leaf@1.0.0": {} },
					}),
				);
				const bindings = await readPnpmLocalBindings(
					join(root, "node_modules"),
				);
				expect(
					bindings.keyOf(
						join(store, "leaf"),
						join(root, "node_modules/leaf"),
					),
				).toBeUndefined();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("does not take a copy whose file links outside it as its local tarball's", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-linked-archive-file-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					dependencies: {
						carrier: "^1.0.0",
						provider: "^1.0.0",
					},
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "file:../vendor/leaf.tgz",
					},
				},
				"node_modules/provider": {
					name: "provider",
					version: "1.0.0",
					dependencies: { leaf: "^1.0.0" },
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
				fork: { name: "leaf", version: "1.0.0" },
			});
			await writeFile(
				join(root, "fork/index.js"),
				"module.exports = 1;",
			);
			// Equal bytes, but read through a link npm never extracts.
			await symlink(
				join(root, "fork/index.js"),
				join(root, "node_modules/leaf/index.js"),
			);
			await mkdir(join(root, "node_modules/vendor"));
			await writeFile(
				join(root, "node_modules/vendor/leaf.tgz"),
				await packed(join(root, "fork")),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["provider"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				resolved: "https://registry.example.test/leaf-1.0.0.tgz",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([{ files: undefined }, { files: ["index.js"] }])(
		"packs an installed-only file of a copy its local tarball supplied, or rejects its absence (files: $files)",
		async ({ files }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-installed-only-file-"),
				),
			);
			try {
				const leaf = {
					name: "leaf",
					version: "1.0.0",
					...(files ? { files } : {}),
				};
				await writeManifests(root, {
					"": {
						dependencies: {
							carrier: "^1.0.0",
							provider: "^1.0.0",
						},
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: {
							leaf: "file:../vendor/leaf.tgz",
						},
					},
					"node_modules/provider": {
						name: "provider",
						version: "1.0.0",
						dependencies: { leaf: "^1.0.0" },
					},
					"node_modules/leaf": leaf,
					fork: leaf,
				});
				const index =
					"module.exports = require('./generated.js');";
				await writeFile(join(root, "fork/index.js"), index);
				await writeFile(
					join(root, "node_modules/leaf/index.js"),
					index,
				);
				// Only the installed copy holds generated.js; the tarball omits it.
				await writeFile(
					join(root, "node_modules/leaf/generated.js"),
					"module.exports = 'generated';",
				);
				await mkdir(join(root, "node_modules/vendor"));
				await writeFile(
					join(root, "node_modules/vendor/leaf.tgz"),
					await packed(join(root, "fork")),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["provider", "leaf"]),
					registryStub(),
				);
				// The archive is only provenance: the artifact packs the installed folder.
				expect(
					graph.find(({ name }) => name === "leaf"),
				).toMatchObject({
					localDirectory: join(root, "node_modules/leaf"),
				});
				const output = join(root, "dist/server");
				await mkdir(output, { recursive: true });
				const trace = await traceRuntimeDependencies(
					[{ path: "entry.cjs", contents: "require('leaf');" }],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(
					join(root, "node_modules/leaf/generated.js"),
				);
				const planning = planLocalArchives(graph, trace);
				if (files) {
					await expect(planning).rejects.toThrow(
						/omits generated\.js/,
					);
					return;
				}
				const [archive] = (await planning).files;
				const { gunzipSync } = await import("node:zlib");
				expect(
					gunzipSync(archive!.binaryContents as Buffer).includes(
						"package/generated.js",
					),
				).toBe(true);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{
			host: "github:owner/leaf",
			recorded: "git+ssh://git@github.com/owner/leaf.git",
			matching: true,
		},
		{
			host: "github:owner/leaf",
			recorded: "git+ssh://git@github.com/owner/leaf.git",
			matching: false,
		},
		{
			host: "git+https://git.example.test/team/leaf.git",
			recorded: "git+https://git.example.test/team/leaf.git",
			matching: true,
		},
		{
			host: "git+https://git.example.test/team/leaf.git",
			recorded: "git+https://git.example.test/team/leaf.git",
			matching: false,
		},
	])(
		"checks a hoisted optional Git dependency against npm's recorded commit ($host, matching=$matching)",
		async ({ host, recorded, matching }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-hoisted-git-optional-"),
				),
			);
			try {
				const commit =
					"0123456789abcdef0123456789abcdef01234567";
				const other = "89abcdef0123456789abcdef0123456789abcdef";
				await writeManifests(root, {
					"": {
						name: "app",
						version: "1.0.0",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: { leaf: `${host}#${commit}` },
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await writeFile(
					join(root, "node_modules/.package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						requires: true,
						packages: {
							"node_modules/carrier": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/carrier-1.0.0.tgz",
							},
							"node_modules/leaf": {
								version: "1.0.0",
								resolved: `${recorded}#${matching ? commit : other}`,
								optional: true,
							},
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				const leaf = graph.find(({ name }) => name === "leaf");
				if (matching)
					expect(leaf).toMatchObject({
						localDirectory: join(root, "node_modules/leaf"),
						optional: true,
					});
				else expect(leaf).toBeUndefined();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("applies an override to a pnpm-installed target that ships npm-shrinkwrap.json", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-shrinkwrap-target-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					version: "1.0.0",
					dependencies: { carrier: "1.0.0" },
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: "1.0.0" },
				},
				"node_modules/leaf": { name: "leaf", version: "2.0.0" },
			});
			// pnpm does not read a dependency's npm-shrinkwrap.json.
			await writeFile(
				join(root, "node_modules/leaf/npm-shrinkwrap.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: { "": { name: "leaf", version: "2.0.0" } },
				}),
			);
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				"layoutVersion: 5\n",
			);
			// pnpm records the override it applied in its current lockfile.
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					overrides: { leaf: "2.0.0" },
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				{ resolve: () => Promise.resolve({}) },
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				version: "2.0.0",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["1.0.0", "2.0.0"])(
		"validates a package-lock.json row against the installed owner before using its archive (locked %s)",
		async (lockedVersion) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-stale-owner-row-")),
			);
			try {
				const leaf = "node_modules/carrier/node_modules/leaf";
				await writeManifests(root, {
					"": {
						name: "app",
						version: "1.0.0",
						dependencies: { carrier: "^2.0.0" },
					},
					// The registry carrier@2.0.0 replaced the locked archive carrier,
					// which may have carried the same version.
					"node_modules/carrier": {
						name: "carrier",
						version: "2.0.0",
						optionalDependencies: { leaf: "file:./leaf.tgz" },
					},
					[leaf]: { name: "leaf", version: "1.0.0" },
				});
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "app", version: "1.0.0" },
							"node_modules/carrier": {
								version: lockedVersion,
								resolved: "file:../vendor/carrier.tgz",
							},
							[leaf]: {
								version: "1.0.0",
								resolved: "file:node_modules/carrier/leaf.tgz",
								optional: true,
							},
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				expect(
					graph.find(({ name }) => name === "leaf"),
				).toMatchObject({
					localDirectory: join(root, leaf),
					optional: true,
				});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("applies an override to a pnpm-linked target outside the installation that ships npm-shrinkwrap.json", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-linked-shrinkwrap-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					version: "1.0.0",
					dependencies: { carrier: "1.0.0" },
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: "1.0.0" },
				},
				"packages/leaf": { name: "leaf", version: "2.0.0" },
			});
			await writeFile(
				join(root, "packages/leaf/npm-shrinkwrap.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: { "": { name: "leaf", version: "2.0.0" } },
				}),
			);
			await symlink(
				join(root, "packages/leaf"),
				join(root, "node_modules/leaf"),
				"dir",
			);
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				"layoutVersion: 5\n",
			);
			// pnpm records the override it applied in its current lockfile.
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					overrides: { leaf: "2.0.0" },
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				{ resolve: () => Promise.resolve({}) },
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				version: "2.0.0",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["same", "other", "registry record"] as const)(
		"proves a lock-only owner's pnpm-installed file: child by its contents (%s)",
		async (contents) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-lock-only-pnpm-child-"),
				),
			);
			try {
				// An npm app inside a pnpm workspace root: the optional carrier is only in the
				// app's package-lock.json, and Node finds leaf in pnpm's root slot.
				const app = join(root, "app");
				await writeManifests(root, {
					app: {
						name: "app",
						version: "1.0.0",
						dependencies: { top: "1.0.0" },
					},
					"app/node_modules/top": {
						name: "top",
						version: "1.0.0",
						optionalDependencies: { carrier: "1.0.0" },
					},
					fork: { name: "leaf", version: "1.0.0" },
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await writeFile(
					join(root, "fork/index.js"),
					"module.exports = 'fork';",
				);
				await writeFile(
					join(root, "node_modules/leaf/index.js"),
					contents !== "other"
						? "module.exports = 'fork';"
						: "module.exports = 'pnpm';",
				);
				await mkdir(join(root, "vendor"));
				await writeFile(
					join(root, "vendor/leaf.tgz"),
					await packed(join(root, "fork")),
				);
				// pnpm can record the slot as a registry install of the same bytes.
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					contents === "registry record"
						? JSON.stringify({
								nodeLinker: "hoisted",
								hoistedLocations: {
									"leaf@1.0.0": ["node_modules/leaf"],
								},
							})
						: "layoutVersion: 5\n",
				);
				// The app's npm lock still has a row for the pnpm slot.
				await writeFile(
					join(app, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "app", version: "1.0.0" },
							"node_modules/top": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/top-1.0.0.tgz",
								optionalDependencies: { carrier: "1.0.0" },
							},
							"node_modules/carrier": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/carrier-1.0.0.tgz",
								optional: true,
								dependencies: {
									leaf: "file:../../../vendor/leaf.tgz",
								},
							},
							"../node_modules/leaf": {
								version: "1.0.0",
								resolved: "file:../vendor/leaf.tgz",
							},
						},
					}),
				);
				const planning = resolveWithLocalSources(
					pathToFileURL(`${app}/`),
					new Set(["top"]),
					registryStub(),
				);
				if (contents === "same")
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({
						localDirectory: join(root, "node_modules/leaf"),
					});
				else await expect(planning).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		"installed",
		"unflagged",
		"other",
		"subdirectory",
		"matching subdirectory",
	] as const)(
		"follows pnpm's record of a lock-only owner's Git child (%s commit)",
		async (requested) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-lock-only-pnpm-git-"),
				),
			);
			try {
				const installed = "1".repeat(40);
				const commit =
					requested === "other" ? "2".repeat(40) : installed;
				// pnpm 10.34.9 records a hosted Git dependency as a codeload tarball.
				const key = `leaf@https://codeload.github.com/owner/leaf/tar.gz/${installed}`;
				const store = join(
					root,
					"node_modules/.pnpm",
					`leaf@https+++codeload.github.com+owner+leaf+tar.gz+${installed}`,
					"node_modules/leaf",
				);
				const app = join(root, "app");
				await writeManifests(root, {
					app: {
						name: "app",
						version: "1.0.0",
						dependencies: { top: "1.0.0" },
					},
					"app/node_modules/top": {
						name: "top",
						version: "1.0.0",
						optionalDependencies: { carrier: "1.0.0" },
					},
					[relative(root, store)]: {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await symlink(
					store,
					join(root, "node_modules/leaf"),
					"dir",
				);
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "isolated",
						virtualStoreDir: ".pnpm",
						virtualStoreDirMaxLength: 120,
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							[key]: {
								resolution: {
									// An older lockfile row lacks the flag pnpm backfills.
									...(requested === "unflagged"
										? {}
										: { gitHosted: true }),
									tarball: key.slice("leaf@".length),
									// pnpm can install a repository subdirectory.
									...(requested === "subdirectory" ||
									requested === "matching subdirectory"
										? { path: "/packages/leaf" }
										: {}),
								},
								version: "1.0.0",
							},
						},
						snapshots: { [key]: {} },
					}),
				);
				// The optional carrier is only in the npm app's package-lock.json.
				await writeFile(
					join(app, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "app", version: "1.0.0" },
							"node_modules/top": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/top-1.0.0.tgz",
								optionalDependencies: { carrier: "1.0.0" },
							},
							"node_modules/carrier": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/carrier-1.0.0.tgz",
								optional: true,
								dependencies: {
									leaf: `github:owner/leaf#${commit}${
										// npm-package-arg names a subdirectory with ::path:.
										requested === "matching subdirectory"
											? "::path:/packages/leaf"
											: ""
									}`,
								},
							},
						},
					}),
				);
				const planning = resolveWithLocalSources(
					pathToFileURL(`${app}/`),
					new Set(["top"]),
					{
						// A registry leaf would lose the Git source.
						resolve: (name, range) =>
							name === "leaf"
								? Promise.reject(
										new Error("leaf must stay installed"),
									)
								: registryStub().resolve(name, range),
					},
				);
				if (
					requested === "installed" ||
					requested === "unflagged" ||
					requested === "matching subdirectory"
				)
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({
						version: "1.0.0",
						localDirectory: store,
					});
				else await expect(planning).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each(
		(["required", "optional"] as const).flatMap((edge) =>
			(["installed", "other"] as const).map((requested) => ({
				edge,
				requested,
			})),
		),
	)(
		"follows pnpm's record of an installed npm owner's $edge Git child ($requested commit)",
		async ({ edge, requested }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-npm-owner-pnpm-git-"),
				),
			);
			try {
				const installed = "1".repeat(40);
				const commit =
					requested === "installed" ? installed : "2".repeat(40);
				const key = `leaf@https://codeload.github.com/owner/leaf/tar.gz/${installed}`;
				const store = join(
					root,
					"node_modules/.pnpm",
					`leaf@https+++codeload.github.com+owner+leaf+tar.gz+${installed}`,
					"node_modules/leaf",
				);
				const app = join(root, "app");
				// npm installed carrier in the app; Node finds leaf in pnpm's root slot.
				await writeManifests(root, {
					app: {
						name: "app",
						version: "1.0.0",
						dependencies: { carrier: "1.0.0" },
					},
					"app/node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						[edge === "optional"
							? "optionalDependencies"
							: "dependencies"]: {
							leaf: `github:owner/leaf#${commit}`,
						},
					},
					[relative(root, store)]: {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await symlink(
					store,
					join(root, "node_modules/leaf"),
					"dir",
				);
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "isolated",
						virtualStoreDir: ".pnpm",
						virtualStoreDirMaxLength: 120,
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							[key]: {
								resolution: {
									gitHosted: true,
									tarball: key.slice("leaf@".length),
								},
								version: "1.0.0",
							},
						},
						snapshots: { [key]: {} },
					}),
				);
				const planning = resolveWithLocalSources(
					pathToFileURL(`${app}/`),
					new Set(["carrier"]),
					{
						// A registry leaf would lose the Git source.
						resolve: (name, range) =>
							name === "leaf"
								? Promise.reject(
										new Error("leaf must stay installed"),
									)
								: registryStub().resolve(name, range),
					},
				);
				if (requested === "installed")
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({
						version: "1.0.0",
						localDirectory: store,
					});
				// An optional edge leaves the other commit out.
				else if (edge === "optional")
					expect(
						(await planning).some(({ name }) => name === "leaf"),
					).toBe(false);
				else await expect(planning).rejects.toThrow(/"leaf"/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("ignores a stale npm row keyed by a pnpm store package's real folder", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-store-npm-row-"),
			),
		);
		try {
			const store =
				"node_modules/.pnpm/leaf@1.0.0/node_modules/leaf";
			await writeManifests(root, {
				"": { name: "app", dependencies: { leaf: "1.0.0" } },
				[store]: { name: "leaf", version: "1.0.0" },
			});
			await symlink(
				join(root, store),
				join(root, "node_modules/leaf"),
				"dir",
			);
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "isolated",
					virtualStoreDir: ".pnpm",
				}),
			);
			// pnpm never reads package-lock.json; this row names another tarball.
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						[store]: {
							version: "1.0.0",
							resolved:
								"https://stale.example.test/leaf-1.0.0.tgz",
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["leaf"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				resolved: "https://registry.example.test/leaf-1.0.0.tgz",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("ignores a stale npm row keyed by a pnpm-linked target's real folder", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-linked-npm-row-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					version: "1.0.0",
					dependencies: { carrier: "1.0.0" },
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: "2.0.0" },
				},
				"packages/leaf": { name: "leaf", version: "2.0.0" },
			});
			await symlink(
				join(root, "packages/leaf"),
				join(root, "node_modules/leaf"),
				"dir",
			);
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				"layoutVersion: 5\n",
			);
			// pnpm never reads package-lock.json; this row names another archive.
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"packages/leaf": {
							name: "leaf",
							version: "2.0.0",
							resolved:
								"https://stale.example.test/leaf-2.0.0.tgz",
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			const leaf = graph.find(({ name }) => name === "leaf");
			expect(leaf).toMatchObject({
				version: "2.0.0",
				localDirectory: join(root, "packages/leaf"),
			});
			expect(JSON.stringify(graph)).not.toContain(
				"stale.example.test",
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps a pnpm store package's optional link: dependency", async () => {
		const workspace = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-store-link-")),
		);
		try {
			// Layout written by pnpm 10.34.9 for carrier@file:../carrier with
			// optionalDependencies child: link:../child.
			const root = join(workspace, "app");
			const store =
				"node_modules/.pnpm/carrier@file+..+carrier/node_modules";
			await writeManifests(workspace, {
				app: {
					name: "app",
					version: "1.0.0",
					dependencies: { carrier: "file:../carrier" },
				},
				child: { name: "child", version: "1.0.0" },
				[`app/${store}/carrier`]: {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { child: "link:../child" },
				},
			});
			await symlink(
				join(root, store, "carrier"),
				join(root, "node_modules/carrier"),
				"dir",
			);
			await symlink(
				join(workspace, "child"),
				join(root, store, "child"),
				"dir",
			);
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "isolated",
					virtualStoreDir: ".pnpm",
					virtualStoreDirMaxLength: 120,
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					packages: {
						"carrier@file:../carrier": {
							resolution: { directory: "../carrier" },
						},
					},
					snapshots: {
						"carrier@file:../carrier": {
							optionalDependencies: { child: "link:../child" },
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "child"),
			).toMatchObject({
				localDirectory: join(workspace, "child"),
				optional: true,
			});
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	});

	it.each(["absent", "matching"] as const)(
		"needs the requested tarball to name a nested optional copy without install records (%s)",
		async (tarball) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-nested-tarball-identity-"),
				),
			);
			try {
				const leaf = "node_modules/carrier/node_modules/leaf";
				await writeManifests(root, {
					"": {
						name: "app",
						version: "1.0.0",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: { leaf: "file:./new.tgz" },
					},
					[leaf]: { name: "leaf", version: "1.0.0" },
					fork: { name: "leaf", version: "1.0.0" },
				});
				if (tarball === "matching")
					await writeFile(
						join(root, "node_modules/carrier/new.tgz"),
						await packed(join(root, "fork")),
					);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				const nested = graph.find(({ name }) => name === "leaf");
				if (tarball === "matching")
					expect(nested).toMatchObject({
						localDirectory: join(root, leaf),
						optional: true,
					});
				else expect(nested).toBeUndefined();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([false, true])(
		"requires includeLocal for a direct remote tarball as for a transitive one (includeLocal: %s)",
		async (includeLocal) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-direct-remote-tarball-"),
				),
			);
			try {
				const url = "https://mirror.example.test/leaf.tgz";
				await writeManifests(root, {
					"": { name: "app", dependencies: { leaf: url } },
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				const before = new Date(Date.now() - 60_000);
				for (const folder of [
					"node_modules",
					"node_modules/leaf",
				])
					await utimes(join(root, folder), before, before);
				// npm records the requested URL, which reads like a registry mirror's.
				await writeFile(
					join(root, "node_modules/.package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"node_modules/leaf": {
								version: "1.0.0",
								resolved: url,
							},
						},
					}),
				);
				const planning = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["leaf"]),
					registryStub(),
					includeLocal,
				);
				if (includeLocal)
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({
						localDirectory: join(root, "node_modules/leaf"),
					});
				else
					await expect(planning).rejects.toThrow(/includeLocal/);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("pins a recorded registry copy that an omitted optional remote tarball request reaches", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-remote-request-registry-copy-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					optionalDependencies: {
						leaf: "https://mirror.example.test/leaf.tgz",
					},
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			const before = new Date(Date.now() - 60_000);
			for (const folder of ["node_modules", "node_modules/leaf"])
				await utimes(join(root, folder), before, before);
			// npm skipped the tarball and recorded a registry copy in the slot.
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/leaf": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/leaf-1.0.0.tgz",
							integrity: "sha512-registry",
						},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["leaf"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				resolved: "https://registry.example.test/leaf-1.0.0.tgz",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps npm's current registry origin over an older package-lock.json fork row", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-current-registry-origin-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					version: "1.0.0",
					dependencies: { ms: "^2.1.0" },
				},
				// npm's hidden lockfile does not record libc.
				"node_modules/ms": {
					name: "ms",
					version: "2.1.3",
					libc: ["musl"],
				},
			});
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app", version: "1.0.0" },
						"node_modules/ms": {
							version: "2.1.3",
							resolved: "file:fork.tgz",
						},
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					requires: true,
					packages: {
						"node_modules/ms": {
							version: "2.1.3",
							// npm installed this copy from a mirror the registry stub does not use.
							resolved:
								"https://mirror.example.test/ms-2.1.3.tgz",
							integrity: "sha512-mirror",
						},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["ms"]),
				registryStub(),
			);
			const ms = graph.find(({ name }) => name === "ms");
			expect(ms?.localDirectory).toBeUndefined();
			expect(ms).toMatchObject({
				resolved: "https://mirror.example.test/ms-2.1.3.tgz",
				integrity: "sha512-mirror",
				libc: ["musl"],
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not take a pnpm registry reference with a scoped peer for a local request", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-scoped-peer-ref-"),
			),
		);
		try {
			const store = "node_modules/.pnpm";
			const carrier = `${store}/carrier@file+..+carrier/node_modules/carrier`;
			const reference = "1.0.0(@scope/peer@2.0.0)";
			const child = `${store}/child@1.0.0_@scope+peer@2.0.0/node_modules/child`;
			await writeManifests(root, {
				"": { dependencies: { carrier: "file:../carrier" } },
				// The owner changed its request after pnpm installed the registry child.
				[carrier]: {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { child: "file:./child.tgz" },
				},
				[child]: { name: "child", version: "1.0.0" },
			});
			await symlink(
				join(root, carrier),
				join(root, "node_modules/carrier"),
				"dir",
			);
			await symlink(
				join(root, child),
				resolve(root, carrier, "../child"),
				"dir",
			);
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "isolated",
					virtualStoreDir: ".pnpm",
					virtualStoreDirMaxLength: 120,
				}),
			);
			await writeFile(
				join(root, store, "lock.yaml"),
				JSON.stringify({
					packages: {
						"carrier@file:../carrier": {
							resolution: { directory: "../carrier" },
						},
					},
					snapshots: {
						"carrier@file:../carrier": {
							optionalDependencies: { child: reference },
						},
						[`child@${reference}`]: { optional: true },
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "child"),
			).toBeUndefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		["optional", "installed"],
		["optional", "other"],
		["required", "installed"],
		["required", "other"],
		// pnpm 10.33.2 resolves a 7 to 39 digit hex ref to a commit starting
		// with it, or fails with GIT_AMBIGUOUS_REF.
		["required", "installed prefix"],
		["required", "other prefix"],
		["optional", "other prefix"],
	] as const)(
		"keeps a pnpm hoisted %s Git package pinned to its commit (requested commit: %s)",
		async (kind, requested) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-hoisted-git-"),
				),
			);
			try {
				const commit =
					"0123456789abcdef0123456789abcdef01234567";
				const reference = `https://codeload.github.com/owner/leaf/tar.gz/${commit}`;
				// The owner may now request another full commit than pnpm installed.
				const request = `github:owner/leaf#${
					{
						installed: commit,
						other: "f".repeat(40),
						"installed prefix": commit.slice(0, 7),
						"other prefix": "fffffff",
					}[requested]
				}`;
				await writeManifests(root, {
					"": { dependencies: { carrier: "file:../carrier" } },
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						[kind === "optional"
							? "optionalDependencies"
							: "dependencies"]: { leaf: request },
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						virtualStoreDir: ".pnpm",
						hoistedLocations: {
							"carrier@file:../carrier": [
								"node_modules/carrier",
							],
							[`leaf@${reference}`]: ["node_modules/leaf"],
						},
					}),
				);
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						// pnpm 10.34.9 records a hosted Git dependency's codeload tarball.
						packages: {
							"carrier@file:../carrier": {
								resolution: {
									directory: "../carrier",
									type: "directory",
								},
							},
							[`leaf@${reference}`]: {
								resolution: { tarball: reference },
								version: "1.0.0",
							},
						},
						snapshots: {
							"carrier@file:../carrier": {
								[kind === "optional"
									? "optionalDependencies"
									: "dependencies"]: { leaf: reference },
							},
							[`leaf@${reference}`]:
								kind === "optional" ? { optional: true } : {},
						},
					}),
				);
				const resolving = resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				if (requested.startsWith("installed"))
					expect(
						(await resolving).find(
							({ name }) => name === "leaf",
						),
					).toMatchObject({
						localDirectory: join(root, "node_modules/leaf"),
						...(kind === "optional" ? { optional: true } : {}),
					});
				else if (kind === "optional")
					expect(
						(await resolving).find(
							({ name }) => name === "leaf",
						),
					).toBeUndefined();
				else await expect(resolving).rejects.toThrow();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("reads npm: aliases case-insensitively, as npm-package-arg does", () => {
		for (const spelling of ["npm:", "NPM:"]) {
			expect(isRegistryAlias(`${spelling}leaf@2.0.0`)).toBe(
				true,
			);
			expect(
				parseRegistryRequirement(
					"other",
					`${spelling}leaf@2.0.0`,
				),
			).toEqual({
				name: "leaf",
				requirement: "2.0.0",
			});
		}
	});

	it("keeps a recorded registry copy that an omitted optional file edge reaches", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-recorded-registry-inherited-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					private: true,
					workspaces: ["packages/*"],
					dependencies: { a: "1.0.0" },
				},
				// a's optional fork was omitted; npm hoisted registry leaf for another
				// package outside the scanned manifests.
				"packages/a": {
					name: "a",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "file:./vendor/leaf.tgz",
					},
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			await symlink(
				join(root, "packages/a"),
				join(root, "node_modules/a"),
				"dir",
			);
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					requires: true,
					packages: {
						"node_modules/a": {
							resolved: "packages/a",
							link: true,
						},
						// npm records the workspace member's own folder.
						"packages/a": { version: "1.0.0" },
						"node_modules/leaf": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/leaf-1.0.0.tgz",
						},
					},
				}),
			);
			// The server imports leaf by name.
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["leaf"]),
				registryStub(),
			);
			const leaf = graph.find(({ name }) => name === "leaf");
			expect(leaf?.localDirectory).toBeUndefined();
			expect(leaf).toMatchObject({
				resolved: "https://registry.example.test/leaf-1.0.0.tgz",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("reads no package from an npm archive whose manifest is not an object", () => {
		// A one-entry tarball: package/package.json containing JSON null.
		const contents = Buffer.from("null");
		const header = Buffer.alloc(512);
		header.write("package/package.json", 0);
		header.write("0000644\0", 100);
		header.write(
			`${contents.length.toString(8).padStart(11, "0")}\0`,
			124,
		);
		header.write("0", 156);
		header.fill(" ", 148, 156);
		let sum = 0;
		for (const byte of header) sum += byte;
		header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
		const body = Buffer.alloc(512);
		contents.copy(body);
		const archive = gzipSync(
			Buffer.concat([header, body, Buffer.alloc(1024)]),
		);
		expect(readPackedManifest(archive)).toBeUndefined();
	});

	it("keeps a workspace app's recorded registry copy when its optional file dependency is missing", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-app-missing-optional-file-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "root",
					private: true,
					workspaces: ["packages/*"],
				},
				// The app's own optional fork was not installed.
				"packages/site": {
					name: "site",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "file:./vendor/leaf.tgz",
					},
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					requires: true,
					packages: {
						"node_modules/leaf": {
							version: "1.0.0",
							resolved:
								"https://registry.example.test/leaf-1.0.0.tgz",
						},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/packages/site/`),
				new Set(["leaf"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				resolved: "https://registry.example.test/leaf-1.0.0.tgz",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["*", " * ", ""])(
		"pins a prerelease the registry selects for an absent optional child requested as %j",
		async (range) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-padded-wildcard-")),
			);
			try {
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: { child: range },
					},
				});
				// npm trims the request; for * the configured tag may name a prerelease.
				const graph = await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					{
						resolve: (name, requested) =>
							Promise.resolve(
								name === "child"
									? {
											version: "2.0.0-beta.1",
											resolved:
												"https://registry.example.test/child.tgz",
										}
									: registryStub().resolve(name, requested),
							),
					},
				);
				expect(
					graph.find(({ name }) => name === "child"),
				).toMatchObject({
					version: "2.0.0-beta.1",
					optional: true,
				});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ edge: "optional", failure: "E404", planned: true },
		{ edge: "optional", failure: "cutoff", planned: true },
		{ edge: "optional", failure: "ETIMEDOUT", planned: false },
		{ edge: "required", failure: "E404", planned: false },
	] as const)(
		"skips only an absent optional child the registry does not serve ($edge, $failure)",
		async ({ edge, failure, planned }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-registry-not-found-"),
				),
			);
			try {
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						[edge === "optional"
							? "optionalDependencies"
							: "dependencies"]: {
							child: "1.0.0",
						},
					},
				});
				// npm installs carrier without an optional child the registry
				// does not serve; a transient failure still stops the plan.
				const resolving = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					{
						resolve: (name, range) =>
							name === "child"
								? Promise.reject(
										failure === "E404"
											? new RegistryNotFound("child@1.0.0")
											: failure === "cutoff"
												? new NoEligibleVersion("child@1.0.0")
												: new Error("ETIMEDOUT"),
									)
								: registryStub().resolve(name, range),
					},
				);
				if (planned)
					expect(
						(await resolving).find(
							({ name }) => name === "child",
						),
					).toBeUndefined();
				else await expect(resolving).rejects.toThrow();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);
	it("ignores a leftover npm hidden lockfile beside a pnpm installation", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-leftover-hidden-lock-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					version: "1.0.0",
					dependencies: { ms: "^2.1.0" },
				},
				"node_modules/ms": { name: "ms", version: "2.1.3" },
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				"layoutVersion: 5\n",
			);
			// Left over from an earlier npm install of a local fork.
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					requires: true,
					packages: {
						"node_modules/ms": {
							version: "2.1.3",
							resolved: "file:fork.tgz",
						},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["ms"]),
				registryStub(),
			);
			// The registry copy stays in the plan, without a local source.
			const ms = graph.find(({ name }) => name === "ms");
			expect(ms).toMatchObject({ version: "2.1.3" });
			expect(ms!.localDirectory).toBeUndefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not attribute a hoisted registry package to an omitted optional local fork", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "yandex-hoisted-registry-"),
		);
		try {
			await writeManifests(root, {
				"": {
					dependencies: {
						carrier: "^1.0.0",
						provider: "^1.0.0",
					},
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: {
						leaf: "file:../vendor/leaf.tgz",
					},
				},
				"node_modules/provider": {
					name: "provider",
					version: "1.0.0",
					dependencies: { leaf: "^1.0.0" },
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["provider"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				resolved: "https://registry.example.test/leaf-1.0.0.tgz",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{
			linker: "isolated",
			stale: false,
			maxLength: 120,
			peer: false,
		},
		{
			linker: "isolated",
			stale: false,
			maxLength: 40,
			peer: false,
		},
		{
			linker: "isolated",
			stale: false,
			maxLength: "32",
			peer: true,
		},
		{
			linker: "isolated",
			stale: false,
			maxLength: 120,
			peer: true,
		},
		{
			linker: "hoisted",
			stale: false,
			maxLength: 120,
			peer: false,
		},
		{
			linker: "hoisted",
			stale: false,
			maxLength: "32",
			peer: true,
		},
		{
			linker: "isolated",
			stale: true,
			maxLength: 120,
			peer: false,
		},
		{
			linker: "hoisted",
			stale: true,
			maxLength: 120,
			peer: false,
		},
	])(
		"selects the current optional pnpm tarball ($linker, stale=$stale, maxLength=$maxLength, peer=$peer)",
		async ({ linker, stale, maxLength, peer }) => {
			const shortened = maxLength !== 120;
			const root = await mkdtemp(
				join(tmpdir(), "yandex-pnpm-local-edge-"),
			);
			try {
				const modules = "node_modules";
				const virtual = `${modules}/.pnpm`;
				const carrierPackage = "carrier@file:../carrier";
				const carrierLocator = peer
					? `${carrierPackage}(peer@file:../peer)`
					: carrierPackage;
				const name = shortened
					? "@example/optional-runtime-native-plugin"
					: "leaf";
				const tarball = `${name.replace(/^@/, "").replace("/", "-")}-1.0.0.tgz`;
				const leafReference = `file:../carrier/${tarball}`;
				const leafLocator = `${name}@${leafReference}`;
				// Actual directories emitted by pnpm 10.34.9. A configured max length
				// of 32 leaves no name prefix and is recorded as a string.
				const leafStore =
					maxLength === 40
						? "@exampl_a30f5f80a44498447b694ca8a341cd60"
						: maxLength === "32"
							? "_a30f5f80a44498447b694ca8a341cd60"
							: "leaf@file+..+carrier+leaf-1.0.0.tgz";
				const carrierStore =
					maxLength === "32"
						? "_2edff117121271c0dd6cbaf99f7a4568"
						: peer
							? "carrier@file+..+carrier_peer@file+..+peer"
							: "carrier@file+..+carrier";
				const carrier =
					linker === "isolated"
						? `${virtual}/${carrierStore}/node_modules/carrier`
						: `${modules}/carrier`;
				const leaf =
					linker === "isolated"
						? `${virtual}/${leafStore}/node_modules/${name}`
						: `${modules}/${name}`;
				await writeManifests(root, {
					"": { dependencies: { carrier: "file:../carrier" } },
					[carrier]: {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: {
							[name]: stale
								? "file:./new.tgz"
								: `file:./${tarball}`,
						},
					},
					[leaf]: { name, version: "1.0.0" },
				});
				if (linker === "isolated") {
					await symlink(
						join(root, carrier),
						join(root, modules, "carrier"),
						"dir",
					);
					const childSlot = resolve(root, carrier, "../", name);
					await mkdir(resolve(childSlot, "../"), {
						recursive: true,
					});
					await symlink(join(root, leaf), childSlot, "dir");
				}
				await mkdir(join(root, virtual), { recursive: true });
				await writeFile(
					join(root, modules, ".modules.yaml"),
					JSON.stringify({
						nodeLinker: linker,
						virtualStoreDir: ".pnpm",
						virtualStoreDirMaxLength: maxLength,
						...(linker === "hoisted"
							? {
									hoistedLocations: {
										[carrierLocator]: [carrier],
										[leafLocator]: [leaf],
									},
								}
							: {}),
					}),
				);
				await writeFile(
					join(root, virtual, "lock.yaml"),
					JSON.stringify({
						packages: {
							[carrierPackage]: {
								resolution: { directory: "../carrier" },
							},
							[leafLocator]: {
								resolution: { tarball: leafReference },
								version: "1.0.0",
							},
						},
						snapshots: {
							[carrierLocator]: {
								optionalDependencies: { [name]: leafReference },
							},
							[leafLocator]: { optional: true },
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					{
						resolve: () => {
							throw new Error(
								"must use the installed pnpm source",
							);
						},
					},
				);
				const planned = graph.find(
					(dependency) => dependency.name === name,
				);
				if (stale) expect(planned).toBeUndefined();
				else
					expect(planned).toMatchObject({
						localDirectory: await realpath(join(root, leaf)),
						optional: true,
					});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each(["isolated", "hoisted"] as const)(
		"keeps aliased and peer-resolved optional pnpm tarballs (%s)",
		async (linker) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-pnpm-alias-peer-")),
			);
			try {
				// Keys, references and directories written by pnpm 10.34.9.
				const carrierKey = "carrier@file:../carrier";
				const childKey = "child@file:../carrier/child-1.0.0.tgz";
				const leafReference =
					"file:../carrier/leaf-1.0.0.tgz(peer@file:../peer)";
				const leafKey = `leaf@${leafReference}`;
				const store = "node_modules/.pnpm";
				const isolated = linker === "isolated";
				const carrier = isolated
					? `${store}/carrier@file+..+carrier/node_modules/carrier`
					: "node_modules/carrier";
				const child = isolated
					? `${store}/child@file+..+carrier+child-1.0.0.tgz/node_modules/child`
					: "node_modules/alias";
				const leaf = isolated
					? `${store}/leaf@file+..+carrier+leaf-1.0.0.tgz_peer@file+..+peer/node_modules/leaf`
					: "node_modules/leaf";
				const peer = isolated
					? `${store}/peer@file+..+peer/node_modules/peer`
					: "node_modules/peer";
				await writeManifests(root, {
					"": { dependencies: { carrier: "file:../carrier" } },
					[carrier]: {
						name: "carrier",
						version: "1.0.0",
						dependencies: { peer: "file:../peer" },
						optionalDependencies: {
							alias: "file:./child-1.0.0.tgz",
							leaf: "file:./leaf-1.0.0.tgz",
						},
					},
					[child]: { name: "child", version: "1.0.0" },
					[leaf]: {
						name: "leaf",
						version: "1.0.0",
						peerDependencies: { peer: "*" },
					},
					[peer]: { name: "peer", version: "1.0.0" },
				});
				if (isolated) {
					const links: [string, string][] = [
						[carrier, "node_modules/carrier"],
						[child, `${carrier}/../alias`],
						[leaf, `${carrier}/../leaf`],
						[peer, `${carrier}/../peer`],
						[peer, `${leaf}/../peer`],
					];
					for (const [target, path] of links)
						await symlink(
							join(root, target),
							resolve(root, path),
							"dir",
						);
				}
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: linker,
						virtualStoreDir: ".pnpm",
						virtualStoreDirMaxLength: 120,
						...(isolated
							? {}
							: {
									hoistedLocations: {
										[carrierKey]: [carrier],
										"peer@file:../peer": [peer],
										[leafKey]: [leaf],
										[childKey]: [child],
									},
								}),
					}),
				);
				await mkdir(join(root, store), { recursive: true });
				await writeFile(
					join(root, store, "lock.yaml"),
					JSON.stringify({
						packages: {
							[carrierKey]: {
								resolution: { directory: "../carrier" },
							},
							[childKey]: {},
							"leaf@file:../carrier/leaf-1.0.0.tgz": {},
							"peer@file:../peer": {
								resolution: { directory: "../peer" },
							},
						},
						snapshots: {
							[carrierKey]: {
								dependencies: { peer: "file:../peer" },
								optionalDependencies: {
									alias: childKey,
									leaf: leafReference,
								},
							},
							[childKey]: { optional: true },
							[leafKey]: {
								dependencies: { peer: "file:../peer" },
								optional: true,
							},
							"peer@file:../peer": {},
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					{
						resolve: () => {
							throw new Error(
								"must use the installed pnpm source",
							);
						},
					},
				);
				// The alias is emitted under the name the runtime imports.
				const aliased = graph.find(
					({ localDirectory }) =>
						localDirectory === join(root, child),
				);
				expect(aliased).toMatchObject({
					name: "alias",
					optional: true,
				});
				expect(aliased?.location).toMatch(
					/(?:^|\/)node_modules\/alias$/,
				);
				expect(
					graph.find(
						({ localDirectory }) =>
							localDirectory === join(root, leaf),
					),
				).toMatchObject({ name: "leaf", optional: true });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each(
		(["optional", "required"] as const).flatMap((edge) =>
			(["current", "changed"] as const).map((request) => ({
				edge,
				request,
			})),
		),
	)(
		"follows pnpm's record for a nested hoisted $edge tarball ($request request)",
		async ({ edge, request }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-nested-stale-"),
				),
			);
			try {
				const leaf = "node_modules/carrier/node_modules/leaf";
				const oldKey = "leaf@file:../carrier/old.tgz";
				await writeManifests(root, {
					"": {
						dependencies: {
							carrier: "file:../carrier",
							leaf: "1.0.0",
						},
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						// The manifest changed after pnpm installed old.tgz.
						[edge === "optional"
							? "optionalDependencies"
							: "dependencies"]: {
							leaf:
								request === "current"
									? "file:./old.tgz"
									: "file:./new.tgz",
						},
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
					[leaf]: { name: "leaf", version: "1.0.0" },
				});
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						virtualStoreDir: ".pnpm",
						virtualStoreDirMaxLength: 120,
						hoistedLocations: {
							"carrier@file:../carrier": [
								"node_modules/carrier",
							],
							"leaf@1.0.0": ["node_modules/leaf"],
							[oldKey]: [leaf],
						},
					}),
				);
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						packages: {
							"carrier@file:../carrier": {
								resolution: { directory: "../carrier" },
							},
						},
						snapshots: {
							"carrier@file:../carrier": {
								[edge === "optional"
									? "optionalDependencies"
									: "dependencies"]: {
									leaf: "file:../carrier/old.tgz",
								},
							},
							[oldKey]:
								edge === "optional" ? { optional: true } : {},
							"leaf@1.0.0": {},
						},
					}),
				);
				const planning = resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				// A required edge cannot fall back to leaving the copy out.
				if (edge === "required" && request === "changed") {
					await expect(planning).rejects.toThrow(/"leaf"/);
					return;
				}
				const nested = (await planning).find(
					({ localDirectory }) =>
						localDirectory === join(root, leaf),
				);
				if (request === "changed") {
					// Neither the stale copy nor another leaf serves the changed request.
					expect(
						(await planning).some(({ name }) => name === "leaf"),
					).toBe(false);
					return;
				}
				expect(nested).toMatchObject({
					name: "leaf",
					...(edge === "optional" ? { optional: true } : {}),
				});
				// A required child stays required.
				if (edge === "required")
					expect(nested?.optional).not.toBe(true);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ linked: true, spec: "workspace:*" },
		{ linked: true, spec: "workspace:../leaf" },
		{ linked: true, spec: "workspace:leaf@^" },
		{ linked: true, spec: "workspace:leaf@~" },
		// pnpm reads an alias's "*" like "^" and "~", unconstrained, so a
		// prerelease workspace package satisfies it.
		{
			linked: true,
			spec: "workspace:leaf@*",
			version: "1.0.0-beta.1",
		},
		{ linked: false, spec: "workspace:*" },
	] as { linked: boolean; spec: string; version?: string }[])(
		"keeps a pnpm workspace member's optional workspace link ($spec, linked=$linked)",
		async ({ linked, spec, version = "1.0.0" }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-workspace-optional-"),
				),
			);
			try {
				// pnpm 10.34.9 links workspace:* into the declaring member's own
				// node_modules with either linker, even with shamefully-hoist.
				await writeManifests(root, {
					"": { name: "root", private: true },
					"packages/site": {
						name: "site",
						version: "1.0.0",
						dependencies: { a: "workspace:*" },
					},
					"packages/a": {
						name: "a",
						version: "1.0.0",
						optionalDependencies: { leaf: spec },
					},
					"packages/leaf": { name: "leaf", version },
					...(linked
						? {}
						: {
								"node_modules/leaf": {
									name: "leaf",
									version: "1.0.0",
								},
							}),
				});
				await writeFile(
					join(root, "pnpm-workspace.yaml"),
					'packages:\n  - "packages/*"\n',
				);
				await mkdir(join(root, "packages/site/node_modules"));
				await symlink(
					join(root, "packages/a"),
					join(root, "packages/site/node_modules/a"),
					"dir",
				);
				if (linked) {
					await mkdir(join(root, "packages/a/node_modules"));
					await symlink(
						join(root, "packages/leaf"),
						join(root, "packages/a/node_modules/leaf"),
						"dir",
					);
				}
				await mkdir(join(root, "node_modules/.pnpm"), {
					recursive: true,
				});
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "isolated",
						virtualStoreDir: ".pnpm",
						virtualStoreDirMaxLength: 120,
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						importers: {
							"packages/a": {
								optionalDependencies: {
									leaf: {
										specifier: spec,
										version: "link:../leaf",
									},
								},
							},
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/packages/site/`),
					new Set(["a"]),
					registryStub(),
				);
				const leaf = graph.find(({ name }) => name === "leaf");
				if (linked)
					expect(leaf).toMatchObject({
						localDirectory: join(root, "packages/leaf"),
						optional: true,
					});
				else expect(leaf).toBeUndefined();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps both names that link one workspace package", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-workspace-alias-"),
			),
		);
		try {
			// pnpm links both slots to the one workspace folder.
			await writeManifests(root, {
				"": { name: "root", private: true },
				"packages/site": {
					name: "site",
					version: "1.0.0",
					dependencies: {
						leaf: "workspace:*",
						alias: "workspace:leaf@*",
					},
				},
				"packages/leaf": { name: "leaf", version: "1.0.0" },
			});
			await writeFile(
				join(root, "pnpm-workspace.yaml"),
				'packages:\n  - "packages/*"\n',
			);
			await mkdir(join(root, "packages/site/node_modules"));
			for (const slot of ["leaf", "alias"])
				await symlink(
					join(root, "packages/leaf"),
					join(root, "packages/site/node_modules", slot),
					"dir",
				);
			await mkdir(join(root, "node_modules/.pnpm"), {
				recursive: true,
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "isolated",
					virtualStoreDir: ".pnpm",
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					importers: {
						"packages/leaf": {},
						"packages/site": {
							dependencies: {
								leaf: {
									specifier: "workspace:*",
									version: "link:../leaf",
								},
								alias: {
									specifier: "workspace:leaf@*",
									version: "link:../leaf",
								},
							},
						},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/packages/site/`),
				new Set(["leaf", "alias"]),
				registryStub(),
			);
			expect(
				graph
					.filter(
						({ localDirectory }) =>
							localDirectory === join(root, "packages/leaf"),
					)
					.map(({ name, location }) => [name, location])
					.sort(),
			).toEqual([
				["alias", "node_modules/alias"],
				["leaf", "node_modules/leaf"],
			]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
	it.each([
		{ spec: "workspace:*", version: "1.0.0" },
		// pnpm reads an alias's "*" unconstrained, like "^" and "~", so a
		// prerelease workspace package satisfies it.
		{ spec: "workspace:leaf@*", version: "1.0.0-beta.1" },
		// pnpm reads an empty reference as "*" too.
		{ spec: "workspace:", version: "1.0.0-beta.1" },
		// pnpm 10.33.2 installs a project with publishConfig.directory from
		// that folder and records it as the importer's publishDirectory.
		{ spec: "workspace:*", version: "1.0.0", publish: "dist" },
		// publishConfig.linkDirectory: false installs from the project folder,
		// while the importer still records the publish folder.
		{
			spec: "workspace:*",
			version: "1.0.0",
			publish: "dist",
			linkDirectory: false,
		},
		// A folder name may end in parentheses, which pnpm keeps in the
		// snapshot reference and the resolution's directory.
		{
			spec: "workspace:*",
			version: "1.0.0",
			publish: "dist(copy)",
		},
	])(
		"accepts an injected workspace child that its owner requests by workspace: range ($spec, $publish)",
		async ({
			spec,
			version,
			publish,
			linkDirectory,
		}: {
			spec: string;
			version: string;
			publish?: string;
			linkDirectory?: boolean;
		}) => {
			// The folder pnpm installs from.
			const from = linkDirectory === false ? undefined : publish;
			// pnpm 10.34.9 (probe) names a store folder for leaf(copy) leaf_copy.
			const folder = from
				? `+${from.replace("(", "_").replace(")", "")}`
				: "";
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-pnpm-injected-")),
			);
			try {
				// The layout of a real pnpm 10.33.2 install with injected workspace
				// packages and dedupeInjectedDeps off: the injected carrier keeps
				// leaf's workspace:* range, which pnpm records as file:packages/leaf.
				const store = join(root, "node_modules/.pnpm");
				const carrier = join(
					store,
					"carrier@file+packages+carrier/node_modules",
				);
				const leaf = join(
					store,
					`leaf@file+packages+leaf${folder}/node_modules`,
				);
				const carrierManifest = {
					name: "carrier",
					version: "1.0.0",
					main: "index.js",
					dependencies: { leaf: spec },
					dependenciesMeta: { leaf: { injected: true } },
				};
				await writeManifests(root, {
					"": { name: "root", private: true },
					"packages/site": {
						name: "site",
						version: "1.0.0",
						dependencies: { carrier: "workspace:*" },
						dependenciesMeta: { carrier: { injected: true } },
					},
					"packages/carrier": carrierManifest,
					"packages/leaf": {
						name: "leaf",
						version: version,
						main: "index.js",
					},
					[relative(root, join(carrier, "carrier"))]:
						carrierManifest,
					[relative(root, join(leaf, "leaf"))]: {
						name: "leaf",
						version: version,
						main: "index.js",
					},
				});
				await symlink(
					`../../leaf@file+packages+leaf${folder}/node_modules/leaf`,
					join(carrier, "leaf"),
					"dir",
				);
				await mkdir(join(root, "packages/site/node_modules"));
				await symlink(
					"../../../node_modules/.pnpm/carrier@file+packages+carrier/node_modules/carrier",
					join(root, "packages/site/node_modules/carrier"),
					"dir",
				);
				await writeFile(
					join(root, "pnpm-workspace.yaml"),
					"packages:\n  - packages/*\ndedupeInjectedDeps: false\n",
				);
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						injectedDeps: {
							"packages/carrier": [
								"node_modules/.pnpm/carrier@file+packages+carrier/node_modules/carrier",
							],
							"packages/leaf": [
								`node_modules/.pnpm/leaf@file+packages+leaf${folder}/node_modules/leaf`,
							],
						},
						layoutVersion: 5,
						nodeLinker: "isolated",
						packageManager: "pnpm@10.33.2",
						virtualStoreDir: ".pnpm",
					}),
				);
				await writeFile(
					join(store, "lock.yaml"),
					[
						"lockfileVersion: '9.0'",
						"importers:",
						"  .: {}",
						"  packages/carrier:",
						"    dependencies:",
						"      leaf:",
						"        specifier: " + spec,
						`        version: file:packages/leaf${from ? `/${from}` : ""}`,
						...(publish
							? [
									"  packages/leaf:",
									`    publishDirectory: ${publish}`,
									...(linkDirectory === false
										? ["    linkDirectory: false"]
										: []),
								]
							: ["  packages/leaf: {}"]),
						"  packages/site:",
						"    dependencies:",
						"      carrier:",
						"        specifier: workspace:*",
						"        version: file:packages/carrier",
						"packages:",
						"  carrier@file:packages/carrier:",
						"    resolution: {directory: packages/carrier, type: directory}",
						// pnpm 10.34.9 (probe) reads a final parenthesized group of
						// the packages key as a peer suffix and leaves it out.
						`  leaf@file:packages/leaf${from ? `/${from.replace("(copy)", "")}` : ""}:`,
						`    resolution: {directory: packages/leaf${from ? `/${from}` : ""}, type: directory}`,
						"snapshots:",
						"  carrier@file:packages/carrier:",
						"    dependencies:",
						`      leaf: file:packages/leaf${from ? `/${from}` : ""}`,
						`  leaf@file:packages/leaf${from ? `/${from}` : ""}: {}`,
						"",
					].join("\n"),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/packages/site/`),
					new Set(["carrier"]),
					registryStub(),
				);
				expect(
					graph.find(({ name }) => name === "leaf"),
				).toMatchObject({
					version,
					localDirectory: join(leaf, "leaf"),
				});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ rules: "pnpm", installed: "2.0.0" },
		{ rules: "npm", installed: "1.0.0" },
	] as const)(
		"checks a pnpm edge against pnpm's recorded overrides ($rules rule, leaf@$installed)",
		async ({ rules, installed }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-pnpm-overrides-")),
			);
			try {
				// pnpm applied carrier>leaf while reading carrier's manifest, which
				// still declares ^1; an npm-only rule says nothing about pnpm.
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
						...(rules === "npm"
							? { overrides: { carrier: { leaf: "2.0.0" } } }
							: {}),
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						dependencies: { leaf: "^1.0.0" },
					},
					"node_modules/leaf": {
						name: "leaf",
						version: installed,
					},
				});
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						virtualStoreDir: ".pnpm",
						hoistedLocations: {
							"carrier@1.0.0": ["node_modules/carrier"],
							[`leaf@${installed}`]: ["node_modules/leaf"],
						},
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						...(rules === "pnpm"
							? { overrides: { "carrier>leaf": "2.0.0" } }
							: {}),
						importers: {
							".": {
								dependencies: {
									carrier: {
										specifier: "1.0.0",
										version: "1.0.0",
									},
								},
							},
						},
						packages: {
							"carrier@1.0.0": {
								resolution: { integrity: "sha512-carrier" },
							},
							[`leaf@${installed}`]: {
								resolution: { integrity: "sha512-leaf" },
							},
						},
						snapshots: {
							"carrier@1.0.0": {
								dependencies: { leaf: installed },
							},
							[`leaf@${installed}`]: {},
						},
					}),
				);
				const graph = await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				expect(
					graph.find(({ name }) => name === "leaf"),
				).toMatchObject({ version: installed });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it('drops a peer that a pnpm "-" override removes', async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-removed-peer-")),
		);
		try {
			// pnpm 10.33.2 deletes carrier's leaf peer while reading its manifest,
			// so the installation supplies no leaf.
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					peerDependencies: { leaf: "^1.0.0", other: "^1.0.0" },
				},
				"node_modules/other": {
					name: "other",
					version: "1.0.0",
				},
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					virtualStoreDir: ".pnpm",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
						"other@1.0.0": ["node_modules/other"],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					overrides: { "carrier>leaf": "-" },
					importers: {
						".": {
							dependencies: {
								carrier: {
									specifier: "1.0.0",
									version: "1.0.0",
								},
							},
						},
					},
					packages: {
						"carrier@1.0.0": {
							resolution: { integrity: "sha512-carrier" },
							peerDependencies: { other: "^1.0.0" },
						},
						"other@1.0.0": {
							resolution: { integrity: "sha512-other" },
						},
					},
					snapshots: {
						"carrier@1.0.0(other@1.0.0)": {
							dependencies: { other: "1.0.0" },
						},
						"other@1.0.0": {},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			const carrier = graph.find(
				({ name }) => name === "carrier",
			);
			expect(carrier?.peerDependencies).toEqual({
				other: "1.0.0",
			});
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toBeUndefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps an optional peer that a pnpm file: override names as a peer", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-peer-file-override-"),
			),
		);
		try {
			// The lockfile and layout of a real pnpm 10.33.2 install: its override
			// hook adds leaf to carrier's dependencies, but pnpm still resolves a
			// name carrier also lists as a peer as that peer, and installs no leaf.
			await writeManifests(root, {
				"": {
					name: "app",
					version: "1.0.0",
					dependencies: { carrier: "file:./carrier-1.0.0.tgz" },
					pnpm: {
						overrides: {
							"carrier>leaf": "file:./vendor/leaf-1.0.0.tgz",
						},
					},
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					peerDependencies: { leaf: "^1.0.0" },
					peerDependenciesMeta: { leaf: { optional: true } },
				},
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					hoistedLocations: {
						"carrier@file:carrier-1.0.0.tgz": [
							"node_modules/carrier",
						],
					},
					layoutVersion: 5,
					nodeLinker: "hoisted",
					packageManager: "pnpm@10.33.2",
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				[
					"lockfileVersion: '9.0'",
					"overrides:",
					"  carrier>leaf: file:./vendor/leaf-1.0.0.tgz",
					"importers:",
					"  .:",
					"    dependencies:",
					"      carrier:",
					"        specifier: file:./carrier-1.0.0.tgz",
					"        version: file:carrier-1.0.0.tgz",
					"packages:",
					"  carrier@file:carrier-1.0.0.tgz:",
					"    resolution: {integrity: sha512-carrier, tarball: file:carrier-1.0.0.tgz}",
					"    version: 1.0.0",
					"    peerDependencies:",
					"      leaf: ^1.0.0",
					"    peerDependenciesMeta:",
					"      leaf:",
					"        optional: true",
					"snapshots:",
					"  carrier@file:carrier-1.0.0.tgz: {}",
					"",
				].join("\n"),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toBeUndefined();
			const carrier = graph.find(
				({ name }) => name === "carrier",
			);
			expect(carrier).toBeDefined();
			expect(carrier!.dependencies?.leaf).toBeUndefined();
			// The override leaves the peer declared, and optional.
			expect(carrier).toMatchObject({
				peerDependencies: { leaf: "^1.0.0" },
				peerDependenciesMeta: { leaf: { optional: true } },
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("places a hoisted package once when the carrier's archive omits its bundled copy", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-hoisted-bundle-member-"),
			),
		);
		try {
			// carrier lists leaf in bundleDependencies, but its archive held no
			// copy, so carrier resolves the application's leaf like npm does.
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: { carrier: "1.0.0", leaf: "1.0.0" },
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { leaf: "^1.0.0" },
					bundleDependencies: ["leaf"],
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier", "leaf"]),
				registryStub(),
			);
			const leaves = graph.filter(({ name }) => name === "leaf");
			expect(leaves).toHaveLength(1);
			expect(leaves[0]).not.toMatchObject({ inBundle: true });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("uses the correct nested lock pin when a hoisted alias has the wrong package identity", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "yandex-nested-alias-"),
		);
		try {
			await writeManifests(root, {
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { leaf: "npm:leaf@2.0.0" },
				},
				"node_modules/leaf": { name: "other", version: "2.0.0" },
			});
			const nested = "node_modules/carrier/node_modules/leaf";
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					packages: {
						"node_modules/carrier": { version: "1.0.0" },
						"node_modules/leaf": {
							name: "other",
							version: "2.0.0",
						},
						[nested]: {
							name: "leaf",
							version: "2.0.0",
							os: ["darwin"],
						},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				{
					resolve: () => {
						throw new Error("use the correct nested pin");
					},
				},
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				location: nested,
				version: "2.0.0",
				optional: true,
				os: ["darwin"],
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["npm", "pnpm"] as const)(
		"checks the installation of the ancestor slot holding an absent optional pin (%s ancestor)",
		async (ancestor) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-ancestor-pin-")),
			);
			try {
				const app = join(root, "app");
				await writeManifests(root, {
					app: {
						name: "app",
						version: "1.0.0",
						dependencies: { native: "1.0.0" },
					},
					"app/node_modules/native": {
						name: "native",
						version: "1.0.0",
						optionalDependencies: { variant: "^1.0.0" },
					},
				});
				// The nearest installation is managed by the other package manager.
				await writeFile(
					join(
						app,
						"node_modules",
						ancestor === "npm"
							? ".modules.yaml"
							: ".package-lock.json",
					),
					ancestor === "npm"
						? "layoutVersion: 5\n"
						: '{"lockfileVersion":3,"packages":{}}',
				);
				await mkdir(join(root, "node_modules"));
				await writeFile(
					join(
						root,
						"node_modules",
						ancestor === "npm"
							? ".package-lock.json"
							: ".modules.yaml",
					),
					ancestor === "npm"
						? '{"lockfileVersion":3,"packages":{}}'
						: "layoutVersion: 5\n",
				);
				// The only pin is in the ancestor slot.
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"node_modules/variant": {
								version: "1.2.3",
								resolved:
									"https://registry.example.test/variant-1.2.3.tgz",
								optional: true,
								os: ["darwin"],
							},
						},
					}),
				);
				const graph = await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${app}/`),
					new Set(["native"]),
					registryStub(),
				);
				const variant = graph.find(
					({ name }) => name === "variant",
				);
				if (ancestor === "npm")
					expect(variant).toMatchObject({
						version: "1.2.3",
						optional: true,
					});
				else
					expect(variant).toMatchObject({
						resolved:
							"https://registry.example.test/variant-^1.0.0.tgz",
						optional: true,
					});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("ignores a stale npm pin for an absent optional child of a pnpm installation", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "yandex-pnpm-child-lock-"),
		);
		try {
			await writeManifests(root, {
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { leaf: "^1.0.0" },
				},
			});
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				"layoutVersion: 5\n",
			);
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					packages: {
						"node_modules/carrier/node_modules/leaf": {
							version: "1.0.0",
							resolved: "file:leaf.tgz",
						},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				resolved:
					"https://registry.example.test/leaf-^1.0.0.tgz",
				optional: true,
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([false, true])(
		"finds the linked workspace package for an exact imports-map key (nested=%s)",
		async (nested) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-linked-imports-")),
			);
			try {
				const plugin = join(
					root,
					nested ? "packages/outer/plugin" : "packages/plugin",
				);
				const output = join(root, "app/server");
				await mkdir(plugin, { recursive: true });
				await mkdir(join(root, "node_modules"));
				await mkdir(output, { recursive: true });
				if (nested) {
					await mkdir(join(root, "app/node_modules"));
					await writeFile(
						join(root, "packages/outer/package.json"),
						'{"name":"outer","version":"1.0.0"}',
					);
					await symlink(
						join(root, "packages/outer"),
						join(root, "app/node_modules/outer"),
						"dir",
					);
				}
				await writeFile(
					join(plugin, "package.json"),
					JSON.stringify({
						name: "plugin",
						version: "1.0.0",
						exports: "./index.mjs",
					}),
				);
				await writeFile(
					join(plugin, "index.mjs"),
					"export default 42;",
				);
				await symlink(
					plugin,
					join(root, "node_modules/plugin"),
					"dir",
				);
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "package.json",
							contents: JSON.stringify({
								type: "module",
								imports: { "#plugin": "plugin" },
							}),
						},
						{ path: "index.mjs", contents: "import '#plugin';" },
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.packages).toEqual(new Set(["plugin"]));
				expect(trace.files).toContain(join(plugin, "index.mjs"));
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("names a CommonJS package that Node reaches past an empty nearer folder", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-empty-nearer-folder-"),
			),
		);
		try {
			// Node 22.12 require("dep") skips app/node_modules/dep, which has no
			// manifest or index, and loads the farther workspace link. An imports-map
			// target ("#dep") stops at the empty folder instead and fails.
			const dep = join(root, "packages/dep");
			const output = join(root, "app/server");
			await mkdir(dep, { recursive: true });
			await mkdir(join(root, "app/node_modules/dep"), {
				recursive: true,
			});
			await mkdir(join(root, "node_modules"));
			await mkdir(output, { recursive: true });
			await writeFile(
				join(dep, "package.json"),
				'{"name":"dep","version":"1.0.0"}',
			);
			await writeFile(
				join(dep, "index.js"),
				"module.exports = 42;",
			);
			await symlink(dep, join(root, "node_modules/dep"), "dir");
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('dep');" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages).toEqual(new Set(["dep"]));
			expect(trace.files).toContain(join(dep, "index.js"));
			// The planner looks the name up past the empty folder as Node does.
			await writeFile(
				join(root, "app/package.json"),
				JSON.stringify({
					name: "app",
					dependencies: { dep: "workspace:*" },
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/app/`),
				new Set(trace.packages),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "dep"),
			).toMatchObject({
				localDirectory: dep,
			});
			// An imports-map target stops at the empty folder and loads nothing.
			await writeFile(
				join(root, "app/package.json"),
				JSON.stringify({
					name: "app",
					imports: { "#dep": "dep" },
					dependencies: { dep: "workspace:*" },
				}),
			);
			const mapped = await traceRuntimeDependencies(
				[
					{
						path: "index.cjs",
						contents: "try { require('#dep'); } catch {}",
					},
				],
				pathToFileURL(`${output}/`),
			);
			expect(mapped.files).not.toContain(join(dep, "index.js"));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("preserves a nested optional Git override without an npm lock", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-nested-optional-override-"),
			),
		);
		try {
			const nested = "node_modules/carrier/node_modules/leaf";
			await writeManifests(root, {
				"": {
					dependencies: { carrier: "^1", leaf: "^1" },
					overrides: {
						carrier: { leaf: "github:owner/leaf#v1" },
					},
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { leaf: "^1" },
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
				[nested]: { name: "leaf", version: "1.1.0" },
			});
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier", "leaf"]),
				{
					resolve: (name, version) =>
						Promise.resolve({ name, version }),
				},
			);
			expect(
				graph.find(
					({ localDirectory }) =>
						localDirectory === join(root, nested),
				),
			).toMatchObject({ name: "leaf", optional: true });
			expect(
				graph.find(
					({ location }) => location === "node_modules/leaf",
				),
			).toMatchObject({ version: "1.0.0" });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ owner: "app", installed: true },
		{ owner: "carrier", installed: false },
	])(
		"plans npm --install-links optional directory layouts without a lock: $owner",
		async ({ owner, installed }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-install-links-")),
			);
			try {
				// Layouts written by npm 10.9.0 install --install-links
				// --no-package-lock. npm copies the application's directory but
				// does not install an installed package's optional directory.
				const declarer =
					owner === "app" ? "" : "node_modules/carrier";
				await writeManifests(root, {
					"": {
						name: "app",
						version: "1.0.0",
						...(owner === "app"
							? {
									optionalDependencies: {
										leaf: "file:./vendor/leaf",
									},
								}
							: {
									dependencies: { carrier: "file:../carrier" },
								}),
					},
					...(owner === "app"
						? {}
						: {
								[declarer]: {
									name: "carrier",
									version: "1.0.0",
									optionalDependencies: {
										leaf: "file:./vendor/leaf",
									},
								},
							}),
					[join(declarer, "vendor/leaf")]: {
						name: "leaf",
						version: "1.0.0",
					},
					...(installed
						? {
								"node_modules/leaf": {
									name: "leaf",
									version: "1.0.0",
								},
							}
						: {}),
				});
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set([owner === "app" ? "leaf" : "carrier"]),
					{
						resolve: () => {
							throw new Error(
								"must use installed local sources",
							);
						},
					},
				);
				const leaf = graph.find(({ name }) => name === "leaf");
				if (installed)
					expect(leaf).toMatchObject({
						localDirectory: join(root, "node_modules/leaf"),
					});
				else expect(leaf).toBeUndefined();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	// npm 10.9.0 (replayed with npm ls) checks a retained shrinkwrapped child
	// against its raw request, resolved from the app root once an override
	// matches the edge: a copy recorded beside the declarer is then invalid.
	it.each([
		{
			overridden: false,
			hoisted: false,
			recorded: "declarer",
			kept: true,
		},
		{
			overridden: true,
			hoisted: false,
			recorded: "declarer",
			kept: false,
		},
		{
			overridden: true,
			hoisted: false,
			recorded: "root",
			kept: true,
		},
		// A hoisted copy matching the override is not the shrinkwrapped binding.
		{
			overridden: true,
			hoisted: true,
			recorded: "root",
			kept: true,
		},
	] as const)(
		"resolves a shrinkwrapped optional file request from npm's base (overridden=$overridden, hoisted=$hoisted, recorded=$recorded)",
		async ({ overridden, hoisted, recorded, kept }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-shrinkwrap-file-")),
			);
			try {
				const carrier = "node_modules/carrier";
				const leaf = `${carrier}/node_modules/leaf`;
				await writeManifests(root, {
					"": {
						name: "app",
						version: "1.0.0",
						dependencies: { carrier: "1.0.0" },
						// npm checks a shrinkwrapped edge against its raw request.
						...(overridden
							? {
									overrides: {
										leaf: hoisted ? "2.0.0" : "file:./fork.tgz",
									},
								}
							: {}),
					},
					[carrier]: {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: {
							leaf: "file:./vendor/leaf.tgz",
						},
					},
					[leaf]: { name: "leaf", version: "1.0.0" },
					...(hoisted
						? {
								"node_modules/leaf": {
									name: "leaf",
									version: "2.0.0",
								},
							}
						: {}),
				});
				await writeFile(
					join(root, carrier, "npm-shrinkwrap.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "carrier", version: "1.0.0" },
							"node_modules/leaf": {
								version: "1.0.0",
								resolved: "file:vendor/leaf.tgz",
								optional: true,
							},
						},
					}),
				);
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { name: "app", version: "1.0.0" },
							[carrier]: {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/carrier-1.0.0.tgz",
								hasShrinkwrap: true,
							},
							[leaf]: {
								name: "leaf",
								version: "1.0.0",
								resolved:
									recorded === "root"
										? "file:vendor/leaf.tgz"
										: `file:${carrier}/vendor/leaf.tgz`,
								optional: true,
							},
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					{ resolve: () => Promise.resolve({}) },
				);
				// Both lookups of the edge bind Node's nearest slot, the nested copy.
				expect(
					graph
						.filter(({ name }) => name === "leaf")
						.map(({ localDirectory, optional }) => ({
							localDirectory,
							optional,
						})),
				).toEqual(
					kept
						? [
								{
									localDirectory: join(root, leaf),
									optional: true,
								},
							]
						: [],
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{
			planned: false,
			load: "relative",
			emitted: "node_modules/sibling",
		},
		{
			planned: true,
			load: "relative",
			emitted: "node_modules/sibling",
		},
		{
			planned: true,
			load: "relative",
			emitted: "node_modules/other/node_modules/sibling",
		},
		{
			planned: true,
			load: "package",
			emitted: "node_modules/local/node_modules/sibling",
		},
	] as const)(
		"requires a traced sibling of a local archive to stay reachable: $load to $emitted (planned=$planned)",
		async ({ planned, load, emitted }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-archive-sibling-")),
			);
			try {
				const localDirectory = join(root, "node_modules/local");
				const sibling = join(root, "node_modules/sibling");
				for (const [name, directory, code] of [
					[
						"local",
						localDirectory,
						load === "relative"
							? "import '../sibling/index.mjs';"
							: "import 'sibling';",
					],
					["sibling", sibling, "export default 42;"],
				] as const) {
					await mkdir(directory, { recursive: true });
					await writeFile(
						join(directory, "package.json"),
						JSON.stringify({
							name,
							version: "1.0.0",
							exports: "./index.mjs",
						}),
					);
					await writeFile(join(directory, "index.mjs"), code);
				}
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.mjs", contents: "import 'local';" }],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(
					join(sibling, "index.mjs"),
				);
				const result = planLocalArchives(
					[
						{
							name: "local",
							version: "1.0.0",
							location: "node_modules/local",
							localDirectory,
						},
						...(planned
							? [
									{
										name: "sibling",
										version: "1.0.0",
										location: emitted,
										installedDirectory: sibling,
									},
								]
							: []),
					],
					trace,
				);
				if (!planned)
					await expect(result).rejects.toThrow(
						/outside the package and absent from its npm archive/,
					);
				else if (emitted.startsWith("node_modules/other/"))
					await expect(result).rejects.toThrow(
						/places its package where that load cannot reach it/,
					);
				else {
					const { files } = await result;
					expect(files).toHaveLength(1);
					expect(files[0]?.path).toMatch(/\.tgz$/);
				}
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ emitted: "node_modules/b", accepted: false },
		{ emitted: "node_modules/shared/b", accepted: true },
	])(
		"checks a relative load by its path, not a package lookup ($emitted)",
		async ({ emitted, accepted }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-archive-relative-request-"),
				),
			);
			try {
				const localDirectory = join(root, "node_modules/local");
				const owner = join(root, "node_modules/shared/b");
				await writeManifests(root, {
					"node_modules/local": {
						name: "local",
						version: "1.0.0",
						main: "index.cjs",
					},
					"node_modules/shared/b": {
						name: "b",
						version: "1.0.0",
					},
				});
				await writeFile(
					join(localDirectory, "index.cjs"),
					"require('../shared/b/index.cjs');",
				);
				await writeFile(
					join(owner, "index.cjs"),
					"module.exports = 1;",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.cjs", contents: "require('local');" }],
					pathToFileURL(`${output}/`),
				);
				const result = planLocalArchives(
					[
						{
							name: "local",
							version: "1.0.0",
							location: "node_modules/local",
							localDirectory,
						},
						{
							name: "b",
							version: "1.0.0",
							location: emitted,
							installedDirectory: owner,
						},
					],
					trace,
				);
				// Node never retries a failed relative request as a package lookup.
				if (accepted)
					await expect(result).resolves.toBeDefined();
				else
					await expect(result).rejects.toThrow(
						/places its package where that load cannot reach it/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("does not deliver a relative load through a link that npm pack omits", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-archive-bridge-link-"),
			),
		);
		try {
			const localDirectory = join(root, "node_modules/local");
			// A longer root than the loading package, as the review describes.
			const owner = join(
				root,
				"node_modules/bridge-provider-package",
			);
			await writeManifests(root, {
				"node_modules/local": {
					name: "local",
					version: "1.0.0",
					main: "index.cjs",
				},
				"node_modules/bridge-provider-package": {
					name: "bridge-provider-package",
					version: "1.0.0",
				},
			});
			await writeFile(
				join(localDirectory, "index.cjs"),
				"require('./bridge/index.cjs');",
			);
			await writeFile(
				join(owner, "index.cjs"),
				"module.exports = 1;",
			);
			await symlink(
				owner,
				join(localDirectory, "bridge"),
				"dir",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('local');" }],
				pathToFileURL(`${output}/`),
			);
			await expect(
				planLocalArchives(
					[
						{
							name: "local",
							version: "1.0.0",
							location: "node_modules/local",
							localDirectory,
						},
						{
							name: "bridge-provider-package",
							version: "1.0.0",
							location: "node_modules/bridge-provider-package",
							installedDirectory: owner,
						},
					],
					trace,
				),
			).rejects.toThrow(/omits bridge/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{
			load: "both",
			code: "require('b'); require('./bridge/index.cjs');",
			// npm pack omits the bridge link that this path goes through.
			error: /omits bridge/,
		},
		{
			load: "extension",
			code: "require('./link');",
			error: /omits link\.js/,
		},
		{
			load: "dirname",
			code: "require(require('path').join(__dirname, '../b/index.cjs'));",
			error: undefined,
		},
		{
			load: "dirname own file",
			code: "require(require('path').join(__dirname, 'helper.cjs'));",
			error: undefined,
		},
		// nft reports a __dirname join and a literal absolute path alike; only
		// the literal keeps naming the build machine's folder once relocated.
		{
			load: "absolute sibling",
			code: "require('ROOT/node_modules/b/index.cjs');",
			error: /absolute build path/,
		},
		{
			load: "absolute own file",
			code: "require('ROOT/node_modules/local/helper.cjs');",
			error: /absolute build path/,
		},
		// The same literal with each "/" written as a Unicode escape.
		{
			load: "escaped absolute own file",
			code: "require('ESCAPED/node_modules/local/helper.cjs');",
			error: /absolute build path/,
		},
	] as const)(
		"checks every way a local archive loads a sibling: $load",
		async ({ load, code, error }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-archive-loads-")),
			);
			try {
				const localDirectory = join(root, "node_modules/local");
				const owner = join(root, "node_modules/b");
				await writeManifests(root, {
					"node_modules/local": {
						name: "local",
						version: "1.0.0",
						main: "index.cjs",
					},
					"node_modules/b": {
						name: "b",
						version: "1.0.0",
						main: "index.cjs",
					},
				});
				// Each absolute path is written as a JavaScript string literal,
				// so a Windows path keeps its backslashes escaped.
				await writeFile(
					join(localDirectory, "index.cjs"),
					code.replace(
						/'(ROOT|ESCAPED)\/([^']*)'/g,
						(_, kind: string, rest: string) => {
							const literal = JSON.stringify(join(root, rest));
							return kind === "ROOT"
								? literal
								: literal.replaceAll("/", "\\u002f");
						},
					),
				);
				await writeFile(
					join(localDirectory, "helper.cjs"),
					"module.exports = 1;",
				);
				await writeFile(
					join(owner, "index.cjs"),
					"module.exports = 1;",
				);
				if (load === "both")
					await symlink(
						owner,
						join(localDirectory, "bridge"),
						"dir",
					);
				if (load === "extension")
					await symlink(
						join(owner, "index.cjs"),
						join(localDirectory, "link.js"),
					);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.cjs", contents: "require('local');" }],
					pathToFileURL(`${output}/`),
				);
				const result = planLocalArchives(
					[
						{
							name: "local",
							version: "1.0.0",
							location: "node_modules/local",
							localDirectory,
						},
						{
							name: "b",
							version: "1.0.0",
							location: "node_modules/b",
							installedDirectory: owner,
						},
					],
					trace,
				);
				// A __dirname path keeps its layout relative to the package at runtime.
				if (error) await expect(result).rejects.toThrow(error);
				else await expect(result).resolves.toBeDefined();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ read: "ROOT", accepted: false },
		{
			read: "require('path').join(__dirname, 'config.json')",
			accepted: true,
		},
		// A comment that quotes the build path is no fixed read.
		{
			read: "COMMENT",
			accepted: true,
		},
	])(
		"checks how a local package reads a packed asset: $read",
		async ({ read, accepted }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-fixed-asset-read-"),
				),
			);
			try {
				const local = join(root, "node_modules/a");
				await writeManifests(root, {
					"node_modules/a": {
						name: "a",
						version: "1.0.0",
						main: "index.cjs",
					},
				});
				await writeFile(join(local, "config.json"), "{}");
				await writeFile(
					join(local, "index.cjs"),
					read === "COMMENT"
						? `// Was ${JSON.stringify(join(local, "config.json"))}.\nmodule.exports = require('fs').readFileSync(require('path').join(__dirname, 'config.json'), 'utf8');`
						: `module.exports = require('fs').readFileSync(${
								read === "ROOT"
									? JSON.stringify(join(local, "config.json"))
									: read
							}, 'utf8');`,
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.cjs", contents: "require('a');" }],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(
					join(local, "config.json"),
				);
				const planning = planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory: local,
						},
					],
					trace,
				);
				if (accepted)
					await expect(planning).resolves.toBeDefined();
				else
					await expect(planning).rejects.toThrow(
						/absolute build path/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ request: "./helper.cjs", accepted: true },
		{ request: "./helper", accepted: true },
		// require loads a folder through its own package.json main.
		{ request: "./helpers", accepted: true },
		// A trailing slash names the folder, not the helpers.js beside it.
		{ request: "./helpers/", accepted: true },
		{ request: "./indexed/", accepted: true },
		// A folder's main can name a file outside it.
		{ request: "./outward", accepted: true },
		// Node resolves this from the linked source folder's real path; the
		// installed package is named widget, so it then looks for widget-src.
		{ request: "../widget-src/helper.cjs", accepted: false },
	])(
		"checks a linked local package's relative request from its installed folder: $request",
		async ({ request, accepted }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-linked-relative-")),
			);
			try {
				const source = join(root, "packages/widget-src");
				await writeManifests(root, {
					"packages/widget-src": {
						name: "widget",
						version: "1.0.0",
						main: "index.cjs",
					},
				});
				await writeFile(
					join(source, "index.cjs"),
					`module.exports = require(${JSON.stringify(request)});`,
				);
				await writeFile(
					join(source, "helper.cjs"),
					"module.exports = 1;",
				);
				// require adds .js, not .cjs, to an extensionless request.
				await writeFile(
					join(source, "helper.js"),
					"module.exports = 1;",
				);
				await mkdir(join(source, "helpers"));
				await writeFile(
					join(source, "helpers/package.json"),
					JSON.stringify({ main: "./entry.cjs" }),
				);
				await writeFile(
					join(source, "helpers/entry.cjs"),
					"module.exports = 1;",
				);
				if (request === "./outward") {
					await mkdir(join(source, "outward"));
					await writeFile(
						join(source, "outward/package.json"),
						JSON.stringify({ main: "../helper.cjs" }),
					);
				}
				if (request.endsWith("/")) {
					await writeFile(
						join(source, "helpers.js"),
						"module.exports = 1;",
					);
					await mkdir(join(source, "indexed"));
					await writeFile(
						join(source, "indexed/index.js"),
						"module.exports = 1;",
					);
				}
				await mkdir(join(root, "node_modules"));
				await symlink(
					source,
					join(root, "node_modules/widget"),
					"dir",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "index.cjs",
							contents: "require('widget');",
						},
					],
					pathToFileURL(`${output}/`),
				);
				if (request === "./helper")
					expect(trace.files).toContain(
						join(source, "helper.js"),
					);
				const planning = planLocalArchives(
					[
						{
							name: "widget",
							version: "1.0.0",
							location: "node_modules/widget",
							localDirectory: source,
						},
					],
					trace,
				);
				if (accepted)
					await expect(planning).resolves.toBeDefined();
				else
					await expect(planning).rejects.toThrow(
						/leaves the package/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		// ES module requests are URLs: Node decodes %20 and drops the query.
		{
			code: "import './helper%20file.mjs?v=1';",
			accepted: true,
		},
		{
			code: "import '../widget-src/helper%20file.mjs';",
			accepted: false,
		},
		// A module-relative asset read, which nft evaluates to an absolute path.
		{
			code: "import { readFileSync } from 'node:fs'; export default readFileSync(new URL('./config.json', import.meta.url));",
			accepted: true,
		},
		{
			code: "import { readFileSync } from 'node:fs'; export default readFileSync(new URL('../widget-src/config.json', import.meta.url));",
			accepted: false,
		},
	])(
		"checks a linked ES module package's relative load from its installed folder: $code",
		async ({ code, accepted }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-linked-esm-relative-"),
				),
			);
			try {
				const source = join(root, "packages/widget-src");
				await writeManifests(root, {
					"packages/widget-src": {
						name: "widget",
						version: "1.0.0",
						main: "index.mjs",
					},
				});
				await writeFile(join(source, "index.mjs"), code);
				await writeFile(
					join(source, "helper file.mjs"),
					"export {};",
				);
				await writeFile(join(source, "config.json"), "{}");
				await mkdir(join(root, "node_modules"));
				await symlink(
					source,
					join(root, "node_modules/widget"),
					"dir",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.mjs", contents: "import 'widget';" }],
					pathToFileURL(`${output}/`),
				);
				const planning = planLocalArchives(
					[
						{
							name: "widget",
							version: "1.0.0",
							location: "node_modules/widget",
							localDirectory: source,
						},
					],
					trace,
				);
				if (accepted)
					await expect(planning).resolves.toBeDefined();
				else
					await expect(planning).rejects.toThrow(
						/leaves the package/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ emitted: "node_modules/b", accepted: true },
		{
			emitted: "node_modules/other/node_modules/b",
			accepted: false,
		},
	])(
		"keeps an asset read of a sibling manifest at its path ($emitted)",
		async ({ emitted, accepted }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-archive-manifest-asset-"),
				),
			);
			try {
				const localDirectory = join(root, "node_modules/local");
				const owner = join(root, "node_modules/b");
				await writeManifests(root, {
					"node_modules/local": {
						name: "local",
						version: "1.0.0",
						exports: "./index.mjs",
					},
					"node_modules/b": { name: "b", version: "1.0.0" },
				});
				// nft traces this read as an asset of the manifest.
				await writeFile(
					join(localDirectory, "index.mjs"),
					"import { readFileSync } from 'node:fs'; readFileSync(new URL('../b/package.json', import.meta.url));",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.mjs", contents: "import 'local';" }],
					pathToFileURL(`${output}/`),
				);
				const result = planLocalArchives(
					[
						{
							name: "local",
							version: "1.0.0",
							location: "node_modules/local",
							localDirectory,
						},
						{
							name: "b",
							version: "1.0.0",
							location: emitted,
							installedDirectory: owner,
						},
					],
					trace,
				);
				if (accepted)
					await expect(result).resolves.toBeDefined();
				else
					await expect(result).rejects.toThrow(
						/places its package where that load cannot reach it/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{
			emitted: "node_modules/local/node_modules/b",
			accepted: true,
		},
		{ emitted: "node_modules/b", accepted: false },
	])(
		"keeps a relative load into the package's own node_modules ($emitted)",
		async ({ emitted, accepted }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-archive-own-modules-"),
				),
			);
			try {
				const localDirectory = join(root, "node_modules/local");
				const owner = join(localDirectory, "node_modules/b");
				await writeManifests(root, {
					"node_modules/local": {
						name: "local",
						version: "1.0.0",
						main: "index.cjs",
					},
					"node_modules/local/node_modules/b": {
						name: "b",
						version: "1.0.0",
					},
				});
				await writeFile(
					join(localDirectory, "index.cjs"),
					"require('./node_modules/b/data.json');",
				);
				await writeFile(join(owner, "data.json"), "{}");
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.cjs", contents: "require('local');" }],
					pathToFileURL(`${output}/`),
				);
				const result = planLocalArchives(
					[
						{
							name: "local",
							version: "1.0.0",
							location: "node_modules/local",
							localDirectory,
						},
						{
							name: "b",
							version: "1.0.0",
							location: emitted,
							installedDirectory: owner,
						},
					],
					trace,
				);
				if (accepted)
					await expect(result).resolves.toBeDefined();
				else
					await expect(result).rejects.toThrow(
						/places its package where that load cannot reach it/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("rejects an extensionless load through a link whatever the linked package's path", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-archive-long-link-")),
		);
		try {
			const localDirectory = join(root, "node_modules/local");
			// A longer root than the loading package.
			const owner = join(
				root,
				"node_modules/long-sibling-package",
			);
			await writeManifests(root, {
				"node_modules/local": {
					name: "local",
					version: "1.0.0",
					main: "index.cjs",
				},
				"node_modules/long-sibling-package": {
					name: "long-sibling-package",
					version: "1.0.0",
				},
			});
			await writeFile(
				join(localDirectory, "index.cjs"),
				"require('./bridge');",
			);
			await writeFile(
				join(owner, "index.js"),
				"module.exports = 1;",
			);
			await symlink(
				join(owner, "index.js"),
				join(localDirectory, "bridge.js"),
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('local');" }],
				pathToFileURL(`${output}/`),
			);
			await expect(
				planLocalArchives(
					[
						{
							name: "local",
							version: "1.0.0",
							location: "node_modules/local",
							localDirectory,
						},
						{
							name: "long-sibling-package",
							version: "1.0.0",
							location: "node_modules/long-sibling-package",
							installedDirectory: owner,
						},
					],
					trace,
				),
			).rejects.toThrow(/omits bridge\.js/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ emitted: "node_modules/b", accepted: true },
		{
			emitted: "node_modules/local/node_modules/b",
			accepted: false,
		},
	])(
		"checks an asset read beside an import of the same file ($emitted)",
		async ({ emitted, accepted }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-archive-import-and-asset-"),
				),
			);
			try {
				const localDirectory = join(root, "node_modules/local");
				const owner = join(root, "node_modules/b");
				await writeManifests(root, {
					"node_modules/local": {
						name: "local",
						version: "1.0.0",
						exports: "./index.mjs",
					},
					"node_modules/b": {
						name: "b",
						version: "1.0.0",
						exports: { "./data.json": "./data.json" },
					},
				});
				await writeFile(join(owner, "data.json"), "{}");
				// The import reaches b by name; the read needs ../b/data.json.
				await writeFile(
					join(localDirectory, "index.mjs"),
					"import 'b/data.json' with { type: 'json' }; import { readFileSync } from 'node:fs'; readFileSync(new URL('../b/data.json', import.meta.url));",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.mjs", contents: "import 'local';" }],
					pathToFileURL(`${output}/`),
				);
				const result = planLocalArchives(
					[
						{
							name: "local",
							version: "1.0.0",
							location: "node_modules/local",
							localDirectory,
						},
						{
							name: "b",
							version: "1.0.0",
							location: emitted,
							installedDirectory: owner,
						},
					],
					trace,
				);
				if (accepted)
					await expect(result).resolves.toBeDefined();
				else
					await expect(result).rejects.toThrow(
						/places its package where that load cannot reach it/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("names the package Node selects through module-sync in an imports map", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-module-sync-"),
			),
		);
		try {
			await writeManifests(root, {
				"node_modules/sync-dep": {
					name: "sync-dep",
					version: "1.0.0",
					main: "index.js",
				},
				"node_modules/fallback-dep": {
					name: "fallback-dep",
					version: "1.0.0",
					main: "index.js",
				},
			});
			for (const name of ["sync-dep", "fallback-dep"])
				await writeFile(
					join(root, "node_modules", name, "index.js"),
					"module.exports = 1;",
				);
			const output = join(root, "server");
			await mkdir(output);
			// Node 22.12 selects module-sync for require and import alike.
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							imports: {
								"#dep": {
									"module-sync": "sync-dep",
									default: "fallback-dep",
								},
							},
						}),
					},
					{ path: "index.cjs", contents: "require('#dep');" },
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages).toEqual(new Set(["sync-dep"]));
			expect(trace.files).toContain(
				join(root, "node_modules/sync-dep/index.js"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("checks an asset read by the reader, not by another package that imports the file", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-archive-asset-reader-"),
			),
		);
		try {
			// A is deeper than its emitted slot, so a path check from A would fail.
			const localDirectory = join(root, "packages/group/a");
			const owner = join(root, "node_modules/b");
			await writeManifests(root, {
				"packages/group/a": {
					name: "a",
					version: "1.0.0",
					exports: "./index.mjs",
				},
				"node_modules/c": {
					name: "c",
					version: "1.0.0",
					exports: "./index.mjs",
				},
				"node_modules/b": {
					name: "b",
					version: "1.0.0",
					exports: { "./data.json": "./data.json" },
				},
			});
			await writeFile(join(owner, "data.json"), "{}");
			await writeFile(
				join(localDirectory, "index.mjs"),
				"import 'b/data.json' with { type: 'json' };",
			);
			await writeFile(
				join(root, "node_modules/c/index.mjs"),
				"import { readFileSync } from 'node:fs'; readFileSync(new URL('../b/data.json', import.meta.url));",
			);
			await mkdir(join(root, "node_modules/a", ".."), {
				recursive: true,
			});
			await symlink(
				localDirectory,
				join(root, "node_modules/a"),
				"dir",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "index.mjs",
						contents: "import 'a'; import 'c';",
					},
				],
				pathToFileURL(`${output}/`),
			);
			await expect(
				planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory,
						},
						{
							name: "b",
							version: "1.0.0",
							location: "node_modules/b",
							installedDirectory: owner,
						},
						{
							name: "c",
							version: "1.0.0",
							location: "node_modules/c",
							installedDirectory: join(root, "node_modules/c"),
						},
					],
					trace,
				),
			).resolves.toBeDefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("records an imports-map package that nft cannot resolve", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-wildcard-external-"),
			),
		);
		try {
			await writeManifests(root, {
				"node_modules/example-runtime": {
					name: "example-runtime",
					version: "1.0.0",
				},
			});
			await writeFile(
				join(root, "node_modules/example-runtime/feature.js"),
				"module.exports = 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			// nft does not resolve an external target behind a wildcard key.
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							imports: { "#dep/*": "example-runtime/*" },
						}),
					},
					{
						path: "index.mjs",
						contents: "import '#dep/feature.js';",
					},
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages).toEqual(
				new Set(["example-runtime"]),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ emitted: "node_modules/b", accepted: true },
		{
			emitted: "node_modules/local/node_modules/b",
			accepted: false,
		},
	])(
		"checks a static JavaScript read beside an import of the same file ($emitted)",
		async ({ emitted, accepted }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-trace-js-read-")),
			);
			try {
				const localDirectory = join(root, "node_modules/local");
				const owner = join(root, "node_modules/b");
				await writeManifests(root, {
					"node_modules/local": {
						name: "local",
						version: "1.0.0",
						exports: "./index.mjs",
					},
					"node_modules/b": { name: "b", version: "1.0.0" },
				});
				await writeFile(
					join(owner, "index.js"),
					"module.exports = 1;",
				);
				// nft emits a JavaScript read as a dependency; its analysis keeps the read.
				await writeFile(
					join(localDirectory, "index.mjs"),
					"import 'b/index.js'; import { readFileSync } from 'node:fs'; readFileSync(new URL('../b/index.js', import.meta.url));",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.mjs", contents: "import 'local';" }],
					pathToFileURL(`${output}/`),
				);
				const result = planLocalArchives(
					[
						{
							name: "local",
							version: "1.0.0",
							location: "node_modules/local",
							localDirectory,
						},
						{
							name: "b",
							version: "1.0.0",
							location: emitted,
							installedDirectory: owner,
						},
					],
					trace,
				);
				if (accepted)
					await expect(result).resolves.toBeDefined();
				else
					await expect(result).rejects.toThrow(
						/places its package where that load cannot reach it/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("traces a local package's wildcard imports-map target that nft cannot resolve", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-archive-imports-wildcard-"),
			),
		);
		try {
			const localDirectory = join(root, "node_modules/a");
			const b = join(root, "node_modules/b");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					exports: "./index.mjs",
					imports: { "#dep/*": "b/*" },
				},
				// npm pack leaves dist.js out of b's archive.
				"node_modules/b": {
					name: "b",
					version: "1.0.0",
					files: ["index.js"],
				},
			});
			await writeFile(
				join(localDirectory, "index.mjs"),
				"import '#dep/dist.js';",
			);
			await writeFile(
				join(b, "index.js"),
				"module.exports = 1;",
			);
			await writeFile(join(b, "dist.js"), "module.exports = 2;");
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'a';" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(join(b, "dist.js"));
			await expect(
				planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory,
						},
						{
							name: "b",
							version: "1.0.0",
							location: "node_modules/b",
							localDirectory: b,
						},
					],
					trace,
				),
			).rejects.toThrow(/omits dist\.js/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("reads a planned file under a linked folder of the server output", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-planned-under-link-"),
			),
		);
		try {
			await writeManifests(root, {
				"node_modules/dep": {
					name: "dep",
					version: "1.0.0",
					main: "index.js",
				},
			});
			await writeFile(
				join(root, "node_modules/dep/index.js"),
				"module.exports = 1;",
			);
			const output = join(root, "server");
			await mkdir(join(output, "real"), { recursive: true });
			await symlink(
				join(output, "real"),
				join(output, "vendor"),
				"dir",
			);
			// Preparation writes vendor/entry.mjs later; nft reads it as real/entry.mjs.
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "vendor/entry.mjs",
						contents: "import 'dep';",
					},
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages).toEqual(new Set(["dep"]));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("reads an imports map from a planned binary manifest, not the file it replaces", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-binary-manifest-"),
			),
		);
		try {
			await writeManifests(root, {
				"node_modules/b": { name: "b", version: "1.0.0" },
				"node_modules/c": { name: "c", version: "1.0.0" },
				// The file on disk that the planned manifest replaces.
				server: { imports: { "#dep/*": "c/*" } },
			});
			for (const name of ["b", "c"])
				await writeFile(
					join(root, "node_modules", name, "feature.js"),
					"module.exports = 1;",
				);
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						// The planned manifest replaces server/package.json on disk.
						binaryContents: Buffer.from(
							JSON.stringify({ imports: { "#dep/*": "b/*" } }),
						),
					},
					{
						path: "index.mjs",
						contents: "import '#dep/feature.js';",
					},
				],
				pathToFileURL(`${root}/server/`),
			);
			expect(trace.packages).toEqual(new Set(["b"]));
			expect(trace.files).toContain(
				join(root, "node_modules/b/feature.js"),
			);
			expect(trace.files).not.toContain(
				join(root, "node_modules/c/feature.js"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("resolves an imports-map target from the declaring package, not a nested copy", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-declaring-scope-"),
			),
		);
		try {
			const a = join(root, "node_modules/a");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					exports: "./sub/entry.mjs",
					imports: { "#dep": "dep" },
				},
				"node_modules/a/node_modules/dep": {
					name: "dep",
					version: "1.0.0",
					main: "index.js",
				},
				// A copy beside the importing file that Node's imports map ignores.
				"node_modules/a/sub/node_modules/dep": {
					name: "dep",
					version: "2.0.0",
					main: "index.js",
				},
			});
			await writeFile(
				join(a, "sub/entry.mjs"),
				"import '#dep';",
			);
			for (const copy of [
				"node_modules/dep",
				"sub/node_modules/dep",
			])
				await writeFile(
					join(a, copy, "index.js"),
					"module.exports = 1;",
				);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'a';" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(
				join(a, "node_modules/dep/index.js"),
			);
			expect(trace.files).not.toContain(
				join(a, "sub/node_modules/dep/index.js"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		["imports map", "import '#config';"],
		["bare import", "import 'b/config%20prod.mjs';"],
		[
			"bare import with a query",
			"import 'b/config%20prod.mjs?x';",
		],
	])(
		"decodes an ES module's bare subpath as Node 22.12 does (%s)",
		async (_case, source) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-encoded-subpath-")),
			);
			try {
				const a = join(root, "node_modules/a");
				await writeManifests(root, {
					"node_modules/a": {
						name: "a",
						version: "1.0.0",
						exports: "./entry.mjs",
						imports: { "#config": "b/config%20prod.mjs" },
					},
					// Without exports, Node reads the subpath as a URL.
					"node_modules/b": { name: "b", version: "1.0.0" },
				});
				await writeFile(join(a, "entry.mjs"), source);
				await writeFile(
					join(root, "node_modules/b/config prod.mjs"),
					"export default 1;",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.mjs", contents: "import 'a';" }],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(
					join(root, "node_modules/b/config prod.mjs"),
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		// Node 22.12 loads a "./" target as the exact file: no feature.js.
		[
			"an extensionless target",
			{ "#feature": "./feature" },
			"#feature",
			"feature.js",
		],
		// Node 22.12 dropped folder mappings: #lib/ matches nothing.
		[
			"a legacy folder key",
			{ "#lib/": "./lib/" },
			"#lib/feature.cjs",
			"lib/feature.cjs",
		],
	])(
		"does not trace what Node cannot load through %s",
		async (_case, imports, request, file) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-imports-exact-")),
			);
			try {
				const a = join(root, "node_modules/a");
				await writeManifests(root, {
					"node_modules/a": {
						name: "a",
						version: "1.0.0",
						main: "entry.cjs",
						imports,
					},
				});
				await mkdir(join(a, "lib"));
				await writeFile(
					join(a, "entry.cjs"),
					`try { require(${JSON.stringify(request)}); } catch {}`,
				);
				await writeFile(join(a, file), "module.exports = 1;");
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.cjs", contents: "require('a');" }],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).not.toContain(join(a, file));
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		["an extensionless path", "./feature", false],
		[
			"an extensionless path with a query",
			"./feature?mode=test",
			false,
		],
		[
			"the exact file with a query",
			"./feature.js?mode=test",
			true,
		],
	])(
		"traces only the exact file an ES module imports (%s)",
		async (_case, request, traced) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-esm-exact-path-")),
			);
			try {
				const a = join(root, "node_modules/a");
				await writeManifests(root, {
					"node_modules/a": {
						name: "a",
						version: "1.0.0",
						exports: "./entry.mjs",
					},
				});
				// Node's ES module loader adds no extension: only feature.js exists.
				await writeFile(
					join(a, "entry.mjs"),
					`try { await import(${JSON.stringify(request)}); } catch {}`,
				);
				await writeFile(
					join(a, "feature.js"),
					"module.exports = 1;",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.mjs", contents: "import 'a';" }],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files.has(join(a, "feature.js"))).toBe(
					traced,
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("resolves an encoded self-reference through the package's own exports", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-encoded-self-export-"),
			),
		);
		try {
			// An installed namesake without exports would decode the subpath.
			await writeManifests(root, {
				"node_modules/app": { name: "app", version: "1.0.0" },
				// Only the self-exported module loads this package.
				"node_modules/selfdep": {
					name: "selfdep",
					version: "1.0.0",
					main: "index.js",
				},
			});
			await writeFile(
				join(root, "node_modules/selfdep/index.js"),
				"module.exports = 1;",
			);
			await writeFile(
				join(root, "node_modules/app/encoded name"),
				"module.exports = 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			// Only the encoded self-reference reaches self.mjs: it is no entry.
			await writeFile(
				join(output, "self.mjs"),
				"import 'selfdep'; export default 1;",
			);
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							name: "app",
							type: "module",
							exports: { "./encoded%20name": "./self.mjs" },
						}),
					},

					{
						path: "index.mjs",
						contents: "import 'app/encoded%20name';",
					},
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).not.toContain(
				join(root, "node_modules/app/encoded name"),
			);
			// The self-reference reached self.mjs, which loads selfdep.
			expect(trace.files).toContain(
				join(root, "node_modules/selfdep/index.js"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		[
			"require through an imports map",
			"require('#config');",
			"entry.cjs",
			"config prod.cjs",
		],
		[
			"an ES module bare import",
			"import 'b/config%20prod.mjs';",
			"entry.mjs",
			"config prod.mjs",
		],
	])(
		"decodes a subpath in the nearest package folder, even without a manifest (%s)",
		async (_case, source, entry, file) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-nearest-package-folder-"),
				),
			);
			try {
				const a = join(root, "node_modules/a");
				await writeManifests(root, {
					"node_modules/a": {
						name: "a",
						version: "1.0.0",
						main: entry,
						imports: { "#config": "b/config%20prod.cjs" },
					},
					// A farther b has a manifest; Node 22.12 still takes the nearer folder.
					"node_modules/b": { name: "b", version: "1.0.0" },
				});
				await mkdir(join(a, "node_modules/b"), {
					recursive: true,
				});
				await writeFile(join(a, entry), source);
				for (const folder of [
					join(a, "node_modules/b"),
					join(root, "node_modules/b"),
				])
					await writeFile(
						join(folder, file),
						"module.exports = 1;",
					);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.cjs", contents: "require('a');" }],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(
					join(a, "node_modules/b", file),
				);
				expect(trace.files).not.toContain(
					join(root, "node_modules/b", file),
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		// Node 22.12 loads a mapped package subpath as the exact file in both modes.
		[
			"require('#feature')",
			"entry.cjs",
			"try { require('#feature'); } catch {}",
			false,
		],
		[
			"import('#feature')",
			"entry.mjs",
			"try { await import('#feature'); } catch {}",
			false,
		],
		[
			"import('b/feature')",
			"entry.mjs",
			"try { await import('b/feature'); } catch {}",
			false,
		],
		// A plain CommonJS require still adds the extension.
		[
			"require('b/feature')",
			"entry.cjs",
			"require('b/feature');",
			true,
		],
	])(
		"follows Node's exact subpath rule for %s",
		async (_case, entry, source, traced) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-exact-package-subpath-"),
				),
			);
			try {
				const a = join(root, "node_modules/a");
				await writeManifests(root, {
					"node_modules/a": {
						name: "a",
						version: "1.0.0",
						main: entry,
						imports: { "#feature": "b/feature" },
					},
					// b has no exports; only feature.js exists.
					"node_modules/b": { name: "b", version: "1.0.0" },
				});
				await writeFile(join(a, entry), source);
				await writeFile(
					join(root, "node_modules/b/feature.js"),
					"module.exports = 1;",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.cjs", contents: "require('a');" }],
					pathToFileURL(`${output}/`),
				);
				expect(
					trace.files.has(
						join(root, "node_modules/b/feature.js"),
					),
				).toBe(traced);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("names a namesake package imported below a nested manifest without that name", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-nested-scope-namesake-"),
			),
		);
		try {
			const output = join(root, "server");
			const linked = join(output, "vendor-app");
			await mkdir(linked, { recursive: true });
			await writeFile(
				join(linked, "package.json"),
				JSON.stringify({
					name: "app",
					version: "1.0.0",
					main: "index.js",
				}),
			);
			await writeFile(
				join(linked, "index.js"),
				"module.exports = 1;",
			);
			// The installed app links into the server output.
			await mkdir(join(root, "node_modules"));
			await symlink(
				linked,
				join(root, "node_modules/app"),
				"dir",
			);
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							name: "app",
							exports: "./index.mjs",
						}),
					},
					{
						path: "index.mjs",
						contents: "import './routes/page.mjs';",
					},
					// The nearest manifest names no package, so Node looks app up in
					// node_modules instead of resolving the emitted package's own name.
					{ path: "routes/package.json", contents: "{}" },
					{ path: "routes/page.mjs", contents: "import 'app';" },
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages).toContain("app");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["#dep", "dep"])(
		"traces the export Node 22.12 selects when an unused fallback is missing (%s)",
		async (request) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-exports-missing-fallback-"),
				),
			);
			try {
				await writeManifests(root, {
					"node_modules/dep": {
						name: "dep",
						version: "1.0.0",
						// Node selects module-sync; nft rejects the missing default.
						exports: {
							"module-sync": "./sync.mjs",
							default: "./legacy.mjs",
						},
					},
				});
				await writeFile(
					join(root, "node_modules/dep/sync.mjs"),
					"export default 1;",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "package.json",
							contents: JSON.stringify({
								name: "app",
								imports: { "#dep": "dep" },
							}),
						},
						{
							path: "index.mjs",
							contents: `import '${request}';`,
						},
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(
					join(root, "node_modules/dep/sync.mjs"),
				);
				expect(trace.packages).toEqual(new Set(["dep"]));
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("traces only the conditional export Node 22.12 selects", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-exports-selected-only-"),
			),
		);
		try {
			await writeManifests(root, {
				"node_modules/dep": {
					name: "dep",
					version: "1.0.0",
					exports: {
						"module-sync": "./sync.mjs",
						default: "./legacy.mjs",
					},
				},
			});
			// nft 1.11.12 traces both targets; Node loads only sync.mjs.
			for (const file of ["sync.mjs", "legacy.mjs"])
				await writeFile(
					join(root, "node_modules/dep", file),
					"export default 1;",
				);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'dep';" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(
				join(root, "node_modules/dep/sync.mjs"),
			);
			expect(trace.files).not.toContain(
				join(root, "node_modules/dep/legacy.mjs"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("requires a nearer index without a manifest before a farther package's exports", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-cjs-nearer-index-")),
		);
		try {
			await writeManifests(root, {
				"node_modules/dep": {
					name: "dep",
					version: "1.0.0",
					exports: "./far.js",
				},
			});
			await writeFile(
				join(root, "node_modules/dep/far.js"),
				"module.exports = 'far';",
			);
			const output = join(root, "app/server");
			await mkdir(output, { recursive: true });
			// Node 22.12 require loads this index from the nearer folder.
			const nearer = join(root, "app/node_modules/dep");
			await mkdir(nearer, { recursive: true });
			await writeFile(
				join(nearer, "index.js"),
				"module.exports = 'near';",
			);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('dep');" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(join(nearer, "index.js"));
			expect(trace.files).not.toContain(
				join(root, "node_modules/dep/far.js"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		"require('dep/feature/');",
		"import 'dep/feature/';",
	])(
		"matches a trailing-slash subpath only against export patterns: %s",
		async (contents) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-exports-trailing-slash-"),
				),
			);
			try {
				// Node 22.12 (probe) skips the exact "./feature/" key and loads
				// the "./*" pattern's target.
				await writeManifests(root, {
					"node_modules/dep": {
						name: "dep",
						version: "1.0.0",
						exports: {
							"./feature/": "./exact.js",
							"./*": "./wild/*index.js",
						},
					},
				});
				const dep = join(root, "node_modules/dep");
				await writeFile(
					join(dep, "exact.js"),
					"module.exports = 'exact';",
				);
				await mkdir(join(dep, "wild/feature"), {
					recursive: true,
				});
				await writeFile(
					join(dep, "wild/feature/index.js"),
					"module.exports = 'wild';",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[
						{
							path: contents.startsWith("import")
								? "index.mjs"
								: "index.cjs",
							contents,
						},
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(
					join(dep, "wild/feature/index.js"),
				);
				expect(trace.files).not.toContain(join(dep, "exact.js"));
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("requires a farther module-sync export past a nearer manifest without an entry", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-cjs-module-sync-")),
		);
		try {
			// Node 22.12 (probe) skips the nearer folder and loads sync.mjs,
			// although the farther default target is missing.
			await writeManifests(root, {
				"node_modules/dep": {
					name: "dep",
					version: "1.0.0",
					exports: {
						"module-sync": "./sync.mjs",
						default: "./missing.cjs",
					},
				},
				"app/node_modules/dep": {},
			});
			await writeFile(
				join(root, "node_modules/dep/sync.mjs"),
				"export default 'sync';",
			);
			const output = join(root, "app/server");
			await mkdir(output, { recursive: true });
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('dep');" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(
				join(root, "node_modules/dep/sync.mjs"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	// Node 22.12 loads a nearer main, or a nearer subfolder's own main, before
	// it checks a farther package's exports.
	it.each<{
		request: string;
		files: Record<string, string>;
		near: string;
	}>([
		{
			request: "dep",
			files: {
				"package.json": JSON.stringify({ main: "./near.cjs" }),
				"near.cjs": "module.exports = 'near';",
			},
			near: "near.cjs",
		},
		{
			request: "dep/feature",
			files: {
				"feature/package.json": JSON.stringify({
					main: "./entry.cjs",
				}),
				"feature/entry.cjs": "module.exports = 'near';",
			},
			near: "feature/entry.cjs",
		},
	])(
		"requires a nearer main before a farther package's exports ($request)",
		async ({ request, files, near }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-cjs-nearer-main-")),
			);
			try {
				await writeManifests(root, {
					"node_modules/dep": {
						name: "dep",
						version: "1.0.0",
						exports: {
							".": "./far.cjs",
							"./feature": "./far.cjs",
						},
					},
				});
				await writeFile(
					join(root, "node_modules/dep/far.cjs"),
					"module.exports = 'far';",
				);
				const nearer = join(root, "app/node_modules/dep");
				for (const [path, contents] of Object.entries(files)) {
					await mkdir(dirname(join(nearer, path)), {
						recursive: true,
					});
					await writeFile(join(nearer, path), contents);
				}
				const output = join(root, "app/server");
				await mkdir(output, { recursive: true });
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "index.cjs",
							contents: `require(${JSON.stringify(request)});`,
						},
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(join(nearer, near));
				expect(trace.files).not.toContain(
					join(root, "node_modules/dep/far.cjs"),
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	// Node 22.12 (probe) looks a createRequire request up from its own base.
	it.each([
		{
			base: "new URL('./nested/anchor.cjs', import.meta.url)",
			found: "nested",
		},
		{
			base: "fileURLToPath(new URL('./nested/', import.meta.url))",
			found: "nested",
		},
		{
			base: "join(import.meta.dirname, 'nested', 'x.js')",
			found: "nested",
		},
		{ base: "import.meta.url", found: "root" },
	])(
		"resolves a createRequire request from its base: $base",
		async ({ base, found }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-create-require-base-"),
				),
			);
			try {
				const local = join(root, "node_modules/local");
				await writeManifests(root, {
					"node_modules/local": {
						name: "local",
						version: "1.0.0",
						main: "index.mjs",
					},
					"node_modules/plugin": {
						name: "plugin",
						version: "1.0.0",
					},
					"node_modules/local/nested/node_modules/plugin": {
						name: "plugin",
						version: "2.0.0",
					},
				});
				const plugins = {
					root: join(root, "node_modules/plugin/index.js"),
					nested: join(
						local,
						"nested/node_modules/plugin/index.js",
					),
				};
				for (const path of Object.values(plugins))
					await writeFile(path, "module.exports = 1;");
				await writeFile(
					join(local, "index.mjs"),
					`import { createRequire } from 'node:module'; import { join } from 'node:path'; import { fileURLToPath } from 'node:url'; const load = createRequire(${base}); load('plugin'); load('./helper.cjs');`,
				);
				for (const folder of [local, join(local, "nested")])
					await writeFile(join(folder, "helper.cjs"), "");
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.mjs", contents: "import 'local';" }],
					pathToFileURL(`${output}/`),
				);
				const other = found === "root" ? "nested" : "root";
				expect(trace.files).toContain(plugins[found as "root"]);
				expect(trace.files).not.toContain(plugins[other]);
				// The importing module stays the one that loads the file.
				const entry = join(local, "index.mjs");
				expect(
					trace.parents.get(plugins[found as "root"]),
				).toEqual([entry]);
				const folder =
					found === "root" ? local : join(local, "nested");
				expect(
					trace.requests
						.get(join(folder, "helper.cjs"))
						?.get(entry),
				).toContainEqual({
					path: join(folder, "helper.cjs"),
					relative:
						found === "root"
							? "./helper.cjs"
							: "nested/./helper.cjs",
				});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("traces a literal file: import and rejects its fixed build path", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-file-url-import-")),
		);
		try {
			const local = join(root, "node_modules/local");
			await writeManifests(root, {
				"node_modules/local": {
					name: "local",
					version: "1.0.0",
					main: "index.mjs",
				},
			});
			await writeFile(
				join(local, "entry file.mjs"),
				"export {};",
			);
			await writeFile(
				join(local, "index.mjs"),
				`import ${JSON.stringify(`${pathToFileURL(join(local, "entry file.mjs")).href}?v=1`)};`,
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'local';" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(
				join(local, "entry file.mjs"),
			);
			await expect(
				planLocalArchives(
					[
						{
							name: "local",
							version: "1.0.0",
							location: "node_modules/local",
							localDirectory: local,
						},
					],
					trace,
				),
			).rejects.toThrow(/absolute build path/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ code: "require('dep');", version: "2.0.0" },
		// Two loads that need different copies cannot share one root slot.
		{
			code: "require('dep'); require('dep/sub.js');",
			version: undefined,
		},
	])(
		"plans the farther package that require reaches: $code",
		async ({ code, version }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-farther-binding-")),
			);
			try {
				// Node 22.12 passes app's dep for the root request, which has no
				// entry, but still loads its subpath.
				await writeManifests(root, {
					app: { name: "app", dependencies: { dep: "^2.0.0" } },
					"app/node_modules/dep": {
						name: "dep",
						...(version ? {} : { version: "1.0.0" }),
					},
					"node_modules/dep": { name: "dep", version: "2.0.0" },
				});
				await writeFile(
					join(root, "app/node_modules/dep/sub.js"),
					"",
				);
				await writeFile(
					join(root, "node_modules/dep/index.js"),
					"",
				);
				const output = join(root, "app/dist");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.cjs", contents: code }],
					pathToFileURL(`${output}/`),
				);
				expect(trace.packages).toEqual(new Set(["dep"]));
				expect(trace.bindings).toEqual(
					new Map([["dep", version ? root : null]]),
				);
				const planning = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/app/`),
					new Set(trace.packages),
					registryStub(),
					false,
					trace.bindings,
				);
				if (version)
					expect(await planning).toMatchObject([
						{
							name: "dep",
							version,
							location: "node_modules/dep",
						},
					]);
				else
					await expect(planning).rejects.toThrow(
						/two installed copies/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	// pnpm 10.33.2 (probe) keeps a variant it skipped for this platform in its
	// installed lockfile, with either linker.
	it.each([
		{ owner: "isolated", range: "^1.0.0", pinned: true },
		{ owner: "hoisted", range: "^1.0.0", pinned: true },
		{
			owner: "workspace project",
			range: "^1.0.0",
			pinned: true,
		},
		// The owner's manifest no longer asks for the locked version.
		{ owner: "isolated", range: "^1.3.0", pinned: false },
	])(
		"pins an absent optional variant from pnpm's lockfile ($owner owner, $range)",
		async ({ owner, range, pinned }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-skipped-variant-"),
				),
			);
			try {
				const project = owner === "workspace project";
				const folder = project
					? "packages/carrier"
					: owner === "hoisted"
						? "node_modules/carrier"
						: "node_modules/.pnpm/carrier@1.0.0/node_modules/carrier";
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					[folder]: {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: { native: range },
					},
				});
				await mkdir(join(root, "node_modules/.pnpm"), {
					recursive: true,
				});
				if (owner !== "hoisted")
					await symlink(
						join(root, folder),
						join(root, "node_modules/carrier"),
						"dir",
					);
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker:
							owner === "hoisted" ? "hoisted" : "isolated",
						virtualStoreDir: ".pnpm",
						skipped: ["native@1.2.0", "helper@1.1.0"],
						...(owner === "hoisted"
							? {
									hoistedLocations: {
										"carrier@1.0.0": ["node_modules/carrier"],
									},
								}
							: {}),
					}),
				);
				const edges = {
					optionalDependencies: { native: "1.2.0" },
				};
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						importers: project
							? {
									"packages/carrier": {
										optionalDependencies: {
											native: {
												specifier: range,
												version: "1.2.0",
											},
										},
									},
								}
							: {},
						packages: {
							"native@1.2.0": {
								resolution: { integrity: "sha512-native" },
							},
							"helper@1.1.0": {
								resolution: { integrity: "sha512-helper" },
							},
						},
						snapshots: {
							...(project ? {} : { "carrier@1.0.0": edges }),
							"native@1.2.0": {
								dependencies: { helper: "1.1.0" },
								optional: true,
							},
							"helper@1.1.0": { optional: true },
						},
					}),
				);
				// The registry has newer releases than pnpm locked.
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					{
						resolve: (name, requested) =>
							Promise.resolve({
								name,
								version: /^\d/.test(requested)
									? requested
									: "1.9.0",
								...(name === "native"
									? { dependencies: { helper: "^1.0.0" } }
									: {}),
							}),
					},
				);
				const found = (name: string) =>
					graph.find((entry) => entry.name === name);
				expect(found("native")).toMatchObject(
					pinned
						? { version: "1.2.0", integrity: "sha512-native" }
						: { version: "1.9.0" },
				);
				// The skipped variant's own dependency is locked too.
				expect(found("helper")).toMatchObject(
					pinned
						? { version: "1.1.0", integrity: "sha512-helper" }
						: { version: "1.9.0" },
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("applies the root pnpm overrides to a package a workspace member links", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-member-overrides-"),
			),
		);
		try {
			// The member's node_modules holds links alone; the install marker, the
			// store and the overrides belong to the workspace root.
			const store = "node_modules/.pnpm";
			const carrier = `${store}/carrier@1.0.0/node_modules`;
			const leaf = `${store}/leaf@2.0.0/node_modules/leaf`;
			await writeManifests(root, {
				"": { name: "root", private: true },
				"packages/site": {
					name: "site",
					dependencies: { carrier: "1.0.0" },
				},
				[`${carrier}/carrier`]: {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: "^1.0.0" },
				},
				[leaf]: { name: "leaf", version: "2.0.0" },
			});
			await mkdir(join(root, "packages/site/node_modules"));
			for (const [target, link] of [
				[leaf, `${carrier}/leaf`],
				[
					`${carrier}/carrier`,
					"packages/site/node_modules/carrier",
				],
			] as const)
				await symlink(
					join(root, target),
					join(root, link),
					"dir",
				);
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "isolated",
					virtualStoreDir: ".pnpm",
				}),
			);
			await writeFile(
				join(root, store, "lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					overrides: { "carrier>leaf": "2.0.0" },
					importers: {
						"packages/site": {
							dependencies: {
								carrier: {
									specifier: "1.0.0",
									version: "1.0.0",
								},
							},
						},
					},
					packages: {
						"carrier@1.0.0": {
							resolution: { integrity: "sha512-carrier" },
						},
						"leaf@2.0.0": {
							resolution: { integrity: "sha512-leaf" },
						},
					},
					snapshots: {
						"carrier@1.0.0": { dependencies: { leaf: "2.0.0" } },
						"leaf@2.0.0": {},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/packages/site/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				version: "2.0.0",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["dep", "dep/feature"])(
		"requires index.js beside a file called index (%s)",
		async (request) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-cjs-extensionless-index-"),
				),
			);
			try {
				// Node 22.12 (probe) loads index.js and never tries a bare index.
				await writeManifests(root, {
					"node_modules/dep": { name: "dep", version: "1.0.0" },
				});
				const folder = join(root, "node_modules", request);
				await mkdir(folder, { recursive: true });
				await writeFile(
					join(folder, "index"),
					"module.exports = 'bare';",
				);
				await writeFile(
					join(folder, "index.js"),
					"module.exports = 'js';",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "index.cjs",
							contents: `require('${request}');`,
						},
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(join(folder, "index.js"));
				expect(trace.files).not.toContain(join(folder, "index"));
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps a file that one createRequire base maps beside another's builtin", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-create-require-builtin-"),
			),
		);
		try {
			const local = join(root, "node_modules/local");
			await writeManifests(root, {
				"node_modules/local": {
					name: "local",
					version: "1.0.0",
					main: "index.mjs",
					imports: { "#driver": "fs" },
				},
				"node_modules/local/nested": {
					imports: { "#driver": "./driver.cjs" },
				},
			});
			await writeFile(join(local, "nested/driver.cjs"), "");
			await writeFile(
				join(local, "index.mjs"),
				"import { createRequire } from 'node:module'; const a = createRequire(import.meta.url); const b = createRequire(new URL('./nested/x.cjs', import.meta.url)); try { a('#driver'); } catch {} b('#driver');",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'local';" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(
				join(local, "nested/driver.cjs"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["pnpm", "npm"] as const)(
		"needs an unreadable package-lock.json only for an %s installation",
		async (manager) => {
			// Root reads every file; the unreadable case needs an ordinary user.
			if (windows || process.getuid?.() === 0) return;
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-unreadable-npm-lock-"),
				),
			);
			try {
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
					},
				});
				await writeFile(
					join(
						root,
						"node_modules",
						manager === "pnpm"
							? ".modules.yaml"
							: ".package-lock.json",
					),
					JSON.stringify(
						manager === "pnpm"
							? {
									nodeLinker: "hoisted",
									hoistedLocations: {
										"carrier@1.0.0": ["node_modules/carrier"],
									},
								}
							: { lockfileVersion: 3, packages: {} },
					),
				);
				await writeFile(join(root, "package-lock.json"), "{}");
				await chmod(join(root, "package-lock.json"), 0o000);
				const planning = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				if (manager === "pnpm")
					expect(await planning).toMatchObject([
						{ version: "1.0.0" },
					]);
				else
					await expect(planning).rejects.toThrow(
						/Cannot read dependency metadata/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each(["optional", "required"] as const)(
		"uses the lock pin of an %s child whose installed manifest is malformed",
		async (edge) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-malformed-locked-child-"),
				),
			);
			try {
				const field =
					edge === "optional"
						? "optionalDependencies"
						: "dependencies";
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						[field]: { leaf: "^1.0.0" },
					},
					"node_modules/leaf": {},
				});
				await writeFile(
					join(root, "node_modules/leaf/package.json"),
					"{",
				);
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"node_modules/carrier": {
								version: "1.0.0",
								[field]: { leaf: "^1.0.0" },
							},
							"node_modules/leaf": {
								version: "1.0.0",
								resolved:
									"https://registry.example.test/locked.tgz",
							},
						},
					}),
				);
				const planning = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				if (edge === "optional")
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toMatchObject({
						version: "1.0.0",
						resolved: "https://registry.example.test/locked.tgz",
					});
				else
					await expect(planning).rejects.toThrow(
						/package\.json/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps each pnpm installation's pins for a variant both skipped", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-two-installations-"),
			),
		);
		try {
			await writeManifests(root, {
				app: { name: "app", dependencies: { near: "1.0.0" } },
				...Object.fromEntries(
					["app/node_modules/near", "node_modules/far"].map(
						(folder) => [
							folder,
							{
								name: folder.split("/").at(-1),
								version: "1.0.0",
								optionalDependencies: { native: "^1.0.0" },
							},
						],
					),
				),
			});
			for (const [project, owner, helper] of [
				["app", "near", "1.1.0"],
				["", "far", "1.2.0"],
			] as const) {
				const modules = join(root, project, "node_modules");
				await mkdir(join(modules, ".pnpm"));
				await writeFile(
					join(modules, ".modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							[`${owner}@1.0.0`]: [`node_modules/${owner}`],
						},
					}),
				);
				await writeFile(
					join(modules, ".pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							"native@1.0.0": { resolution: {} },
							[`helper@${helper}`]: { resolution: {} },
						},
						snapshots: {
							[`${owner}@1.0.0`]: {
								optionalDependencies: { native: "1.0.0" },
							},
							"native@1.0.0": { dependencies: { helper } },
							[`helper@${helper}`]: {},
						},
					}),
				);
			}
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/app/`),
				new Set(["near", "far"]),
				{
					resolve: (name, version) =>
						Promise.resolve({
							name,
							version,
							...(name === "native"
								? { dependencies: { helper: "^1.0.0" } }
								: {}),
						}),
				},
			);
			expect(
				graph
					.filter(({ name }) => name === "helper")
					.map(({ version }) => version)
					.sort(),
			).toEqual(["1.1.0", "1.2.0"]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("matches an npm owner's remote request against the URL pnpm was asked for", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-redirected-tarball-"),
			),
		);
		try {
			// pnpm 10.33.2 (probe) keys an immutable redirect by the requested URL
			// and records the final one as its tarball.
			const url = "https://mirror.example.test/latest.tgz";
			const key = `leaf@${url}`;
			await writeManifests(root, {
				app: { name: "app", dependencies: { carrier: "1.0.0" } },
				"app/node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { leaf: url },
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: { [key]: ["node_modules/leaf"] },
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						[key]: {
							resolution: {
								tarball:
									"https://mirror.example.test/final/leaf.tgz",
							},
							version: "1.0.0",
						},
					},
					snapshots: { [key]: {} },
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/app/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: join(root, "node_modules/leaf"),
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("checks a hoisted bundle member's copy against its declared local source", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-hoisted-member-fork-"),
			),
		);
		try {
			// carrier lists leaf as bundled but ships no copy, so its file: request
			// installed the fork that provider also reaches.
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: { carrier: "1.0.0", provider: "1.0.0" },
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { leaf: "file:../../vendor/leaf" },
					bundleDependencies: ["leaf"],
				},
				"node_modules/provider": {
					name: "provider",
					version: "1.0.0",
					dependencies: { leaf: "^1.0.0" },
				},
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
				"vendor/leaf": { name: "leaf", version: "1.0.0" },
			});
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["provider"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({
				localDirectory: join(root, "node_modules/leaf"),
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	// Node 22.12 (probe): require skips a nearer folder whose manifest has no
	// exports, no main and no index, but fails at one whose main is missing.
	it.each([
		{ nearer: {}, far: true },
		{ nearer: { name: "dep" }, far: true },
		{ nearer: { main: "missing.js" }, far: false },
	])(
		"requires past a nearer manifest without an entry: $nearer",
		async ({ nearer, far }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-cjs-nearer-manifest-"),
				),
			);
			try {
				await writeManifests(root, {
					"node_modules/dep": {
						name: "dep",
						version: "1.0.0",
						exports: { require: "./main.cjs" },
					},
					"app/node_modules/dep": nearer,
				});
				await writeFile(
					join(root, "node_modules/dep/main.cjs"),
					"module.exports = 'far';",
				);
				const output = join(root, "app/server");
				await mkdir(output, { recursive: true });
				const trace = await traceRuntimeDependencies(
					[{ path: "index.cjs", contents: "require('dep');" }],
					pathToFileURL(`${output}/`),
				);
				expect(
					trace.files.has(
						join(root, "node_modules/dep/main.cjs"),
					),
				).toBe(far);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("reads an archive only up to a complete final block, as npm extracts it", () => {
		const manifest = '{"name":"leaf","version":"1.0.0"}';
		const archive = tarball(
			[["package/package.json", manifest]],
			false,
		);
		// npm 10.9.0 (probe) needs no zero blocks after a complete entry, but
		// rejects one without its padding as truncated (TAR_BAD_ARCHIVE).
		expect(
			readPackedManifest(archive.subarray(0, 1024)),
		).toMatchObject({ name: "leaf" });
		expect(
			readPackedManifest(
				archive.subarray(0, 512 + manifest.length),
			),
		).toBeUndefined();
	});

	// npm 10.9.0 (probe) applies a header of exactly 1 MiB and skips a larger
	// one, so the next entry keeps its own name.
	it.each([
		{ type: "x", size: 1024 * 1024, name: "renamed" },
		{ type: "x", size: 1024 * 1024 + 1, name: "leaf" },
		{ type: "L", size: 1024 * 1024, name: "renamed" },
		{ type: "L", size: 1024 * 1024 + 1, name: "leaf" },
	])(
		"reads a $size byte $type header as npm extracts it",
		({ type, size, name }) => {
			const path = "package/package.json";
			const other = "package/other.json";
			const record = `${" path=".length + path.length + 3} path=${path}\n`;
			expect(Buffer.byteLength(record)).toBe(
				Number.parseInt(record, 10),
			);
			const metadata = tarball(
				[
					[
						"header",
						(type === "x" ? record : path).padEnd(size, "\0"),
					],
				],
				false,
			).subarray(0, -1024);
			metadata.write(type, 156);
			metadata.fill(" ", 148, 156);
			let sum = 0;
			for (const byte of metadata.subarray(0, 512)) sum += byte;
			metadata.write(
				`${sum.toString(8).padStart(6, "0")}\0 `,
				148,
			);
			expect(
				readPackedManifest(
					Buffer.concat([
						tarball(
							[[path, '{"name":"leaf","version":"1.0.0"}']],
							false,
						).subarray(0, -1024),
						metadata,
						tarball(
							[[other, '{"name":"renamed","version":"1.0.0"}']],
							false,
						),
					]),
				),
			).toMatchObject({ name });
		},
	);

	it.each(["L", "N"])(
		"ignores an empty GNU long name record (%s), as npm does",
		(type) => {
			const metadata = tarball(
				[["././@LongLink", ""]],
				false,
			).subarray(0, -1024);
			metadata.write(type, 156);
			metadata.fill(" ", 148, 156);
			let sum = 0;
			for (const byte of metadata) sum += byte;
			metadata.write(
				`${sum.toString(8).padStart(6, "0")}\0 `,
				148,
			);
			expect(
				readPackedManifest(
					Buffer.concat([
						metadata,
						tarball(
							[["package/package.json", '{"name":"leaf"}']],
							false,
						),
					]),
				),
			).toMatchObject({ name: "leaf" });
		},
	);

	it("keeps a GNU long name across a long link target, as npm extracts it", () => {
		const metadata = (type: string, contents: string) => {
			const header = tarball(
				[["././@LongLink", contents]],
				false,
			).subarray(0, -1024);
			header.write(type, 156);
			header.fill(" ", 148, 156);
			let sum = 0;
			for (const byte of header.subarray(0, 512)) sum += byte;
			header.write(
				`${sum.toString(8).padStart(6, "0")}\0 `,
				148,
			);
			return header;
		};
		expect(
			readPackedManifest(
				Buffer.concat([
					metadata("L", "package/package.json\0"),
					metadata("K", "target\0"),
					tarball([["package/short", '{"name":"leaf"}']], false),
				]),
			),
		).toMatchObject({ name: "leaf" });
	});

	it("stops an ES module import at a nearer package folder whose manifest names no entry", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-esm-empty-manifest-folder-"),
			),
		);
		try {
			await writeManifests(root, {
				"node_modules/dep": {
					name: "dep",
					version: "1.0.0",
					exports: "./far.js",
				},
				// Node 22.12 stops here and finds no entry: ERR_MODULE_NOT_FOUND.
				"app/node_modules/dep": {},
			});
			await writeFile(
				join(root, "node_modules/dep/far.js"),
				"export default 1;",
			);
			const output = join(root, "app/server");
			await mkdir(output, { recursive: true });
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "index.mjs",
						contents: "try { await import('dep'); } catch {}",
					},
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).not.toContain(
				join(root, "node_modules/dep/far.js"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("names a mapped package whose mapped file is missing", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-mapped-missing-file-"),
			),
		);
		try {
			// The installed driver lacks feature.mjs; Node fails, but the server
			// still needs the driver package installed.
			await writeManifests(root, {
				"node_modules/driver": {
					name: "driver",
					version: "1.0.0",
				},
			});
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							name: "app",
							imports: { "#driver": "driver/feature.mjs" },
						}),
					},
					{
						path: "index.mjs",
						contents:
							"try { await import('#driver'); } catch {}",
					},
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages).toContain("driver");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not trace a file that a package's exports block", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-exports-blocked-subpath-"),
			),
		);
		try {
			await writeManifests(root, {
				"node_modules/dep": {
					name: "dep",
					version: "1.0.0",
					// Node 22.12 throws ERR_PACKAGE_PATH_NOT_EXPORTED for hidden.js.
					exports: { ".": "./index.js", "./hidden.js": null },
				},
			});
			for (const file of ["index.js", "hidden.js"])
				await writeFile(
					join(root, "node_modules/dep", file),
					"module.exports = 1;",
				);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "index.mjs",
						contents:
							"try { await import('dep/hidden.js'); } catch {}",
					},
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).not.toContain(
				join(root, "node_modules/dep/hidden.js"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		[
			"an ES module import",
			"index.mjs",
			"try { await import('near'); } catch {}",
			false,
		],
		// CommonJS require looks past the empty folder to the farther copy.
		[
			"a CommonJS require",
			"index.cjs",
			"require('near');",
			true,
		],
	])(
		"stops at the nearest empty package folder for %s as Node 22.12 does",
		async (_case, entry, source, farther) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-esm-nearest-folder-"),
				),
			);
			try {
				await writeManifests(root, {
					"node_modules/near": {
						name: "near",
						version: "1.0.0",
					},
				});
				await writeFile(
					join(root, "node_modules/near/index.js"),
					"module.exports = 'far';",
				);
				const output = join(root, "server");
				await mkdir(join(output, "node_modules/near"), {
					recursive: true,
				});
				const trace = await traceRuntimeDependencies(
					[{ path: entry, contents: source }],
					pathToFileURL(`${output}/`),
				);
				expect(
					trace.files.has(
						join(root, "node_modules/near/index.js"),
					),
				).toBe(farther);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("skips a non-relative exports array entry as Node 22.12 does", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-exports-array-skip-"),
			),
		);
		try {
			await writeManifests(root, {
				"node_modules/dep": {
					name: "dep",
					version: "1.0.0",
					// Node skips "unused" and loads the decoded second target.
					exports: ["unused", "./entry%20prod.mjs"],
				},
			});
			await writeFile(
				join(root, "node_modules/dep/entry prod.mjs"),
				"export default 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'dep';" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(
				join(root, "node_modules/dep/entry prod.mjs"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("resolves a self-export with a query before searching installed packages", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-self-export-query-")),
		);
		try {
			await writeManifests(root, {
				"node_modules/selfdep": {
					name: "selfdep",
					version: "1.0.0",
					main: "index.js",
				},
			});
			await writeFile(
				join(root, "node_modules/selfdep/index.js"),
				"module.exports = 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			// Only the self-reference reaches entry.mjs: it is no planned entry.
			await writeFile(
				join(output, "entry.mjs"),
				"import 'selfdep';",
			);
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							name: "app",
							exports: "./entry.mjs?mode=one",
						}),
					},
					{ path: "index.mjs", contents: "import 'app';" },
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(
				join(root, "node_modules/selfdep/index.js"),
			);
			expect(trace.packages.has("app")).toBe(false);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("selects an imports-map array's first target without evaluating later entries", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-array-lazy-"),
			),
		);
		try {
			await writeManifests(root, {
				"node_modules/selfdep": {
					name: "selfdep",
					version: "1.0.0",
					main: "index.js",
				},
			});
			await writeFile(
				join(root, "node_modules/selfdep/index.js"),
				"module.exports = 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			// Only the imports map reaches driver.mjs: it is no planned entry.
			await writeFile(
				join(output, "driver.mjs"),
				"import 'selfdep';",
			);
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							name: "app",
							// Node 22.12 loads driver.mjs and never reads the numeric key.
							imports: {
								"#driver": [
									"./driver.mjs",
									{ "0": "./unused.mjs" },
								],
							},
						}),
					},
					{ path: "index.mjs", contents: "import '#driver';" },
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(
				join(root, "node_modules/selfdep/index.js"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps an imports-map error Node reaches after an invalid earlier package", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-array-fatal-"),
			),
		);
		try {
			await writeManifests(root, {
				"node_modules/bad": {
					name: "bad",
					version: "1.0.0",
					exports: "unused",
				},
				"node_modules/last": {
					name: "last",
					version: "1.0.0",
					main: "index.js",
				},
			});
			await writeFile(
				join(root, "node_modules/last/index.js"),
				"module.exports = 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							name: "app",
							// Node 22.12 skips bad, then throws ERR_INVALID_PACKAGE_CONFIG
							// on the numeric key before it reaches last.
							imports: {
								"#driver": [
									["bad", { "0": "./ignored.mjs" }],
									"last",
								],
							},
						}),
					},
					{
						path: "index.mjs",
						contents:
							"try { await import('#driver'); } catch {}",
					},
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).not.toContain(
				join(root, "node_modules/last/index.js"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	// Node 22.12 (probe) throws ERR_INVALID_PACKAGE_TARGET for an invalid
	// target and loads good-driver, the array's next entry; a null target
	// blocks with ERR_PACKAGE_PATH_NOT_EXPORTED, which it does not skip.
	it.each([
		{ exports: "unused", moves: true },
		{ exports: "../missing.mjs", moves: true },
		{ exports: "./../x.mjs", moves: true },
		{ exports: [null, "../a.mjs"], moves: true },
		{ exports: ["../a.mjs", null], moves: false },
		{ exports: { ".": null }, moves: false },
	])(
		"moves past an imports-map package only for an invalid exports target ($exports)",
		async ({ exports, moves }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-imports-array-packages-"),
				),
			);
			try {
				await writeManifests(root, {
					"node_modules/bad-driver": {
						name: "bad-driver",
						version: "1.0.0",
						exports,
					},
					"node_modules/good-driver": {
						name: "good-driver",
						version: "1.0.0",
						main: "index.js",
					},
				});
				await writeFile(
					join(root, "node_modules/good-driver/index.js"),
					"module.exports = 1;",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "package.json",
							contents: JSON.stringify({
								name: "app",
								imports: {
									"#driver": ["bad-driver", "good-driver"],
								},
							}),
						},
						{ path: "index.mjs", contents: "import '#driver';" },
					],
					pathToFileURL(`${output}/`),
				);
				if (moves) {
					expect(trace.files).toContain(
						join(root, "node_modules/good-driver/index.js"),
					);
					expect(trace.packages).toEqual(
						new Set(["good-driver"]),
					);
				} else
					expect(trace.files).not.toContain(
						join(root, "node_modules/good-driver/index.js"),
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each(["index.mjs", "index.cjs"])(
		"keeps a builtin that an imports-map array selects (%s)",
		async (entry) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-imports-builtin-")),
			);
			try {
				await writeManifests(root, {
					"node_modules/extra": {
						name: "extra",
						version: "1.0.0",
						main: "index.js",
					},
				});
				await writeFile(
					join(root, "node_modules/extra/index.js"),
					"module.exports = 1;",
				);
				const output = join(root, "server");
				await mkdir(output);
				// Only an imports-map fallback names this file; it is no entry.
				await writeFile(
					join(output, "unused.mjs"),
					"import 'extra';",
				);
				// Node 22.12 loads fs and never reads unused.mjs.
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "package.json",
							contents: JSON.stringify({
								name: "app",
								imports: { "#fs": ["fs", "./unused.mjs"] },
							}),
						},
						{
							path: entry,
							contents: entry.endsWith(".mjs")
								? "import '#fs';"
								: "require('#fs');",
						},
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.packages).toEqual(new Set());
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps an imports-map package whose nearest folder has no manifest", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-array-nearest-"),
			),
		);
		try {
			// A farther bad-driver has exports Node rejects, but Node 22.12's
			// packageResolve stops at the nearest bad-driver folder and loads
			// its index, so the array never reaches good-driver.
			await writeManifests(root, {
				"node_modules/bad-driver": {
					name: "bad-driver",
					version: "1.0.0",
					exports: "unused",
				},
				"node_modules/good-driver": {
					name: "good-driver",
					version: "1.0.0",
					main: "index.js",
				},
			});
			await writeFile(
				join(root, "node_modules/good-driver/index.js"),
				"module.exports = 'good';",
			);
			// The nearer folder sits beside the server output, which the trace
			// lists, outside the output it does not.
			const output = join(root, "app/server");
			const nearer = join(root, "app/node_modules/bad-driver");
			await mkdir(output, { recursive: true });
			await mkdir(nearer, { recursive: true });
			await writeFile(
				join(nearer, "index.js"),
				"module.exports = 'near';",
			);
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							name: "app",
							imports: {
								"#driver": ["bad-driver", "good-driver"],
							},
						}),
					},
					{ path: "index.mjs", contents: "import '#driver';" },
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(join(nearer, "index.js"));
			expect(trace.files).not.toContain(
				join(root, "node_modules/good-driver/index.js"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("moves past an imports-map self-reference whose exports Node rejects", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-self-invalid-"),
			),
		);
		try {
			await writeManifests(root, {
				"node_modules/good-plugin": {
					name: "good-plugin",
					version: "1.0.0",
					main: "index.js",
				},
			});
			await writeFile(
				join(root, "node_modules/good-plugin/index.js"),
				"module.exports = 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			// Node 22.12 resolves app/broken through app's own exports, skips its
			// invalid target and loads good-plugin (probe).
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							name: "app",
							exports: { "./broken": "not-relative" },
							imports: {
								"#plugin": ["app/broken", "good-plugin"],
							},
						}),
					},
					{ path: "index.mjs", contents: "import '#plugin';" },
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(
				join(root, "node_modules/good-plugin/index.js"),
			);
			expect(trace.packages).toEqual(new Set(["good-plugin"]));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not trace an imports-map target that Node rejects", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-blocked-target-"),
			),
		);
		try {
			const a = join(root, "node_modules/a");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					exports: "./entry.mjs",
					// Node 22.12 throws ERR_INVALID_PACKAGE_TARGET for a node_modules segment.
					imports: {
						"#feature": "./node_modules/helper/index.mjs",
					},
				},
				"node_modules/a/node_modules/helper": {
					name: "helper",
					version: "1.0.0",
				},
			});
			await writeFile(
				join(a, "entry.mjs"),
				"try { await import('#feature'); } catch {}",
			);
			await writeFile(
				join(a, "node_modules/helper/index.mjs"),
				"export default 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'a';" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).not.toContain(
				join(a, "node_modules/helper/index.mjs"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("reports the enclosing manifest whose imports map a server file uses", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-enclosing-imports-")),
		);
		try {
			// The application's manifest maps #dep for the build output below it.
			await writeManifests(root, {
				"": { name: "app", imports: { "#dep": "dep" } },
				"node_modules/dep": {
					name: "dep",
					version: "1.0.0",
					main: "index.js",
				},
			});
			await writeFile(
				join(root, "node_modules/dep/index.js"),
				"module.exports = 1;",
			);
			const output = join(root, "dist/server");
			await mkdir(output, { recursive: true });
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import '#dep';" }],
				pathToFileURL(`${output}/`),
			);
			// The artifact writer receives the manifest with the server file loading it.
			expect(trace.files).toContain(join(root, "package.json"));
			expect(
				trace.parents.get(join(root, "package.json")),
			).toContain(join(output, "index.mjs"));
			expect(trace.packages).toEqual(new Set(["dep"]));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("selects an imports map's require branch for createRequire in an ES module", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-create-require-"),
			),
		);
		try {
			for (const name of ["driver-cjs", "driver-esm"]) {
				await writeManifests(root, {
					[`node_modules/${name}`]: {
						name,
						version: "1.0.0",
						main: "index.js",
					},
				});
				await writeFile(
					join(root, "node_modules", name, "index.js"),
					"module.exports = 1;",
				);
			}
			const output = join(root, "server");
			await mkdir(output);
			// nft 1.11.12 resolves require() calls, also createRequire's, as CommonJS.
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							name: "app",
							imports: {
								"#driver": {
									require: "driver-cjs",
									import: "driver-esm",
								},
							},
						}),
					},
					{
						path: "index.mjs",
						contents:
							"import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); require('#driver');",
					},
				],
				pathToFileURL(`${output}/`),
			);
			expect([...trace.packages]).toEqual(["driver-cjs"]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not trace a nested copy when the declaring package cannot resolve its imports-map target", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-scoped-miss-"),
			),
		);
		try {
			const a = join(root, "node_modules/a");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					exports: "./sub/entry.mjs",
					imports: { "#dep": "dep" },
				},
				// Node resolves dep from a's package.json, which never reaches this copy.
				"node_modules/a/sub/node_modules/dep": {
					name: "dep",
					version: "2.0.0",
					main: "index.js",
				},
			});
			await writeFile(
				join(a, "sub/entry.mjs"),
				"import '#dep';",
			);
			await writeFile(
				join(a, "sub/node_modules/dep/index.js"),
				"module.exports = 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'a';" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).not.toContain(
				join(a, "sub/node_modules/dep/index.js"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("rejects a relative imports-map capture that leaves the target directory", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-capture-dots-"),
			),
		);
		try {
			const a = join(root, "node_modules/a");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					exports: "./entry.mjs",
					imports: { "#lib/*": "./lib/*.mjs" },
				},
			});
			await mkdir(join(a, "lib"));
			// Node 22.12 throws ERR_INVALID_MODULE_SPECIFIER for #lib/../other.
			await writeFile(
				join(a, "entry.mjs"),
				"import '#lib/../other'; import '#lib/feature';",
			);
			await writeFile(join(a, "other.mjs"), "export default 1;");
			await writeFile(
				join(a, "lib/feature.mjs"),
				"export default 2;",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'a';" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(join(a, "lib/feature.mjs"));
			expect(trace.files).not.toContain(join(a, "other.mjs"));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([false, true])(
		"requires the nested package.json whose imports map a local package uses (packed: %s)",
		async (packedManifest) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-imports-nested-scope-"),
				),
			);
			try {
				const local = join(root, "node_modules/local");
				await writeManifests(root, {
					"node_modules/dep": {
						name: "dep",
						version: "1.0.0",
						exports: "./index.mjs",
					},
					"node_modules/local": {
						name: "local",
						version: "1.0.0",
						exports: "./index.mjs",
						// npm pack leaves out the nested manifest that declares #dep.
						files: [
							"index.mjs",
							"plugins/load.mjs",
							...(packedManifest
								? ["plugins/package.json"]
								: []),
						],
					},
					"node_modules/local/plugins": {
						type: "module",
						imports: { "#dep": "dep" },
					},
				});
				await writeFile(
					join(root, "node_modules/dep/index.mjs"),
					"export default 1;",
				);
				await writeFile(
					join(local, "index.mjs"),
					"import './plugins/load.mjs';",
				);
				await writeFile(
					join(local, "plugins/load.mjs"),
					"import '#dep';",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.mjs", contents: "import 'local';" }],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(
					join(local, "plugins/package.json"),
				);
				const planning = planLocalArchives(
					[
						{
							name: "local",
							version: "1.0.0",
							location: "node_modules/local",
							localDirectory: local,
						},
						{
							name: "dep",
							version: "1.0.0",
							location: "node_modules/dep",
							installedDirectory: join(root, "node_modules/dep"),
						},
					],
					trace,
				);
				if (packedManifest)
					await expect(planning).resolves.toBeDefined();
				else
					await expect(planning).rejects.toThrow(
						/omits plugins\/package\.json/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ target: ["../invalid.js", "dep/feature"], loaded: "dep" },
		{
			target: ["./node_modules/x.mjs", "dep/feature"],
			loaded: "dep",
		},
	])(
		"traces the imports-map target Node 22.12 loads: $target",
		async ({ target, loaded }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-imports-target-")),
			);
			try {
				await writeManifests(root, {
					"node_modules/dep": {
						name: "dep",
						version: "1.0.0",
						exports: { "./feature": "./feature.mjs" },
					},
					"node_modules/other": {
						name: "other",
						version: "1.0.0",
						exports: "./index.mjs",
					},
				});
				await writeFile(
					join(root, "node_modules/dep/feature.mjs"),
					"export default 1;",
				);
				await writeFile(
					join(root, "node_modules/other/index.mjs"),
					"export default 1;",
				);
				const output = join(root, "server");
				await mkdir(output);
				// Node skips invalid array entries and resolves a target as a URL.
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "package.json",
							contents: JSON.stringify({
								type: "module",
								imports: { "#feature": target },
							}),
						},
						{ path: "feature.mjs", contents: "import 'other';" },
						{
							path: "index.mjs",
							contents: "import '#feature';",
						},
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.packages.has(loaded)).toBe(true);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(windows).each([
		{
			imports: { "#feature": "./feature.mjs?mode=one" },
			reached: "feature.mjs",
		},
		{
			imports: { "#feature": [null, "./feature.mjs"] },
			reached: "feature.mjs",
		},
		// An exact key keeps a literal "*" in its target.
		{ imports: { "#feature": "./a*b.mjs" }, reached: "a*b.mjs" },
	])(
		"traces a local package's imports-map file only through its mapping: $imports",
		async ({ imports, reached }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-imports-local-target-"),
				),
			);
			try {
				const local = join(root, "node_modules/local");
				await writeManifests(root, {
					"node_modules/local": {
						name: "local",
						version: "1.0.0",
						type: "module",
						exports: "./index.mjs",
						imports,
						// npm pack leaves out every file the mapping reaches.
						files: ["index.mjs"],
					},
					"node_modules/other": {
						name: "other",
						version: "1.0.0",
						exports: "./index.mjs",
					},
				});
				await writeFile(
					join(local, "index.mjs"),
					"import '#feature';",
				);
				for (const file of ["feature.mjs", "a*b.mjs", "ab.mjs"])
					await writeFile(join(local, file), "import 'other';");
				await writeFile(
					join(root, "node_modules/other/index.mjs"),
					"export default 1;",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.mjs", contents: "import 'local';" }],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(join(local, reached));
				await expect(
					planLocalArchives(
						[
							{
								name: "local",
								version: "1.0.0",
								location: "node_modules/local",
								localDirectory: local,
							},
							{
								name: "other",
								version: "1.0.0",
								location: "node_modules/other",
								installedDirectory: join(
									root,
									"node_modules/other",
								),
							},
						],
						trace,
					),
				).rejects.toThrow(`omits ${reached}`);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("moves past a condition object whose matching target Node rejects", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-invalid-condition-"),
			),
		);
		try {
			for (const name of ["dep-a", "dep-b"]) {
				await writeManifests(root, {
					[`node_modules/${name}`]: {
						name,
						version: "1.0.0",
						exports: "./index.mjs",
					},
				});
				await writeFile(
					join(root, "node_modules", name, "index.mjs"),
					"export default 1;",
				);
			}
			const output = join(root, "server");
			await mkdir(output);
			// Node 22.12 rejects the numeric node target and loads dep-b.
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							type: "module",
							imports: {
								"#entry": [
									{ node: 42, default: "dep-a" },
									"dep-b",
								],
							},
						}),
					},
					{ path: "index.mjs", contents: "import '#entry';" },
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages.has("dep-b")).toBe(true);
			expect(trace.packages.has("dep-a")).toBe(false);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.skipIf(windows)(
		"matches an imports-map specifier containing * only against patterns",
		async () => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-imports-star-specifier-"),
				),
			);
			try {
				await writeManifests(root, {
					"node_modules/b": {
						name: "b",
						version: "1.0.0",
						exports: {
							"./entry": "./plain.mjs",
							"./entry*": "./x*.mjs",
						},
					},
				});
				for (const file of ["plain.mjs", "x*.mjs"])
					await writeFile(
						join(root, "node_modules/b", file),
						"export default 1;",
					);
				const output = join(root, "server");
				await mkdir(output);
				// Node 22.12 loads b/x*.mjs: the capture is "*", not an empty match.
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "package.json",
							contents: JSON.stringify({
								type: "module",
								imports: { "#tool*": "b/entry*" },
							}),
						},
						{ path: "index.mjs", contents: "import '#tool*';" },
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(
					join(root, "node_modules/b/x*.mjs"),
				);
				expect(trace.files).not.toContain(
					join(root, "node_modules/b/plain.mjs"),
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("checks a local package's ./ imports target as a path, not as the package it reaches", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-relative-package-"),
			),
		);
		try {
			const local = join(root, "node_modules/a");
			const vendored = join(local, "vendor/b");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					type: "module",
					exports: "./index.mjs",
					imports: { "#feature": "./vendor/b/index.mjs" },
					// npm pack leaves out vendor/.
					files: ["index.mjs"],
				},
				"node_modules/a/vendor/b": {
					name: "b",
					version: "1.0.0",
				},
			});
			await writeFile(
				join(local, "index.mjs"),
				"import '#feature';",
			);
			await writeFile(
				join(vendored, "index.mjs"),
				"export default 1;",
			);
			// The installation also links b at the root, where the artifact puts it.
			await symlink(
				vendored,
				join(root, "node_modules/b"),
				"dir",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'a';" }],
				pathToFileURL(`${output}/`),
			);
			await expect(
				planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory: local,
						},
						{
							name: "b",
							version: "1.0.0",
							location: "node_modules/b",
							installedDirectory: vendored,
						},
					],
					trace,
				),
			).rejects.toThrow(
				/loads .*vendor[\\/]b[\\/]index\.mjs, but the artifact places its package/,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("traces a percent-encoded relative import as Node decodes it", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-encoded-relative-")),
		);
		try {
			const local = join(root, "node_modules/local");
			await writeManifests(root, {
				"node_modules/local": {
					name: "local",
					version: "1.0.0",
					type: "module",
					exports: "./index.mjs",
				},
			});
			// Node 22.12 resolves the ES module specifier as a URL.
			await writeFile(
				join(local, "index.mjs"),
				"import './config%20prod.mjs';",
			);
			await writeFile(
				join(local, "config prod.mjs"),
				"export default 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'local';" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(
				join(local, "config prod.mjs"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("names an imports-map package whose installed folder links into the server output", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-linked-server-"),
			),
		);
		try {
			const output = join(root, "server");
			const vendored = join(output, "vendor/runtime");
			await writeManifests(root, {
				"server/vendor/runtime": {
					name: "runtime-link",
					version: "1.0.0",
					exports: "./index.mjs",
				},
			});
			await writeFile(
				join(vendored, "index.mjs"),
				"export default 1;",
			);
			await mkdir(join(root, "node_modules"));
			await symlink(
				vendored,
				join(root, "node_modules/runtime-link"),
				"dir",
			);
			// Node resolves the mapped name as a package from node_modules.
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							type: "module",
							imports: { "#runtime": "runtime-link" },
						}),
					},
					{ path: "index.mjs", contents: "import '#runtime';" },
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages.has("runtime-link")).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("names a package an imports map re-exports", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-imports-reexport-")),
		);
		try {
			await writeManifests(root, {
				"node_modules/widget": {
					name: "widget",
					version: "1.0.0",
					exports: "./index.mjs",
				},
			});
			await writeFile(
				join(root, "node_modules/widget/index.mjs"),
				"export const x = 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			// The pinned nft sends the re-export through the resolution hook.
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							type: "module",
							imports: { "#impl": "widget" },
						}),
					},
					{
						path: "index.mjs",
						contents: "export * as api from '#impl';",
					},
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages.has("widget")).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not take a nested package's files as its owner's", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-owner-nested-modules-"),
			),
		);
		try {
			const local = join(root, "node_modules/a");
			const nested = join(root, "node_modules/b/node_modules/c");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					main: "index.cjs",
				},
				"node_modules/b": { name: "b", version: "1.0.0" },
				"node_modules/b/node_modules/c": {
					name: "c",
					version: "1.0.0",
				},
			});
			// a loads c through b's nested node_modules by path.
			await writeFile(
				join(local, "index.cjs"),
				"require('../b/node_modules/c/index.js');",
			);
			await writeFile(
				join(nested, "index.js"),
				"module.exports = 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('a');" }],
				pathToFileURL(`${output}/`),
			);
			// b's archive does not hold c, which the plan moves to the root.
			await expect(
				planLocalArchives(
					[
						{
							name: "a",
							version: "1.0.0",
							location: "node_modules/a",
							localDirectory: local,
						},
						{
							name: "b",
							version: "1.0.0",
							location: "node_modules/b",
							installedDirectory: join(root, "node_modules/b"),
						},
						{
							name: "c",
							version: "1.0.0",
							location: "node_modules/c",
							installedDirectory: nested,
						},
					],
					trace,
				),
			).rejects.toThrow(/cannot reach it/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not resolve a # specifier Node 22.12 rejects", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-invalid-specifier-"),
			),
		);
		try {
			await writeManifests(root, {
				"node_modules/feature": {
					name: "feature",
					version: "1.0.0",
					exports: "./index.mjs",
				},
			});
			await writeFile(
				join(root, "node_modules/feature/index.mjs"),
				"export default 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							type: "module",
							imports: { "#/feature": "feature" },
						}),
					},
					{
						path: "index.mjs",
						contents:
							"try { await import('#/feature'); } catch {}",
					},
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages.has("feature")).toBe(false);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("records the package an outside package's imports map names, linked into the server output", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-outside-linked-"),
			),
		);
		try {
			const output = join(root, "server");
			const embedded = join(output, "embedded-b");
			const local = join(root, "node_modules/a");
			await writeManifests(root, {
				"node_modules/a": {
					name: "a",
					version: "1.0.0",
					type: "module",
					exports: "./index.mjs",
					imports: { "#b": "b" },
				},
				"server/embedded-b": {
					name: "b",
					version: "1.0.0",
					exports: "./index.mjs",
				},
			});
			await writeFile(join(local, "index.mjs"), "import '#b';");
			await writeFile(
				join(embedded, "index.mjs"),
				"export default 1;",
			);
			await symlink(
				embedded,
				join(root, "node_modules/b"),
				"dir",
			);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'a';" }],
				pathToFileURL(`${output}/`),
			);
			const requests = trace.requests
				.get(join(embedded, "index.mjs"))
				?.get(join(local, "index.mjs"));
			// The lookup starts in the declaring package, not the server output.
			expect(requests).toContainEqual({
				name: "b",
				from: local,
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not name the emitted package itself from a byte-planned manifest", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-self-binary-"),
			),
		);
		try {
			const output = join(root, "server");
			await mkdir(output);
			await writeManifests(root, {
				"node_modules/dep": {
					name: "dep",
					version: "1.0.0",
					exports: "./index.mjs",
				},
			});
			await writeFile(
				join(root, "node_modules/dep/index.mjs"),
				"export default 1;",
			);
			// lib.mjs is reachable only through the self-reference.
			await writeFile(join(output, "lib.mjs"), "import 'dep';");
			// Node resolves #self to the emitted package by its own name.
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						binaryContents: new TextEncoder().encode(
							JSON.stringify({
								name: "app",
								type: "module",
								exports: "./lib.mjs",
								imports: { "#self": "app" },
							}),
						),
					},
					{ path: "index.mjs", contents: "import '#self';" },
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages.has("app")).toBe(false);
			expect(trace.packages.has("dep")).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("names a package with the emitted package's name when the emitted package has no exports", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-imports-same-name-")),
		);
		try {
			const output = join(root, "server");
			const plugin = join(output, "plugin-app");
			await writeManifests(root, {
				"server/plugin-app": {
					name: "app",
					version: "1.0.0",
					exports: "./index.mjs",
				},
			});
			await writeFile(
				join(plugin, "index.mjs"),
				"export default 1;",
			);
			await mkdir(join(root, "node_modules"));
			await symlink(
				plugin,
				join(root, "node_modules/app"),
				"dir",
			);
			// Without exports, Node cannot resolve "app" as a self-reference.
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							name: "app",
							type: "module",
							imports: { "#plugin": "app" },
						}),
					},
					{ path: "index.mjs", contents: "import '#plugin';" },
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages.has("app")).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("names a same-name package beside an emitted manifest whose exports is null", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-null-exports-"),
			),
		);
		try {
			const output = join(root, "server");
			const plugin = join(output, "plugin-app");
			await writeManifests(root, {
				"server/plugin-app": {
					name: "app",
					version: "1.0.0",
					exports: "./index.mjs",
				},
			});
			await writeFile(
				join(plugin, "index.mjs"),
				"export default 1;",
			);
			await mkdir(join(root, "node_modules"));
			await symlink(
				plugin,
				join(root, "node_modules/app"),
				"dir",
			);
			// Node does not resolve a self-reference through exports: null.
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						binaryContents: new TextEncoder().encode(
							JSON.stringify({
								name: "app",
								type: "module",
								exports: null,
								imports: { "#plugin": "app" },
							}),
						),
					},
					{ path: "index.mjs", contents: "import '#plugin';" },
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages.has("app")).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("fails an imports map whose conditions object has an array-index key, like Node", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-imports-index-key-")),
		);
		try {
			await writeManifests(root, {
				"node_modules/other": {
					name: "other",
					version: "1.0.0",
					exports: "./index.mjs",
				},
				"node_modules/second": {
					name: "second",
					version: "1.0.0",
					exports: "./index.mjs",
				},
			});
			await writeFile(
				join(root, "node_modules/second/index.mjs"),
				"export default 1;",
			);
			await writeFile(
				join(root, "node_modules/other/index.mjs"),
				"export default 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			// Node 22.12 throws ERR_INVALID_PACKAGE_CONFIG instead of moving on.
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							type: "module",
							imports: {
								"#entry": [
									{ "0": "./ignored.mjs", default: "other" },
									"second",
								],
							},
						}),
					},
					{ path: "lib.mjs", contents: "export default 1;" },
					{
						path: "index.mjs",
						contents: "try { await import('#entry'); } catch {}",
					},
				],
				pathToFileURL(`${output}/`),
			);
			// Neither the condition's target nor the array's next entry loads.
			expect(trace.packages.has("other")).toBe(false);
			expect(trace.packages.has("second")).toBe(false);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("ignores a numeric condition key beyond Node's array indexes", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-large-numeric-key-"),
			),
		);
		try {
			await writeManifests(root, {
				"node_modules/dep": {
					name: "dep",
					version: "1.0.0",
					exports: "./index.mjs",
				},
			});
			await writeFile(
				join(root, "node_modules/dep/index.mjs"),
				"export default 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			// 4294967295 is no array index, so Node 22.12 skips it and loads dep.
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							type: "module",
							imports: {
								"#dep": {
									"4294967295": "unused",
									default: "dep",
								},
							},
						}),
					},
					{ path: "index.mjs", contents: "import '#dep';" },
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages.has("dep")).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("names a package a nested imports map reaches by the emitted package's name", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-nested-name-"),
			),
		);
		try {
			const output = join(root, "server");
			const plugin = join(output, "plugin-app");
			await writeManifests(root, {
				"server/plugin-app": {
					name: "app",
					version: "1.0.0",
					exports: "./index.mjs",
				},
			});
			await writeFile(
				join(plugin, "index.mjs"),
				"export default 1;",
			);
			await mkdir(join(root, "node_modules"));
			await symlink(
				plugin,
				join(root, "node_modules/app"),
				"dir",
			);
			// routes/ is its own package scope without a name: no self-reference.
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							name: "app",
							type: "module",
							exports: "./lib.mjs",
						}),
					},
					{ path: "lib.mjs", contents: "export default 1;" },
					{
						path: "routes/package.json",
						contents: JSON.stringify({
							type: "module",
							imports: { "#dep": "app" },
						}),
					},
					{
						path: "routes/index.mjs",
						contents: "import '#dep';",
					},
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages.has("app")).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not name a nested package's own exports as a dependency", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-nested-self-"),
			),
		);
		try {
			const output = join(root, "server");
			await mkdir(join(output, "nested"), { recursive: true });
			await writeManifests(root, {
				"node_modules/dep": {
					name: "dep",
					version: "1.0.0",
					exports: "./index.mjs",
				},
			});
			await writeFile(
				join(root, "node_modules/dep/index.mjs"),
				"export default 1;",
			);
			// value.mjs is reachable only through the self-reference.
			await writeFile(
				join(output, "nested/value.mjs"),
				"import 'dep';",
			);
			// nested/ resolves #value to its own exports by its own name.
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							name: "app",
							type: "module",
						}),
					},
					{
						path: "nested/package.json",
						contents: JSON.stringify({
							name: "internal",
							type: "module",
							exports: "./value.mjs",
							imports: { "#value": "internal" },
						}),
					},
					{
						path: "nested/index.mjs",
						contents: "import '#value';",
					},
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages.has("internal")).toBe(false);
			expect(trace.packages.has("dep")).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ key: "1.5", loaded: false },
		{ key: "1.50", loaded: true },
		{ key: "-1", loaded: true },
	])(
		"follows Node 22.12's numeric condition keys ($key)",
		async ({ key, loaded }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-imports-numeric-spelling-"),
				),
			);
			try {
				await writeManifests(root, {
					"node_modules/dep": {
						name: "dep",
						version: "1.0.0",
						exports: "./index.mjs",
					},
				});
				await writeFile(
					join(root, "node_modules/dep/index.mjs"),
					"export default 1;",
				);
				const output = join(root, "server");
				await mkdir(output);
				// Node rejects a key whose number spells it back: 1.5, not 1.50.
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "package.json",
							contents: JSON.stringify({
								type: "module",
								imports: {
									"#dep": { [key]: "dep", default: "dep" },
								},
							}),
						},
						{
							path: "index.mjs",
							contents: "try { await import('#dep'); } catch {}",
						},
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.packages.has("dep")).toBe(loaded);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(windows)(
		"keeps a literal * in an exact imports-map key's package target",
		async () => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-imports-literal-star-"),
				),
			);
			try {
				await writeManifests(root, {
					"node_modules/dep": { name: "dep", version: "1.0.0" },
				});
				for (const file of ["a*b.js", "ab.js"])
					await writeFile(
						join(root, "node_modules/dep", file),
						"module.exports = 1;",
					);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "package.json",
							contents: JSON.stringify({
								imports: { "#item": "dep/a*b.js" },
							}),
						},
						{ path: "index.mjs", contents: "import '#item';" },
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(
					join(root, "node_modules/dep/a*b.js"),
				);
				expect(trace.files).not.toContain(
					join(root, "node_modules/dep/ab.js"),
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps dollar signs in an imports-map wildcard capture", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-imports-dollar-capture-"),
			),
		);
		try {
			await writeManifests(root, {
				"node_modules/dep": { name: "dep", version: "1.0.0" },
			});
			await writeFile(
				join(root, "node_modules/dep/a$$b.js"),
				"module.exports = 1;",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							imports: { "#dep/*": "dep/*" },
						}),
					},
					{
						path: "index.mjs",
						contents: "import '#dep/a$$b.js';",
					},
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(
				join(root, "node_modules/dep/a$$b.js"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ target: { node: null, default: "dep/*" }, reached: false },
		{
			target: { node: [null], default: "dep/*" },
			reached: false,
		},
		{ target: { node: [], default: "dep/*" }, reached: false },
		{ target: { node: [null, "dep/*"] }, reached: true },
	])(
		"follows Node past a null imports-map target: $target",
		async ({ target, reached }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-imports-null-condition-"),
				),
			);
			try {
				await writeManifests(root, {
					"node_modules/dep": { name: "dep", version: "1.0.0" },
				});
				await writeFile(
					join(root, "node_modules/dep/feature.js"),
					"module.exports = 1;",
				);
				const output = join(root, "server");
				await mkdir(output);
				// Node stops at a blocking "node" target and never reaches default;
				// an array blocks only when no later entry resolves.
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "package.json",
							contents: JSON.stringify({
								imports: {
									"#dep/*": target,
								},
							}),
						},
						{
							path: "index.mjs",
							contents: "import '#dep/feature.js';",
						},
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.packages.has("dep")).toBe(reached);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("names the package an imports map selects when links share its folder", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-imports-map-name-")),
		);
		try {
			const localDirectory = join(root, "node_modules/local");
			const dep = join(root, "packages/dep");
			await writeManifests(root, {
				"node_modules/local": {
					name: "local",
					version: "1.0.0",
					main: "index.cjs",
					imports: { "#dep": "dep" },
				},
				"packages/dep": {
					name: "dep",
					version: "1.0.0",
					main: "index.cjs",
				},
			});
			await writeFile(
				join(localDirectory, "index.cjs"),
				"require('#dep');",
			);
			await writeFile(
				join(dep, "index.cjs"),
				"module.exports = 1;",
			);
			await symlink(dep, join(root, "node_modules/dep"), "dir");
			await symlink(
				dep,
				join(root, "node_modules/z-alias"),
				"dir",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('local');" }],
				pathToFileURL(`${output}/`),
			);
			await expect(
				planLocalArchives(
					[
						{
							name: "local",
							version: "1.0.0",
							location: "node_modules/local",
							localDirectory,
						},
						{
							name: "dep",
							version: "1.0.0",
							location: "node_modules/dep",
							localDirectory: dep,
						},
					],
					trace,
				),
			).resolves.toBeDefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not let a planned package deliver a linked folder that leaves it", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-archive-escaping-link-"),
			),
		);
		try {
			const localDirectory = join(root, "node_modules/local");
			const owner = join(root, "node_modules/b");
			await mkdir(join(root, "outside/assets"), {
				recursive: true,
			});
			await writeFile(
				join(root, "outside/assets/data.mjs"),
				"export default 1;",
			);
			await writeManifests(root, {
				"node_modules/local": {
					name: "local",
					version: "1.0.0",
					exports: "./index.mjs",
				},
				"node_modules/b": { name: "b", version: "1.0.0" },
			});
			await writeFile(
				join(localDirectory, "index.mjs"),
				"import 'b/assets/data.mjs';",
			);
			await symlink(
				join(root, "outside/assets"),
				join(owner, "assets"),
				"dir",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'local';" }],
				pathToFileURL(`${output}/`),
			);
			await expect(
				planLocalArchives(
					[
						{
							name: "local",
							version: "1.0.0",
							location: "node_modules/local",
							localDirectory,
						},
						{
							name: "b",
							version: "1.0.0",
							location: "node_modules/b",
							installedDirectory: owner,
						},
					],
					trace,
				),
			).rejects.toThrow(
				/outside the package and absent from its npm archive/,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
	it("discovers installed required peers and skips absent optional peers", async () => {
		const root = await mkdtemp(join(tmpdir(), "yandex-peers-"));
		try {
			for (const name of [
				"renderer",
				"react",
				"optional-peer",
			]) {
				await mkdir(join(root, "node_modules", name), {
					recursive: true,
				});
				await writeFile(
					join(root, "node_modules", name, "package.json"),
					JSON.stringify({ name, version: "1.0.0" }),
				);
			}
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["renderer"]),
				{
					resolve: (name) =>
						Promise.resolve<RegistryVersionMetadata>(
							name === "renderer"
								? {
										peerDependencies: {
											react: "^1.0.0",
											missing: "*",
											"optional-peer": "^1.0.0",
										},
										peerDependenciesMeta: {
											missing: { optional: true },
											"optional-peer": { optional: true },
										},
									}
								: {},
						),
				},
			);
			expect(graph.map(({ name }) => name).sort()).toEqual([
				"optional-peer",
				"react",
				"renderer",
			]);
			const lock = JSON.parse(formatNpmLockfile(graph)) as {
				packages: Record<string, RegistryVersionMetadata>;
			};
			expect(
				lock.packages["node_modules/renderer"]?.peerDependencies,
			).toEqual({
				react: "1.0.0",
				missing: "*",
				"optional-peer": "1.0.0",
			});
			expect(
				graph.find(({ name }) => name === "optional-peer")
					?.optional,
			).toBe(true);
			expect(
				graph.find(({ name }) => name === "react")?.optional,
			).toBeUndefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("preserves symlinked installations with distinct peer contexts", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "yandex-peer-contexts-"),
		);
		try {
			for (const [parent, version] of [
				["alpha", "1.0.0"],
				["beta", "2.0.0"],
			] as const) {
				const store = join(
					root,
					"node_modules/.pnpm",
					`renderer@1.0.0_peer@${version}`,
					"node_modules",
				);
				for (const [name, manifest] of [
					[
						"renderer",
						{
							name: "renderer",
							version: "1.0.0",
							peerDependencies: { peer: "1 || 2" },
						},
					],
					["peer", { name: "peer", version }],
				] as const) {
					await mkdir(join(store, name), { recursive: true });
					await writeFile(
						join(store, name, "package.json"),
						JSON.stringify(manifest),
					);
				}
				const directory = join(root, "node_modules", parent);
				await mkdir(join(directory, "node_modules"), {
					recursive: true,
				});
				await writeFile(
					join(directory, "package.json"),
					JSON.stringify({
						name: parent,
						version: "1.0.0",
						dependencies: { renderer: "1.0.0" },
					}),
				);
				await symlink(
					join(store, "renderer"),
					join(directory, "node_modules/renderer"),
					"dir",
				);
			}
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["alpha", "beta"]),
				{ resolve: () => Promise.resolve({}) },
			);
			const lock = JSON.parse(formatNpmLockfile(graph)) as {
				packages: Record<string, RegistryVersionMetadata>;
			};
			expect(
				lock.packages["node_modules/renderer"]?.peerDependencies,
			).toEqual({ peer: "1.0.0" });
			expect(
				lock.packages["node_modules/beta/node_modules/renderer"]
					?.peerDependencies,
			).toEqual({ peer: "2.0.0" });
			expect(
				lock.packages["node_modules/beta/node_modules/peer"]
					?.version,
			).toBe("2.0.0");
			expect(lock.packages["node_modules/peer"]?.version).toBe(
				"1.0.0",
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(
		[
			{
				rootPeer: true,
				matching: true,
				directPeer: true,
				nested: false,
			},
			{
				rootPeer: false,
				matching: true,
				directPeer: false,
				nested: false,
			},
			{
				rootPeer: true,
				matching: false,
				directPeer: false,
				nested: false,
			},
			// The mirror: the later-discovered sibling has the nonmatching peer.
			{
				rootPeer: true,
				matching: false,
				mismatched: "beta",
				directPeer: false,
				nested: false,
			},
			{
				rootPeer: true,
				matching: true,
				directPeer: false,
				nested: true,
			},
		].flatMap((options) =>
			["a-peer", "z-peer"].map((peerName) => ({
				mismatched: "alpha",
				...options,
				peerName,
			})),
		),
	)(
		"preserves actual sibling peer identities regardless of discovery order: %j",
		async ({
			rootPeer,
			matching,
			mismatched,
			directPeer,
			nested,
			peerName,
		}) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-sibling-peers-"),
			);
			try {
				for (const [name, manifest] of Object.entries({
					"peer-a": { name: peerName, version: "1.0.0" },
					"peer-b": { name: peerName, version: "1.0.0" },
					"shared-a": {
						name: "a-shared",
						version: "1.0.0",
						peerDependencies: { [peerName]: "1.0.0" },
					},
					"shared-b": {
						name: "a-shared",
						version: "1.0.0",
						peerDependencies: { [peerName]: "1.0.0" },
					},
				})) {
					const directory = join(root, "installed", name);
					await mkdir(join(directory, "node_modules"), {
						recursive: true,
					});
					await writeFile(
						join(directory, "package.json"),
						JSON.stringify(manifest),
					);
				}
				for (const context of ["a", "b"])
					await symlink(
						join(root, "installed", `peer-${context}`),
						join(
							root,
							"installed",
							`shared-${context}`,
							"node_modules",
							peerName,
						),
						"dir",
					);
				const parents = nested
					? join(root, "node_modules/container/node_modules")
					: join(root, "node_modules");
				if (nested) {
					await mkdir(parents, { recursive: true });
					await writeFile(
						join(root, "node_modules/container/package.json"),
						JSON.stringify({
							name: "container",
							version: "1.0.0",
							dependencies: {
								alpha: "1.0.0",
								beta: "1.0.0",
								[peerName]: "1.0.0",
							},
						}),
					);
					await symlink(
						join(root, "installed/peer-a"),
						join(parents, peerName),
						"dir",
					);
					for (const name of ["alpha", "beta"]) {
						await mkdir(join(root, "node_modules", name));
						await writeFile(
							join(root, "node_modules", name, "package.json"),
							JSON.stringify({ name, version: "1.0.0" }),
						);
					}
				}
				for (const parent of ["alpha", "beta"]) {
					const context =
						parent === mismatched && !matching ? "b" : "a";
					const directory = join(parents, parent);
					await mkdir(join(directory, "node_modules"), {
						recursive: true,
					});
					await writeFile(
						join(directory, "package.json"),
						JSON.stringify({
							name: parent,
							version: "1.0.0",
							dependencies: {
								"a-shared": "1.0.0",
								[peerName]: "1.0.0",
							},
						}),
					);
					await symlink(
						join(root, "installed", `shared-${context}`),
						join(directory, "node_modules/a-shared"),
						"dir",
					);
					await symlink(
						join(root, "installed", `peer-${context}`),
						join(directory, "node_modules", peerName),
						"dir",
					);
				}
				if (rootPeer)
					await symlink(
						join(
							root,
							nested ? "installed/peer-b" : "installed/peer-a",
						),
						join(root, "node_modules", peerName),
						"dir",
					);
				let previous: string | undefined;
				for (const names of nested
					? [["container"]]
					: [
							["alpha", "beta"],
							["beta", "alpha"],
						]) {
					if (directPeer) names.push(peerName);
					const graph = await resolveWithLocalSources(
						pathToFileURL(`${root}/`),
						new Set(names),
						{ resolve: () => Promise.resolve({}) },
					);
					expect(
						graph.filter(({ name }) => name === "a-shared"),
					).toHaveLength(matching ? 1 : 2);
					expect(
						graph.filter(({ name }) => name === peerName),
					).toHaveLength(matching ? 1 : 2);
					expect(
						graph.find(
							({ location }) =>
								location ===
								(nested
									? "node_modules/container/node_modules/a-shared"
									: "node_modules/a-shared"),
						),
					).toBeDefined();
					if (!matching)
						expect(
							graph.find(
								({ location }) =>
									location ===
									`node_modules/${mismatched}/node_modules/a-shared`,
							),
						).toBeDefined();
					// Node resolves each consumer's binding from its own location upward.
					const effective = (consumer: string, name: string) => {
						for (let scope = consumer; ;) {
							const found = graph.find(
								({ location }) =>
									location ===
									`${scope ? `${scope}/` : ""}node_modules/${name}`,
							);
							if (found || !scope) return found;
							scope = scope.replace(
								/\/?node_modules\/[^/]+$/,
								"",
							);
						}
					};
					const effectivePeer = (consumer: string) =>
						effective(consumer, peerName);
					for (const parent of ["alpha", "beta"]) {
						const context =
							parent === mismatched && !matching ? "b" : "a";
						const parentLocation = `${nested ? "node_modules/container/" : ""}node_modules/${parent}`;
						const expected = await realpath(
							join(root, "installed", `peer-${context}`),
						);
						// The parent's own dependency edge on the peer.
						expect(
							effectivePeer(parentLocation)?.installedDirectory,
							parent,
						).toBe(expected);
						// The peer that the renderer this parent loads resolves.
						const renderer = effective(
							parentLocation,
							"a-shared",
						);
						expect(renderer, `${parent} a-shared`).toBeDefined();
						expect(
							effectivePeer(renderer!.location)
								?.installedDirectory,
							`${parent} renderer`,
						).toBe(expected);
					}
					const lock = formatNpmLockfile(graph);
					if (previous) expect(lock).toBe(previous);
					previous = lock;
				}
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("does not introduce an absent optional peer through a child's peer context", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "yandex-optional-peer-context-"),
		);
		try {
			for (const [directory, manifest] of [
				[
					"node_modules/host",
					{
						name: "host",
						version: "1.0.0",
						dependencies: { renderer: "1.0.0" },
						peerDependencies: { peer: "*" },
						peerDependenciesMeta: { peer: { optional: true } },
					},
				],
				[
					"installed/renderer",
					{
						name: "renderer",
						version: "1.0.0",
						peerDependencies: { peer: "1.0.0" },
					},
				],
				["installed/peer", { name: "peer", version: "1.0.0" }],
			] as const) {
				await mkdir(join(root, directory, "node_modules"), {
					recursive: true,
				});
				await writeFile(
					join(root, directory, "package.json"),
					JSON.stringify(manifest),
				);
			}
			await symlink(
				join(root, "installed/renderer"),
				join(root, "node_modules/host/node_modules/renderer"),
				"dir",
			);
			await symlink(
				join(root, "installed/peer"),
				join(root, "installed/renderer/node_modules/peer"),
				"dir",
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["host"]),
				{ resolve: () => Promise.resolve({}) },
			);
			expect(
				graph.find(({ name }) => name === "peer")?.location,
			).toBe(
				"node_modules/host/node_modules/renderer/node_modules/peer",
			);
			expect(
				graph.find(({ name }) => name === "host")
					?.peerDependencies,
			).toEqual({ peer: "*" });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ shrinkwrap: true, nested: true, accepted: true },
		{ shrinkwrap: false, nested: true, accepted: false },
		{ shrinkwrap: true, nested: false, accepted: false },
	])(
		"validates a published shrinkwrap's children against raw ranges under a conflicting override: %j",
		async ({ shrinkwrap, nested, accepted }) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-published-shrinkwrap-"),
			);
			try {
				const leaf = nested
					? "node_modules/carrier/node_modules/leaf"
					: "node_modules/leaf";
				for (const [directory, manifest] of [
					[
						"",
						{
							name: "app",
							version: "1.0.0",
							dependencies: { carrier: "1.0.0" },
							overrides: { leaf: "2.0.0" },
						},
					],
					[
						"node_modules/carrier",
						{
							name: "carrier",
							version: "1.0.0",
							dependencies: { leaf: "^1.0.0" },
						},
					],
					[leaf, { name: "leaf", version: "1.0.0" }],
				] as const) {
					await mkdir(join(root, directory), {
						recursive: true,
					});
					await writeFile(
						join(root, directory, "package.json"),
						JSON.stringify(manifest),
					);
				}
				if (shrinkwrap)
					await writeFile(
						join(
							root,
							"node_modules/carrier/npm-shrinkwrap.json",
						),
						JSON.stringify({
							lockfileVersion: 3,
							packages: {
								"": { name: "carrier", version: "1.0.0" },
								"node_modules/leaf": { version: "1.0.0" },
							},
						}),
					);
				const planning = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					{ resolve: () => Promise.resolve({}) },
				);
				if (!accepted) {
					await expect(planning).rejects.toThrow(
						/"leaf" \(required by "carrier" as "\^1\.0\.0"\)/,
					);
					return;
				}
				const graph = await planning;
				expect(
					graph.find(({ name }) => name === "leaf"),
				).toMatchObject({ version: "1.0.0" });
				expect(
					graph.find(({ name }) => name === "carrier")
						?.dependencies,
				).toEqual({ leaf: "^1.0.0" });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ shrinkwrap: true, accepted: true },
		{ shrinkwrap: false, accepted: false },
	])(
		"keeps a published shrinkwrap's registry binding out of a local override's provenance: %j",
		async ({ shrinkwrap, accepted }) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-shrinkwrap-provenance-"),
			);
			try {
				for (const [directory, manifest] of [
					[
						"",
						{
							name: "app",
							version: "1.0.0",
							dependencies: { carrier: "1.0.0" },
							overrides: { leaf: "file:./fork.tgz" },
						},
					],
					[
						"node_modules/carrier",
						{
							name: "carrier",
							version: "1.0.0",
							dependencies: { leaf: "^1.0.0" },
						},
					],
					[
						"node_modules/carrier/node_modules/leaf",
						{ name: "leaf", version: "1.0.0" },
					],
				] as const) {
					await mkdir(join(root, directory), {
						recursive: true,
					});
					await writeFile(
						join(root, directory, "package.json"),
						JSON.stringify(manifest),
					);
				}
				if (shrinkwrap)
					await writeFile(
						join(
							root,
							"node_modules/carrier/npm-shrinkwrap.json",
						),
						JSON.stringify({
							lockfileVersion: 3,
							packages: {
								"": { name: "carrier", version: "1.0.0" },
								"node_modules/leaf": { version: "1.0.0" },
							},
						}),
					);
				const planning = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					{ resolve: () => Promise.resolve({}) },
				);
				if (!accepted) {
					await expect(planning).rejects.toThrow(
						/local runtime package "leaf"/i,
					);
					return;
				}
				const graph = await planning;
				const leaf = graph.find(({ name }) => name === "leaf");
				expect(leaf).toMatchObject({ version: "1.0.0" });
				expect(leaf?.localDirectory).toBeUndefined();
				expect(
					graph.find(({ name }) => name === "carrier")
						?.dependencies,
				).toEqual({ leaf: "^1.0.0" });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([".vendor", "file:.vendor"])(
		"requires includeLocal for the dot-prefixed directory requirement %s",
		async (requirement) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-dot-directory-"),
			);
			try {
				for (const [directory, manifest] of [
					[
						"",
						{
							name: "app",
							version: "1.0.0",
							dependencies: { renderer: requirement },
						},
					],
					[
						"node_modules/renderer",
						{ name: "renderer", version: "1.0.0" },
					],
				] as const) {
					await mkdir(join(root, directory), {
						recursive: true,
					});
					await writeFile(
						join(root, directory, "package.json"),
						JSON.stringify(manifest),
					);
				}
				await expect(
					resolvePinnedRuntimeDependencies(
						pathToFileURL(`${root}/`),
						new Set(["renderer"]),
						{
							resolve: () =>
								Promise.reject(
									new Error("registry metadata requested"),
								),
						},
					),
				).rejects.toThrow(/local runtime package "renderer"/i);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ installation: "pnpm isolated", local: false },
		{ installation: "pnpm hoisted", local: false },
		{ installation: "npm", local: true },
	])(
		"classifies a locked file: source by the active installation: %j",
		async ({ installation, local }) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-stale-npm-lock-"),
			);
			try {
				const manifest = { name: "leaf", version: "1.0.0" };
				await writeFile(
					join(root, "package.json"),
					JSON.stringify({
						name: "app",
						dependencies: { leaf: "1.0.0" },
					}),
				);
				// npm wrote this lock for a file: install before the switch to pnpm.
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": {
								dependencies: { leaf: "file:leaf-1.0.0.tgz" },
							},
							"node_modules/leaf": {
								...manifest,
								resolved: "file:leaf-1.0.0.tgz",
							},
						},
					}),
				);
				const installed =
					installation === "pnpm isolated"
						? join(
								root,
								"node_modules/.pnpm/leaf@1.0.0/node_modules/leaf",
							)
						: join(root, "node_modules/leaf");
				await mkdir(installed, { recursive: true });
				await writeFile(
					join(installed, "package.json"),
					JSON.stringify(manifest),
				);
				if (installation === "pnpm isolated")
					await symlink(
						installed,
						join(root, "node_modules/leaf"),
						"dir",
					);
				await writeFile(
					join(
						root,
						"node_modules",
						installation === "npm"
							? ".package-lock.json"
							: ".modules.yaml",
					),
					installation === "npm"
						? JSON.stringify({
								lockfileVersion: 3,
								packages: {
									"node_modules/leaf": {
										...manifest,
										resolved: "file:leaf-1.0.0.tgz",
									},
								},
							})
						: "layoutVersion: 5\n",
				);
				const graph = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["leaf"]),
					{
						resolve: (name, version) =>
							Promise.resolve({
								name,
								version,
								resolved: `https://registry.example.test/${name}-${version}.tgz`,
							}),
					},
				);
				if (local)
					await expect(graph).rejects.toThrow(
						/local runtime package "leaf"/i,
					);
				else
					expect(await graph).toEqual([
						expect.objectContaining({
							name: "leaf",
							version: "1.0.0",
							location: "node_modules/leaf",
							resolved:
								"https://registry.example.test/leaf-1.0.0.tgz",
						}),
					]);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ rootLeaf: true, local: false },
		{ rootLeaf: false, local: true },
	])(
		"ignores an omitted optional local edge that reaches a registry slot: %j",
		async ({ rootLeaf, local }) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-omitted-local-edge-"),
			);
			try {
				for (const [directory, manifest] of [
					[
						"",
						{
							name: "app",
							dependencies: rootLeaf ? { leaf: "1.0.0" } : {},
							devDependencies: { tool: "1.0.0" },
						},
					],
					// The installation omitted the tool's optional fork of leaf.
					[
						"node_modules/tool",
						{
							name: "tool",
							version: "1.0.0",
							optionalDependencies: {
								leaf: "file:../vendor/leaf-2.0.0.tgz",
							},
						},
					],
					[
						"node_modules/leaf",
						{ name: "leaf", version: "1.0.0" },
					],
				] as const) {
					await mkdir(join(root, directory), {
						recursive: true,
					});
					await writeFile(
						join(root, directory, "package.json"),
						JSON.stringify(manifest),
					);
				}
				const graph = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["leaf"]),
					{
						resolve: (name, version) =>
							Promise.resolve({ name, version }),
					},
				);
				if (local)
					await expect(graph).rejects.toThrow(/includeLocal/);
				else
					expect(await graph).toEqual([
						expect.objectContaining({
							name: "leaf",
							version: "1.0.0",
						}),
					]);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("lets an ordinary dependency take precedence over a peer of the same name", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "yandex-ordinary-over-peer-"),
		);
		try {
			for (const [directory, manifest] of [
				...(["alpha", "beta"] as const).map(
					(name) =>
						[
							`node_modules/${name}`,
							{
								name,
								version: "1.0.0",
								dependencies: { renderer: "^1.0.0" },
							},
						] as const,
				),
				[
					"node_modules/renderer",
					{
						name: "renderer",
						version: "1.0.0",
						dependencies: { host: "^2.0.0" },
						peerDependencies: { host: "^1.0.0" },
					},
				],
				[
					"node_modules/renderer/node_modules/host",
					{ name: "host", version: "2.0.0" },
				],
				[
					"node_modules/host",
					{ name: "host", version: "1.0.0" },
				],
			] as const) {
				await mkdir(join(root, directory), { recursive: true });
				await writeFile(
					join(root, directory, "package.json"),
					JSON.stringify(manifest),
				);
			}
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["alpha", "beta"]),
				{ resolve: () => Promise.resolve({}) },
			);
			expect(
				graph
					.map(({ location, version }) => [location, version])
					.sort(),
			).toEqual([
				["node_modules/alpha", "1.0.0"],
				["node_modules/beta", "1.0.0"],
				["node_modules/renderer", "1.0.0"],
				["node_modules/renderer/node_modules/host", "2.0.0"],
			]);
			expect(
				graph.find(({ name }) => name === "renderer"),
			).toMatchObject({
				dependencies: { host: "2.0.0" },
				peerDependencies: { host: "^1.0.0" },
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ peer: false, reuse: false, barrier: false },
		{ peer: false, reuse: true, barrier: false },
		{ peer: true, reuse: false, barrier: false },
		{ peer: true, reuse: true, barrier: false },
		{ peer: false, reuse: false, barrier: true },
	])(
		"protects every lookup scope from later shadowing: %j",
		async ({ peer, reuse, barrier }) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-shadowed-edge-"),
			);
			const middle = "node_modules/middle";
			const first = `${middle}/node_modules/p1`;
			const second = `${middle}/node_modules/p2`;
			try {
				const manifests: Record<string, object> = {
					"node_modules/p1": { name: "p1", version: "2.0.0" },
					"node_modules/p2": { name: "p2", version: "2.0.0" },
					[middle]: {
						name: "middle",
						version: "1.0.0",
						dependencies: { p1: "1.0.0", p2: "1.0.0" },
					},
					[first]: {
						name: "p1",
						version: "1.0.0",
						dependencies: {
							[peer ? "renderer" : "shared"]: "1.0.0",
						},
					},
					[second]: {
						name: "p2",
						version: "1.0.0",
						[barrier ? "peerDependencies" : "dependencies"]: {
							shared: "2.0.0",
						},
					},
					[`${first}/node_modules/shared`]: {
						name: "shared",
						version: "1.0.0",
					},
					[`${barrier ? middle : second}/node_modules/shared`]: {
						name: "shared",
						version: "2.0.0",
					},
				};
				if (peer)
					manifests[`${first}/node_modules/renderer`] = {
						name: "renderer",
						version: "1.0.0",
						peerDependencies: { shared: "1.0.0" },
					};
				if (reuse)
					manifests["node_modules/a-early"] = {
						name: "a-early",
						version: "1.0.0",
						dependencies: {
							[peer ? "renderer" : "shared"]: "1.0.0",
						},
					};
				for (const [directory, manifest] of Object.entries(
					manifests,
				)) {
					await mkdir(join(root, directory, "node_modules"), {
						recursive: true,
					});
					await writeFile(
						join(root, directory, "package.json"),
						JSON.stringify(manifest),
					);
				}
				if (reuse)
					await symlink(
						join(
							root,
							first,
							"node_modules",
							peer ? "renderer" : "shared",
						),
						join(
							root,
							"node_modules/a-early/node_modules",
							peer ? "renderer" : "shared",
						),
						"dir",
					);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(reuse ? ["a-early", "middle"] : ["middle"]),
					{ resolve: () => Promise.resolve({}) },
				);
				expect(
					graph.find(
						({ name, version }) =>
							name === "shared" && version === "1.0.0",
					)?.location,
				).toBe(
					barrier
						? `${first}/node_modules/shared`
						: "node_modules/shared",
				);
				// p2 resolves its own shared@2.0.0 from its location upward, as Node does.
				const resolvedFrom = (
					consumer: string,
					name: string,
				) => {
					for (let scope = consumer; ;) {
						const found = graph.find(
							({ location }) =>
								location ===
								`${scope ? `${scope}/` : ""}node_modules/${name}`,
						);
						if (found || !scope) return found;
						scope = scope.replace(/\/?node_modules\/[^/]+$/, "");
					}
				};
				expect(resolvedFrom(second, "shared")?.version).toBe(
					"2.0.0",
				);
				// p1, or the renderer p1 loads, still binds shared@1.0.0.
				const consumer = peer
					? resolvedFrom(first, "renderer")?.location
					: first;
				expect(consumer).toBeDefined();
				expect(resolvedFrom(consumer!, "shared")?.version).toBe(
					"1.0.0",
				);
				if (!barrier)
					expect(
						graph.find(
							({ name, version }) =>
								name === "shared" && version === "2.0.0",
						)?.location,
					).toBe(`${second}/node_modules/shared`);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		"events",
		"buffer",
		"punycode",
		"util",
		"process",
		"@fixture/import-only",
	])(
		"discovers a declared installed package named %s without resolving its exports",
		async (name) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-core-named-package-"),
			);
			try {
				for (const [packageName, manifest] of [
					[
						"host",
						{
							name: "host",
							version: "1.0.0",
							dependencies: { [name]: "^1.0.0" },
						},
					],
					[
						name,
						{
							name,
							version: "1.2.3",
							type: "module",
							exports: { ".": { import: "./index.js" } },
						},
					],
				] as const) {
					await mkdir(join(root, "node_modules", packageName), {
						recursive: true,
					});
					await writeFile(
						join(
							root,
							"node_modules",
							packageName,
							"package.json",
						),
						JSON.stringify(manifest),
					);
				}
				await writeFile(
					join(root, "node_modules", name, "index.js"),
					"throw new Error('must not execute metadata discovery');",
				);
				const graph = await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["host"]),
					{ resolve: () => Promise.resolve({}) },
				);
				expect(
					graph.find((entry) => entry.name === name)?.version,
				).toBe("1.2.3");
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("retains a lock-only events selection without registry reselection", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "yandex-locked-core-name-"),
		);
		try {
			const native = {
				version: "1.0.0",
				optionalDependencies: { variant: "1.0.0" },
			};
			await mkdir(join(root, "node_modules/native"), {
				recursive: true,
			});
			await writeFile(
				join(root, "node_modules/native/package.json"),
				JSON.stringify({ name: "native", ...native }),
			);
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					packages: {
						"node_modules/native": native,
						"node_modules/variant": {
							version: "1.0.0",
							os: ["darwin"],
							dependencies: { events: "^3.0.0" },
						},
						"node_modules/variant/node_modules/events": {
							version: "3.3.0",
						},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["native"]),
				{
					resolve: () => {
						throw new Error(
							"must use locked events@3.3.0, not registry",
						);
					},
				},
			);
			expect(
				graph.find(({ name }) => name === "events"),
			).toMatchObject({ version: "3.3.0", optional: true });
			expect(
				graph.find(({ name }) => name === "variant"),
			).toMatchObject({ os: ["darwin"], optional: true });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("uses the locked optional variant version instead of selecting a newer registry version", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "yandex-optional-lock-"),
		);
		try {
			await mkdir(join(root, "node_modules/native"), {
				recursive: true,
			});
			await writeFile(
				join(root, "node_modules/native/package.json"),
				JSON.stringify({
					name: "native",
					version: "1.0.0",
					optionalDependencies: { variant: "^1.0.0" },
				}),
			);
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					packages: {
						"node_modules/native": {
							version: "1.0.0",
							optionalDependencies: { variant: "^1.0.0" },
						},
						"node_modules/variant": {
							version: "1.2.3",
							os: ["darwin"],
						},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["native"]),
				{
					resolve: () => {
						throw new Error(
							"must not reselect a locked version",
						);
					},
				},
			);
			expect(
				graph.find(({ name }) => name === "variant"),
			).toMatchObject({
				version: "1.2.3",
				optional: true,
				os: ["darwin"],
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["1 || 2", "^2.0.0"])(
		"prefers the locked nested child of an absent variant for %s",
		async (range) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-locked-child-"),
			);
			try {
				for (const name of ["native", "helper"]) {
					await mkdir(join(root, "node_modules", name), {
						recursive: true,
					});
					await writeFile(
						join(root, "node_modules", name, "package.json"),
						JSON.stringify({ name, version: "1.0.0" }),
					);
				}
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						packages: {
							"node_modules/native": {
								version: "1.0.0",
								optionalDependencies: { variant: "1.0.0" },
							},
							"node_modules/helper": { version: "1.0.0" },
							"node_modules/variant": {
								version: "1.0.0",
								os: ["darwin"],
								dependencies: { helper: range },
							},
							"node_modules/variant/node_modules/helper": {
								version: "2.0.0",
							},
						},
					}),
				);
				const graph = await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["native", "helper"]),
					{
						resolve: () => {
							throw new Error("must use the exact lock graph");
						},
					},
				);
				expect(
					graph.find(
						({ location }) =>
							location ===
							"node_modules/variant/node_modules/helper",
					),
				).toMatchObject({ version: "2.0.0", optional: true });
				expect(
					graph.find(
						({ location }) => location === "node_modules/helper",
					),
				).toMatchObject({ version: "1.0.0" });
				expect(
					graph.find(({ name }) => name === "variant"),
				).toMatchObject({ optional: true, os: ["darwin"] });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ hoisted: "registry", installed: "directory" },
		{ hoisted: "local", installed: "directory" },
		{ hoisted: "local", installed: "link" },
	] as const)(
		"uses the nested lock pin when the installed candidate misses an optional edge (hoisted $hoisted $installed)",
		async ({ hoisted, installed }) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-optional-pin-"),
			);
			try {
				for (const [name, manifest] of [
					[
						"carrier",
						{
							name: "carrier",
							version: "1.0.0",
							optionalDependencies: { leaf: "2.0.0" },
						},
					],
					["leaf", { name: "leaf", version: "1.0.0" }],
				] as const) {
					const directory =
						name === "leaf" && installed === "link"
							? join(root, "packages/leaf")
							: join(root, "node_modules", name);
					await mkdir(directory, { recursive: true });
					await writeFile(
						join(directory, "package.json"),
						JSON.stringify(manifest),
					);
				}
				if (installed === "link")
					await symlink(
						join(root, "packages/leaf"),
						join(root, "node_modules/leaf"),
						"dir",
					);
				// An unrelated hoisted development copy.
				const hoistedLeaf =
					hoisted === "registry"
						? {
								"node_modules/leaf": {
									version: "1.0.0",
									dev: true,
								},
							}
						: installed === "link"
							? {
									"node_modules/leaf": {
										resolved: "packages/leaf",
										link: true,
										dev: true,
									},
									"packages/leaf": {
										name: "leaf",
										version: "1.0.0",
										dev: true,
									},
								}
							: {
									"node_modules/leaf": {
										version: "1.0.0",
										resolved: "file:leaf-1.0.0.tgz",
										dev: true,
									},
								};
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						packages: {
							"node_modules/carrier": {
								version: "1.0.0",
								optionalDependencies: { leaf: "2.0.0" },
							},
							...hoistedLeaf,
							// npm skipped this platform-specific copy on this host.
							"node_modules/carrier/node_modules/leaf": {
								version: "2.0.0",
								optional: true,
								os: ["darwin"],
							},
						},
					}),
				);
				const graph = await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					{
						resolve: () => {
							throw new Error("must use the nested lock pin");
						},
					},
					false,
				);
				expect(
					graph.find(
						({ location }) =>
							location ===
							"node_modules/carrier/node_modules/leaf",
					),
				).toMatchObject({ version: "2.0.0", optional: true });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each(["link", "tarball"] as const)(
		"rejects a compatible local %s candidate for an optional edge without includeLocal",
		async (installed) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-optional-local-"),
			);
			try {
				const leaf =
					installed === "link"
						? join(root, "packages/leaf")
						: join(root, "node_modules/leaf");
				for (const [directory, manifest] of [
					[
						join(root, "node_modules/carrier"),
						{
							name: "carrier",
							version: "1.0.0",
							optionalDependencies: { leaf: "^1.0.0" },
						},
					],
					[leaf, { name: "leaf", version: "1.0.0" }],
				] as const) {
					await mkdir(directory, { recursive: true });
					await writeFile(
						join(directory, "package.json"),
						JSON.stringify(manifest),
					);
				}
				if (installed === "link")
					await symlink(
						leaf,
						join(root, "node_modules/leaf"),
						"dir",
					);
				await writeFile(
					join(root, "package-lock.json"),
					JSON.stringify({
						packages: {
							"node_modules/carrier": {
								version: "1.0.0",
								optionalDependencies: { leaf: "^1.0.0" },
							},
							...(installed === "link"
								? {
										"node_modules/leaf": {
											resolved: "packages/leaf",
											link: true,
										},
										"packages/leaf": {
											name: "leaf",
											version: "1.0.0",
										},
									}
								: {
										"node_modules/leaf": {
											version: "1.0.0",
											resolved: "file:leaf-1.0.0.tgz",
										},
									}),
						},
					}),
				);
				await expect(
					resolvePinnedRuntimeDependencies(
						pathToFileURL(`${root}/`),
						new Set(["carrier"]),
						{
							resolve: () => {
								throw new Error("must not reselect leaf");
							},
						},
						false,
					),
				).rejects.toThrow(/local runtime package "leaf"/i);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ index: true, rejected: true },
		{ index: false, rejected: false },
	])(
		"does not skip a nearer binding without a manifest (index: $index)",
		async ({ index, rejected }) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-manifestless-"),
			);
			try {
				const app = join(root, "app");
				await mkdir(join(app, "node_modules/leaf"), {
					recursive: true,
				});
				await writeFile(
					join(app, "package.json"),
					'{"name":"app"}',
				);
				if (index)
					await writeFile(
						join(app, "node_modules/leaf/index.js"),
						"module.exports = 'nearer';",
					);
				await mkdir(join(root, "node_modules/leaf"), {
					recursive: true,
				});
				await writeFile(
					join(root, "node_modules/leaf/package.json"),
					'{"name":"leaf","version":"1.0.0"}',
				);
				const planning = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${app}/`),
					new Set(["leaf"]),
					{
						resolve: () => Promise.resolve({ version: "1.0.0" }),
					},
				);
				if (rejected)
					await expect(planning).rejects.toThrow(
						/no package\.json/,
					);
				else await expect(planning).resolves.toBeDefined();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ imported: false, rejected: false },
		{ imported: true, rejected: true },
	])(
		"defers a manifestless development binding until the runtime needs it (imported: $imported)",
		async ({ imported, rejected }) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-manifestless-dev-"),
			);
			try {
				await writeFile(
					join(root, "package.json"),
					JSON.stringify({
						name: "app",
						dependencies: { renderer: "^1.0.0" },
						devDependencies: { tool: "^1.0.0" },
					}),
				);
				await mkdir(join(root, "node_modules/renderer"), {
					recursive: true,
				});
				await writeFile(
					join(root, "node_modules/renderer/package.json"),
					'{"name":"renderer","version":"1.0.0"}',
				);
				await mkdir(join(root, "node_modules/tool"), {
					recursive: true,
				});
				await writeFile(
					join(root, "node_modules/tool/index.js"),
					"module.exports = 'tool';",
				);
				const planning = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(
						imported ? ["renderer", "tool"] : ["renderer"],
					),
					{
						resolve: () => Promise.resolve({ version: "1.0.0" }),
					},
				);
				if (rejected)
					await expect(planning).rejects.toThrow(
						/"tool" .*no package\.json/,
					);
				else
					expect(
						(await planning).map(({ name }) => name),
					).toEqual(["renderer"]);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("skips an incompatible local lock entry before the local-source gate", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "yandex-local-lock-"),
		);
		try {
			for (const [name, version] of [
				["native", "1.0.0"],
				["leaf", "1.0.0"],
			] as const) {
				await mkdir(join(root, "node_modules", name), {
					recursive: true,
				});
				await writeFile(
					join(root, "node_modules", name, "package.json"),
					JSON.stringify({
						name,
						version,
						...(name === "native"
							? { optionalDependencies: { variant: "1.0.0" } }
							: {}),
					}),
				);
			}
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					packages: {
						"node_modules/native": {
							version: "1.0.0",
							optionalDependencies: { variant: "1.0.0" },
						},
						// An unrelated hoisted local package that does not satisfy ^2.
						"node_modules/leaf": {
							version: "1.0.0",
							resolved: "file:../leaf",
						},
						"node_modules/variant": {
							version: "1.0.0",
							os: ["darwin"],
							optional: true,
							optionalDependencies: { leaf: "^2" },
						},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["native"]),
				{
					resolve: (name, range) =>
						Promise.resolve(
							name === "leaf" && range === "^2"
								? { version: "2.0.0" }
								: { version: "0.0.0" },
						),
				},
				false,
			);
			expect(
				graph.find(({ name }) => name === "leaf"),
			).toMatchObject({ version: "2.0.0", optional: true });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([true, false])(
		"terminates symlink cycles without banning reusable ancestors (conflicting=%s)",
		async (conflicting) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-cycle-"),
			);
			const edges: [string, string][] = conflicting
				? [
						["a1", "b1"],
						["b1", "a2"],
						["a2", "b2"],
						["b2", "a1"],
					]
				: [
						["a1", "b1"],
						["b1", "a1"],
					];
			try {
				for (const [id, child] of edges) {
					const directory = join(root, "installed", id);
					await mkdir(join(directory, "node_modules"), {
						recursive: true,
					});
					await writeFile(
						join(directory, "package.json"),
						JSON.stringify({
							name: id[0],
							version: `${id[1]}.0.0`,
							dependencies: { [child[0]!]: `${child[1]}.0.0` },
						}),
					);
				}
				for (const [id, child] of edges)
					await symlink(
						join(root, "installed", child),
						join(
							root,
							"installed",
							id,
							"node_modules",
							child[0]!,
						),
						"dir",
					);
				await mkdir(join(root, "node_modules"));
				await symlink(
					join(root, "installed/a1"),
					join(root, "node_modules/a"),
					"dir",
				);
				const { stdout } = await promisify(execFile)(
					process.execPath,
					[
						"--experimental-strip-types",
						"--max-old-space-size=128",
						"--input-type=module",
						"-e",
						`
import {resolvePinnedRuntimeDependencies} from ${JSON.stringify(pathToFileURL(resolve("packages/adapter/src/conditional/FunctionArtifact/Dependency/index.ts")).href)};
try {
 const graph = await resolvePinnedRuntimeDependencies(new URL(${JSON.stringify(pathToFileURL(`${root}/`).href)}), new Set(['a']), {resolve: () => Promise.resolve({})}, true);
 console.log(graph.map(({name, version}) => name+'@'+version).join(','));
} catch (error) {console.log(error.message);}
`,
					],
					{
						timeout: 2000,
						killSignal: "SIGKILL",
						maxBuffer: 50_000,
					},
				);
				if (conflicting)
					expect(stdout).toMatch(/cannot preserve.*cycle/i);
				else expect(stdout.trim()).toBe("a@1.0.0,b@1.0.0");
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([true, false])(
		"does not invent an absent required dependency (peer=%s)",
		async (peer) => {
			const root = await mkdtemp(
				join(tmpdir(), "yandex-missing-required-"),
			);
			try {
				await mkdir(join(root, "node_modules/plugin"), {
					recursive: true,
				});
				await writeFile(
					join(root, "node_modules/plugin/package.json"),
					JSON.stringify({
						name: "plugin",
						version: "1.0.0",
						[peer ? "peerDependencies" : "dependencies"]: {
							missing: "^1.0.0",
						},
					}),
				);
				await expect(
					resolvePinnedRuntimeDependencies(
						pathToFileURL(`${root}/`),
						new Set(["plugin"]),
						{
							resolve: (name) => {
								if (name !== "plugin")
									throw new Error(
										"must not select an absent required package from the registry",
									);
								return Promise.resolve({});
							},
						},
					),
				).rejects.toThrow(
					peer
						? /required runtime peer "missing"/
						: /runtime package "missing"/,
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("locates import-only and subpath-only installed packages without executing them", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "yandex-exports-"),
		);
		try {
			for (const exports of [
				{ ".": { import: "./index.js" } },
				{ "./feature": "./index.js" },
			]) {
				await mkdir(join(root, "node_modules/hidden"), {
					recursive: true,
				});
				await writeFile(
					join(root, "node_modules/hidden/package.json"),
					JSON.stringify({
						name: "hidden",
						version: "1.0.0",
						exports,
					}),
				);
				await writeFile(
					join(root, "node_modules/hidden/index.js"),
					"throw new Error('must not execute');",
				);
				const graph = await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["hidden"]),
					{ resolve: () => Promise.resolve({}) },
				);
				expect(graph).toMatchObject([
					{ name: "hidden", version: "1.0.0" },
				]);
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		// Node 22.12 tries index.js, never a bare index.
		{
			request: "./feature",
			folder: ["index", "index.js"],
			loaded: "feature/index.js",
		},
		// The file comes before the folder, which a trailing slash names.
		{
			request: "./feature",
			folder: ["index.js", "../feature.js"],
			loaded: "feature.js",
		},
		{
			request: "./feature/",
			folder: ["index.js", "../feature.js"],
			loaded: "feature/index.js",
		},
		{
			request: "./feature/.",
			folder: ["index.js", "../feature.js"],
			loaded: "feature/index.js",
		},
		{
			request: "./feature",
			folder: ["index"],
			loaded: undefined,
		},
		{
			request: "./feature",
			folder: ["index", "main.js"],
			main: "./main",
			loaded: "feature/main.js",
		},
	])(
		"follows Node's require for $request with $folder",
		async ({ request, folder, loaded, ...row }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-relative-folder-")),
			);
			try {
				const local = join(root, "node_modules/local");
				await writeManifests(root, {
					"node_modules/local": {
						name: "local",
						version: "1.0.0",
						main: "index.cjs",
					},
				});
				await mkdir(join(local, "feature"));
				await writeFile(
					join(local, "index.cjs"),
					`require(${JSON.stringify(request)});`,
				);
				for (const file of folder)
					await writeFile(join(local, "feature", file), "");
				if ("main" in row)
					await writeFile(
						join(local, "feature/package.json"),
						JSON.stringify({ main: row.main }),
					);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[{ path: "index.cjs", contents: "require('local');" }],
					pathToFileURL(`${output}/`),
				);
				expect(
					[...trace.files]
						.map((file) =>
							relative(local, file).replaceAll("\\", "/"),
						)
						.filter((file) => file.startsWith("feature"))
						.sort(),
				).toEqual(
					[
						...(loaded ? [loaded] : []),
						...("main" in row ? ["feature/package.json"] : []),
					].sort(),
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		// shared@2 has no feature.cjs, so Node's require goes on to shared@1.
		{ nested: {}, accepted: true },
		// The build's own lookup never passed this copy, but the artifact's would.
		{ nested: undefined, accepted: false },
	])(
		"accepts a farther copy that require reaches past a nearer one (nearer installed: $accepted)",
		async ({ nested, accepted }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-passed-copy-")),
			);
			try {
				const source = join(root, "packages/widget");
				const nearer = join(source, "node_modules/shared");
				const elsewhere = join(root, "elsewhere/shared");
				await writeManifests(root, {
					"packages/widget": {
						name: "widget",
						version: "1.0.0",
						main: "index.cjs",
						dependencies: { shared: "2.0.0" },
					},
					"node_modules/shared": {
						name: "shared",
						version: "1.0.0",
					},
					[nested
						? "packages/widget/node_modules/shared"
						: "elsewhere/shared"]: {
						name: "shared",
						version: "2.0.0",
					},
				});
				await writeFile(
					join(source, "index.cjs"),
					"require('shared/feature.cjs');",
				);
				await writeFile(
					join(root, "node_modules/shared/feature.cjs"),
					"",
				);
				await symlink(
					source,
					join(root, "node_modules/widget"),
					"dir",
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "index.cjs",
							contents: "require('widget');",
						},
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(
					join(root, "node_modules/shared/feature.cjs"),
				);
				const planning = planLocalArchives(
					[
						{
							name: "shared",
							version: "1.0.0",
							location: "node_modules/shared",
							installedDirectory: join(
								root,
								"node_modules/shared",
							),
						},
						{
							name: "shared",
							version: "2.0.0",
							location:
								"node_modules/widget/node_modules/shared",
							installedDirectory: nested ? nearer : elsewhere,
						},
						{
							name: "widget",
							version: "1.0.0",
							location: "node_modules/widget",
							localDirectory: source,
						},
					],
					trace,
				);
				if (accepted)
					await expect(planning).resolves.toBeDefined();
				else
					await expect(planning).rejects.toThrow(
						/where that import cannot reach it/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ nearer: true, binding: null },
		{ nearer: false, binding: "" },
	])(
		"compares an imports-map package target with a bare import's copy (nearer copy: $nearer)",
		async ({ nearer, binding }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-mapped-copy-")),
			);
			try {
				await writeManifests(root, {
					"": { name: "app", dependencies: { plugin: "1.0.0" } },
					"node_modules/plugin": {
						name: "plugin",
						version: "1.0.0",
					},
					...(nearer
						? {
								"server/routes/node_modules/plugin": {
									name: "plugin",
									version: "2.0.0",
								},
							}
						: {}),
				});
				for (const folder of [
					"node_modules/plugin",
					...(nearer
						? ["server/routes/node_modules/plugin"]
						: []),
				])
					await writeFile(join(root, folder, "index.js"), "");
				await mkdir(join(root, "server"), { recursive: true });
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "package.json",
							contents: JSON.stringify({
								type: "module",
								imports: { "#plugin": "plugin" },
							}),
						},
						{
							path: "routes/page.mjs",
							contents: "import 'plugin'; import '#plugin';",
						},
					],
					pathToFileURL(`${join(root, "server")}/`),
				);
				expect(trace.packages).toEqual(new Set(["plugin"]));
				expect(trace.bindings.get("plugin")).toBe(
					binding === null ? null : root,
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("takes a skipped variant's own pins from the installation that locked its owner", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-shared-store-pins-"),
			),
		);
		try {
			const links = join(root, "store/v10/links/@");
			await writeManifests(root, {
				app: { name: "app", dependencies: { near: "1.0.0" } },
			});
			// Both installations link their packages from one global virtual
			// store and skipped native, each with its own helper.
			for (const [project, owner, helper] of [
				["app", "near", "1.1.0"],
				["", "far", "1.2.0"],
			] as const) {
				const installed = join(
					links,
					`${owner}/1.0.0/${owner}hash/node_modules/${owner}`,
				);
				await mkdir(installed, { recursive: true });
				await writeFile(
					join(installed, "package.json"),
					JSON.stringify({
						name: owner,
						version: "1.0.0",
						dependencies: { [`${owner}-child`]: "1.0.0" },
					}),
				);
				// A package found inside the store belongs to either one.
				const child = join(
					links,
					`${owner}-child/1.0.0/hash/node_modules/${owner}-child`,
				);
				await mkdir(child, { recursive: true });
				await writeFile(
					join(child, "package.json"),
					JSON.stringify({
						name: `${owner}-child`,
						version: "1.0.0",
						optionalDependencies: { native: "^1.0.0" },
					}),
				);
				await symlink(
					child,
					join(dirname(installed), `${owner}-child`),
					"dir",
				);
				const modules = join(root, project, "node_modules");
				await mkdir(join(modules, ".pnpm"), { recursive: true });
				await symlink(installed, join(modules, owner), "dir");
				await writeFile(
					join(modules, ".modules.yaml"),
					JSON.stringify({
						nodeLinker: "isolated",
						virtualStoreDir: relative(
							modules,
							join(root, "store/v10/links"),
						),
						virtualStoreDirMaxLength: 120,
					}),
				);
				await writeFile(
					join(modules, ".pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						importers: {
							".": {
								dependencies: {
									[owner]: {
										specifier: "1.0.0",
										version: "1.0.0",
									},
								},
							},
						},
						packages: {
							[`${owner}@1.0.0`]: { resolution: {} },
							[`${owner}-child@1.0.0`]: { resolution: {} },
							"native@1.0.0": { resolution: {} },
							[`helper@${helper}`]: { resolution: {} },
						},
						snapshots: {
							[`${owner}@1.0.0`]: {
								dependencies: { [`${owner}-child`]: "1.0.0" },
							},
							[`${owner}-child@1.0.0`]: {
								optionalDependencies: { native: "1.0.0" },
							},
							"native@1.0.0": { dependencies: { helper } },
							[`helper@${helper}`]: {},
						},
					}),
				);
			}
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/app/`),
				new Set(["near", "far"]),
				{
					resolve: (name, version) =>
						Promise.resolve({
							name,
							version,
							...(name === "native"
								? { dependencies: { helper: "^1.0.0" } }
								: {}),
						}),
				},
			);
			expect(
				graph
					.filter(({ name }) => name === "helper")
					.map(({ version }) => version)
					.sort(),
			).toEqual(["1.1.0", "1.2.0"]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("ignores an old npm lock row for another package in an alias's slot", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-lock-slot-name-")),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: { leaf: "npm:other@1.0.0" },
				},
				"node_modules/leaf": { name: "other", version: "1.0.0" },
			});
			// npm omits a row's name where it is the slot's own: this one is
			// for leaf, whose archive is gone.
			await writeFile(
				join(root, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { name: "app" },
						"node_modules/leaf": {
							version: "1.0.0",
							resolved: "file:old.tgz",
						},
					},
				}),
			);
			const [leaf] = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["leaf"]),
				registryStub(),
			);
			expect(leaf).toMatchObject({
				location: "node_modules/leaf",
				version: "1.0.0",
			});
			expect(leaf).not.toHaveProperty("localDirectory");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.skipIf(windows).each([
		{ path: "package-lock.json", used: "leaf", fails: false },
		// The manifest of a development package the artifact does not use.
		{
			path: "node_modules/tool/package.json",
			used: "leaf",
			fails: false,
		},
		{
			path: "node_modules/tool/package.json",
			used: "tool",
			fails: true,
		},
		// The unused package's catalog: request reads the workspace file.
		{
			path: "pnpm-workspace.yaml",
			used: "leaf",
			fails: false,
			tool: { devDependencies: { other: "catalog:" } },
		},
	])(
		"does not wait on a pipe at $path when planning $used",
		async ({ path, used, fails, ...row }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-planner-pipe-")),
			);
			try {
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { leaf: "1.0.0" },
						devDependencies: { tool: "1.0.0" },
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await mkdir(join(root, "node_modules/tool"));
				if ("tool" in row)
					await writeFile(
						join(root, "node_modules/tool/package.json"),
						JSON.stringify({
							name: "tool",
							version: "1.0.0",
							dependencies: row.tool!.devDependencies,
						}),
					);
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"leaf@1.0.0": ["node_modules/leaf"],
						},
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: { "leaf@1.0.0": { resolution: {} } },
						snapshots: { "leaf@1.0.0": {} },
					}),
				);
				const pipe = join(root, path);
				// A pipe with no writer.
				await promisify(execFile)("mkfifo", [pipe]);
				const planning = withoutWaitingOn(pipe, () =>
					resolvePinnedRuntimeDependencies(
						pathToFileURL(`${root}/`),
						new Set([used]),
						registryStub(),
					),
				);
				if (fails)
					await expect(planning).rejects.toThrow(
						/Cannot read dependency metadata/,
					);
				else
					await expect(planning).resolves.toMatchObject([
						{ name: "leaf", version: "1.0.0" },
					]);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it.each([
		{ request: "dep/feature", loaded: "feature.js" },
		{ request: "dep/feature/", loaded: "feature/index.js" },
		{ request: "dep/feature/.", loaded: "feature/index.js" },
		{
			request: "dep/feature/sub/..",
			loaded: "feature/index.js",
		},
	])(
		"follows Node's require for the package path $request",
		async ({ request, loaded }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-package-folder-")),
			);
			try {
				const dep = join(root, "node_modules/dep");
				await writeManifests(root, {
					"node_modules/dep": { name: "dep", version: "1.0.0" },
				});
				await mkdir(join(dep, "feature/sub"), {
					recursive: true,
				});
				await writeFile(join(dep, "feature.js"), "");
				await writeFile(join(dep, "feature/index.js"), "");
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "index.cjs",
							contents: `require(${JSON.stringify(request)});`,
						},
					],
					pathToFileURL(`${output}/`),
				);
				expect(
					[...trace.files].filter((file) =>
						file.endsWith(".js"),
					),
				).toEqual([join(dep, loaded)]);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(windows).each([
		// A package's own manifest, and one that a "#" specifier looks for.
		{
			pipe: "node_modules/dep/package.json",
			code: "require('dep');",
		},
		{
			pipe: "node_modules/dep/package.json",
			code: "require('dep/sub.js');",
		},
		{ pipe: "server/package.json", code: "require('#dep');" },
	])(
		"does not wait on a pipe at $pipe when tracing $code",
		async ({ pipe, code }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-trace-pipe-")),
			);
			try {
				const dep = join(root, "node_modules/dep");
				await mkdir(dep, { recursive: true });
				await writeFile(join(dep, "index.js"), "");
				await writeFile(join(dep, "sub.js"), "");
				await mkdir(join(root, "server"));
				// A pipe with no writer.
				await promisify(execFile)("mkfifo", [join(root, pipe)]);
				const trace = await withoutWaitingOn(
					join(root, pipe),
					() =>
						traceRuntimeDependencies(
							[{ path: "index.cjs", contents: code }],
							pathToFileURL(`${join(root, "server")}/`),
						),
				);
				expect(trace.packages).toEqual(
					new Set(code.includes("#") ? [] : ["dep"]),
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it("pins the copy beside the only server file that imports it", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-nested-importer-")),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { plugin: "1.0.0" } },
				"node_modules/plugin": {
					name: "plugin",
					version: "1.0.0",
				},
				"server/routes/node_modules/plugin": {
					name: "plugin",
					version: "2.0.0",
				},
			});
			for (const folder of ["", "server/routes"])
				await writeFile(
					join(root, folder, "node_modules/plugin/index.js"),
					"",
				);
			const trace = await traceRuntimeDependencies(
				[
					{
						path: "routes/page.mjs",
						contents: "import 'plugin';",
					},
				],
				pathToFileURL(`${join(root, "server")}/`),
			);
			expect(
				await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(trace.packages),
					registryStub(),
					false,
					trace.bindings,
				),
			).toMatchObject([
				{
					name: "plugin",
					version: "2.0.0",
					location: "node_modules/plugin",
				},
			]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		// Declarations that the call does not reach add no lookup base.
		{
			unused:
				"function unused() { const load = OTHER; return load; }",
			conflict: false,
		},
		{ unused: "{ const load = OTHER; }", conflict: false },
		{
			unused: "for (const load = OTHER; ;) break;",
			conflict: false,
		},
		{
			unused: "(() => { if (true) { var load = OTHER; } });",
			conflict: false,
		},
		{
			unused: "class A { static { const load = OTHER; } }",
			conflict: false,
		},
		// A parameter or another value is no createRequire binding.
		{
			unused: "(load) => load('plugin');",
			conflict: false,
		},
		// An object's own createRequire method is not Node's factory.
		{
			unused:
				"const local = { createRequire: () => () => {} }; const other = local.createRequire(new URL('../nested/', import.meta.url)); other('plugin');",
			conflict: false,
		},
		// Separate calls use separate bindings.
		{
			unused: "{ const load = OTHER; load('plugin'); }",
			conflict: true,
		},
		{
			unused:
				"const near = OTHER; function used() { near('plugin'); }",
			conflict: true,
		},
	])(
		"looks a createRequire call up from its own binding: $unused",
		async ({ unused, conflict }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-create-require-scope-"),
				),
			);
			try {
				await writeManifests(root, {
					"node_modules/plugin": {
						name: "plugin",
						version: "1.0.0",
					},
					"nested/node_modules/plugin": {
						name: "plugin",
						version: "2.0.0",
					},
				});
				for (const folder of ["", "nested"])
					await writeFile(
						join(root, folder, "node_modules/plugin/index.js"),
						"",
					);
				const output = join(root, "server");
				await mkdir(output);
				const other = `createRequire(new URL("../nested/", import.meta.url))`;
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "index.mjs",
							contents: [
								"import { createRequire } from 'node:module';",
								"const load = createRequire(import.meta.url);",
								"load('plugin');",
								unused.replace("OTHER", other),
							].join("\n"),
						},
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.bindings).toEqual(
					new Map([["plugin", conflict ? null : root]]),
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		// pnpm skipped native@1.2.0 here; the lookup reaches the app's copy.
		{ range: "^1.0.0", version: "1.2.0" },
		// The owner no longer accepts the locked version.
		{ range: "1.0.0", version: "1.0.0" },
	])(
		"keeps pnpm's skipped variant beside another version at the root ($range)",
		async ({ range, version }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-inherited-variant-"),
				),
			);
			try {
				const store = "node_modules/.pnpm";
				const carrier = `${store}/carrier@1.0.0/node_modules/carrier`;
				const native = `${store}/native@1.0.0/node_modules/native`;
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0", native: "1.0.0" },
					},
					[carrier]: {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: { native: range },
					},
					[native]: { name: "native", version: "1.0.0" },
				});
				for (const [name, folder] of [
					["carrier", carrier],
					["native", native],
				] as const)
					await symlink(
						join(root, folder),
						join(root, "node_modules", name),
						"dir",
					);
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "isolated",
						virtualStoreDir: ".pnpm",
						skipped: ["native@1.2.0"],
					}),
				);
				await writeFile(
					join(root, store, "lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							"carrier@1.0.0": { resolution: {} },
							"native@1.0.0": { resolution: {} },
							"native@1.2.0": { resolution: {}, os: ["darwin"] },
						},
						snapshots: {
							"carrier@1.0.0": {
								optionalDependencies: { native: "1.2.0" },
							},
							"native@1.0.0": {},
							"native@1.2.0": { optional: true },
						},
					}),
				);
				const graph = await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier", "native"]),
					registryStub(),
				);
				expect(
					graph.find(({ name }) => name === "carrier"),
				).toMatchObject({
					optionalDependencies: { native: version },
				});
				expect(
					graph.find(
						({ location }) => location === "node_modules/native",
					),
				).toMatchObject({ version: "1.0.0" });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("takes a skipped variant's peer from pnpm's lockfile", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-skipped-peer-")),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { native: "^1.0.0" },
				},
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
					},
				}),
			);
			const native = "native@1.2.0(host@1.1.0)";
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@1.0.0": { resolution: {} },
						"native@1.2.0": { resolution: {} },
						"host@1.1.0": { resolution: {} },
					},
					snapshots: {
						"carrier@1.0.0": {
							optionalDependencies: {
								native: "1.2.0(host@1.1.0)",
							},
						},
						[native]: { dependencies: { host: "1.1.0" } },
						"host@1.1.0": {},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				{
					// The registry has newer releases than pnpm locked.
					resolve: (name, requested) =>
						Promise.resolve({
							name,
							version: /^\d/.test(requested)
								? requested
								: "1.9.0",
							...(name === "native"
								? { peerDependencies: { host: "^1.0.0" } }
								: {}),
						}),
				},
			);
			expect(
				graph.find(({ name }) => name === "host"),
			).toMatchObject({ version: "1.1.0" });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ nested: true, recorded: false, accepted: true },
		{ nested: false, recorded: true, accepted: true },
		// Nothing shows that the farther copy came from the owner's archive.
		{ nested: false, recorded: false, accepted: false },
		// The application's own override asks for the copy at its root.
		{
			nested: false,
			recorded: false,
			override: "file:vendor/leaf.tgz",
			accepted: true,
		},
		{
			nested: false,
			recorded: false,
			override: "github:owner/leaf#main",
			accepted: true,
		},
	])(
		"needs evidence for a required local child in a farther folder (nested: $nested, recorded: $recorded, override: $override)",
		async ({ nested, recorded, override, accepted }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-inherited-local-child-"),
				),
			);
			try {
				// The archive that carrier names is gone.
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: {
							carrier: "1.0.0",
							...(override ? {} : { leaf: "1.0.0" }),
						},
						...(override
							? { overrides: { leaf: override } }
							: {}),
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						dependencies: {
							leaf: override
								? "^1.0.0"
								: "file:../vendor/leaf.tgz",
						},
					},
					[nested
						? "node_modules/carrier/node_modules/leaf"
						: "node_modules/leaf"]: {
						name: "leaf",
						version: "1.0.0",
					},
				});
				if (recorded)
					await writeFile(
						join(root, "package-lock.json"),
						JSON.stringify({
							lockfileVersion: 3,
							packages: {
								"": { name: "app" },
								"node_modules/carrier": { version: "1.0.0" },
								"node_modules/leaf": {
									version: "1.0.0",
									resolved: "file:node_modules/vendor/leaf.tgz",
								},
							},
						}),
					);
				const planning = resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				if (accepted)
					expect(
						(await planning).find(({ name }) => name === "leaf"),
					).toHaveProperty("localDirectory");
				else
					await expect(planning).rejects.toThrow(
						/cannot resolve the runtime package "leaf"/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ request: "../helper", location: "node_modules/helper" },
		{
			request: "../helper/parts",
			location: "node_modules/helper",
		},
		// The artifact places helper elsewhere, so the path misses it.
		{
			request: "../helper",
			location: "node_modules/other/node_modules/helper",
		},
	])(
		"checks $request through the main of the package at $location",
		async ({ request, location }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-sibling-main-")),
			);
			try {
				const widget = join(root, "node_modules/widget");
				const helper = join(root, "node_modules/helper");
				await writeManifests(root, {
					"node_modules/widget": {
						name: "widget",
						version: "1.0.0",
						main: "index.cjs",
					},
					"node_modules/helper": {
						name: "helper",
						version: "1.0.0",
						main: "start.cjs",
					},
					"node_modules/helper/parts": { main: "lib/part.cjs" },
				});
				await writeFile(
					join(widget, "index.cjs"),
					`require(${JSON.stringify(request)});`,
				);
				await writeFile(join(helper, "start.cjs"), "");
				await mkdir(join(helper, "parts/lib"));
				await writeFile(join(helper, "parts/lib/part.cjs"), "");
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "index.cjs",
							contents: "require('widget');",
						},
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(
					join(
						helper,
						request.endsWith("parts")
							? "parts/lib/part.cjs"
							: "start.cjs",
					),
				);
				const planning = planLocalArchives(
					[
						{
							name: "widget",
							version: "1.0.0",
							location: "node_modules/widget",
							localDirectory: widget,
						},
						{
							name: "helper",
							version: "1.0.0",
							location,
							installedDirectory: helper,
						},
					],
					trace,
				);
				if (location === "node_modules/helper")
					await expect(planning).resolves.toBeDefined();
				else
					await expect(planning).rejects.toThrow(
						/where that load cannot reach it/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		// Node 22.12 (probe) rejects each of these before it loads a file.
		{
			code: "import('dep').catch(() => {});",
			exports: { ".": "./entry.mjs", default: "./fallback.mjs" },
			loaded: false,
		},
		{
			code: "import('./local/index.mjs');",
			inner: "import('.').catch(() => {});",
			loaded: false,
		},
		{
			code: "import('./local/index.mjs');",
			inner: "import('..').catch(() => {});",
			loaded: false,
		},
		// These maps are valid.
		{
			code: "import('dep').catch(() => {});",
			exports: {
				".": "./entry.mjs",
				"./other": "./fallback.mjs",
			},
			loaded: true,
		},
		{
			code: "import('dep').catch(() => {});",
			exports: {
				import: "./entry.mjs",
				default: "./fallback.mjs",
			},
			loaded: true,
		},
	])(
		"follows Node's import for $code with $exports $inner",
		async ({ code, loaded, ...row }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-import-rejects-")),
			);
			try {
				const dep = join(root, "node_modules/dep");
				await writeManifests(root, {
					"node_modules/dep": {
						name: "dep",
						version: "1.0.0",
						...("exports" in row
							? { exports: row.exports }
							: {}),
					},
				});
				await writeFile(join(dep, "entry.mjs"), "");
				await writeFile(join(dep, "fallback.mjs"), "");
				const output = join(root, "server");
				await mkdir(output);
				const outside = join(root, "node_modules/outer");
				await mkdir(join(outside, "local"), { recursive: true });
				// Files that a folder import would reach.
				await writeFile(join(outside, "index.js"), "");
				await writeFile(join(outside, "local/index.js"), "");
				if ("inner" in row)
					await writeFile(
						join(outside, "local/index.mjs"),
						row.inner!,
					);
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "index.mjs",
							contents:
								"inner" in row
									? "import 'outer/local/index.mjs';"
									: code,
						},
					],
					pathToFileURL(`${output}/`),
				);
				expect(
					[...trace.files].filter((file) =>
						/(?:entry|fallback)\.mjs$|index\.js$/.test(file),
					),
				).toEqual(loaded ? [join(dep, "entry.mjs")] : []);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("traces a planned file in place of a linked folder", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-planned-over-link-")),
		);
		try {
			await writeManifests(root, {
				"node_modules/dep": { name: "dep", version: "1.0.0" },
			});
			await writeFile(
				join(root, "node_modules/dep/index.js"),
				"require('../../server/config.json');",
			);
			const output = join(root, "server");
			await mkdir(output);
			await mkdir(join(root, "folder"));
			// Preparation replaces the link with the planned file.
			await symlink(
				join(root, "folder"),
				join(output, "config.json"),
				"dir",
			);
			const trace = await traceRuntimeDependencies(
				[
					{ path: "index.cjs", contents: "require('dep');" },
					{ path: "config.json", contents: "{}" },
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).toContain(join(output, "config.json"));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ base: "FIXED", request: "./helper.cjs", accepted: false },
		{
			base: "FIXED_URL",
			request: "./helper.cjs",
			accepted: false,
		},
		{ base: "FIXED", request: "leaf", accepted: false },
		// resolve drops the module's folder for the absolute path after it.
		{
			base: "require('node:path').resolve(__dirname, FIXED)",
			request: "./helper.cjs",
			accepted: false,
		},
		{
			base: "new URL(FIXED_URL, require('node:url').pathToFileURL(__filename))",
			request: "./helper.cjs",
			accepted: false,
		},
		{
			base: "require('node:path').resolve(__dirname, 'nested/anchor.cjs')",
			request: "./helper.cjs",
			accepted: true,
		},
		{
			base: "require('node:path').join(__dirname, 'nested/anchor.cjs')",
			request: "./helper.cjs",
			accepted: true,
		},
		{
			base: "require('node:path').join(__dirname, 'nested/anchor.cjs')",
			request: "leaf",
			accepted: true,
		},
	])(
		"checks a local package's createRequire($base)($request)",
		async ({ base, request, accepted }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-create-require-fixed-"),
				),
			);
			try {
				const widget = join(root, "node_modules/widget");
				const leaf = join(root, "node_modules/leaf");
				await writeManifests(root, {
					"node_modules/widget": {
						name: "widget",
						version: "1.0.0",
						main: "index.cjs",
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await writeFile(join(leaf, "index.js"), "");
				await mkdir(join(widget, "nested"));
				await writeFile(join(widget, "nested/helper.cjs"), "");
				const anchor = join(widget, "nested/anchor.cjs");
				const spelled = base
					.replace(
						"FIXED_URL",
						JSON.stringify(pathToFileURL(anchor).href),
					)
					.replace("FIXED", JSON.stringify(anchor));
				await writeFile(
					join(widget, "index.cjs"),
					[
						"const { createRequire } = require('node:module');",
						`const load = createRequire(${spelled});`,
						`load(${JSON.stringify(request)});`,
					].join("\n"),
				);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "index.cjs",
							contents: "require('widget');",
						},
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(
					request === "leaf"
						? join(leaf, "index.js")
						: join(widget, "nested/helper.cjs"),
				);
				const planning = planLocalArchives(
					[
						{
							name: "widget",
							version: "1.0.0",
							location: "node_modules/widget",
							localDirectory: widget,
						},
						{
							name: "leaf",
							version: "1.0.0",
							location: "node_modules/leaf",
							installedDirectory: leaf,
						},
					],
					trace,
				);
				if (accepted)
					await expect(planning).resolves.toBeDefined();
				else
					await expect(planning).rejects.toThrow(
						/absolute build path/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		// npm-package-arg ends a selector's name at its first later "@".
		{
			key: "leaf@file:vendor/leaf@old.tgz",
			name: "leaf",
			request: "file:vendor/leaf@old.tgz",
			replaced: true,
		},
		{
			key: "@scope/leaf@^1",
			name: "@scope/leaf",
			request: "^1.0.0",
			replaced: true,
		},
		{
			key: "@scope/leaf@^1",
			name: "@scope/leaf",
			request: "^3.0.0",
			replaced: false,
		},
		{
			key: "@scope/leaf",
			name: "@scope/leaf",
			request: "^3.0.0",
			replaced: true,
		},
		// npm-package-arg trims the qualifier, so " * " is "*", which matches a
		// Git request too.
		...["leaf@*", "leaf@ * "].map((key) => ({
			key,
			name: "leaf",
			request: "github:owner/leaf#main",
			replaced: true,
		})),
	])(
		"matches the npm override selector $key for $name@$request",
		({ key, name, request, replaced }) => {
			expect(
				new ApplicationOverrides({
					overrides: { [key]: "2.0.0" },
				} as ConstructorParameters<
					typeof ApplicationOverrides
				>[0]).forDependency(name, request).spec,
			).toBe(replaced ? "2.0.0" : request);
		},
	);

	it("names an override context apart from a nested one that a slash would spell alike", () => {
		const read = (overrides: Record<string, unknown>) =>
			new ApplicationOverrides({
				overrides,
			} as ConstructorParameters<
				typeof ApplicationOverrides
			>[0]);
		const direct = read({
			"parent@file:../vendor/child": { leaf: "1.0.0" },
		}).forDependency("parent", "file:../vendor/child").context;
		const nested = read({
			"parent@file:../vendor": { child: { leaf: "2.0.0" } },
		})
			.forDependency("parent", "file:../vendor")
			.context.forDependency("child", "1.0.0").context;
		expect(direct.forDependency("leaf", "*").spec).toBe("1.0.0");
		expect(nested.forDependency("leaf", "*").spec).toBe("2.0.0");
		// The caches key dependency contexts by this identity.
		expect(direct.identity).not.toBe(nested.identity);
	});

	it.each([
		{ first: "alpha", second: "beta", direct: false },
		{ first: "beta", second: "alpha", direct: false },
		// The application's own leaf cannot leave the root.
		{ first: "alpha", second: "beta", direct: true },
	])(
		"keeps $first's leaf private beside an optional peer that $second lacks (leaf at the root: $direct)",
		async ({ first, second, direct }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-absent-peer-hoist-"),
				),
			);
			try {
				// `first` sorts as alpha or beta; it holds a private leaf, while
				// the other's private consumer runs without one.
				await writeManifests(root, {
					"": { name: "app" },
					[`node_modules/${first}`]: {
						name: first,
						version: "1.0.0",
						dependencies: { leaf: "1.0.0" },
					},
					[direct
						? "node_modules/leaf"
						: `node_modules/${first}/node_modules/leaf`]: {
						name: "leaf",
						version: "1.0.0",
					},
					[`node_modules/${second}`]: {
						name: second,
						version: "1.0.0",
						dependencies: { consumer: "1.0.0" },
					},
					[`node_modules/${second}/node_modules/consumer`]: {
						name: "consumer",
						version: "1.0.0",
						peerDependencies: {
							leaf: direct ? "^2.0.0" : "^1.0.0",
						},
						peerDependenciesMeta: { leaf: { optional: true } },
					},
				});
				const planning = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set([
						"alpha",
						"beta",
						...(direct ? ["leaf"] : []),
					]),
					registryStub(),
				);
				if (direct)
					await expect(planning).rejects.toThrow(/"leaf"/);
				else
					expect(
						(await planning)
							.map(({ location }) => location)
							.filter((location) => location.endsWith("/leaf")),
					).toEqual([`node_modules/${first}/node_modules/leaf`]);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps an absent optional peer named constructor when its owner has other dependencies", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-absent-peer-constructor-"),
			),
		);
		try {
			await writeManifests(root, {
				"": { name: "app" },
				"node_modules/alpha": {
					name: "alpha",
					version: "1.0.0",
					dependencies: { constructor: "2.0.0" },
				},
				"node_modules/alpha/node_modules/constructor": {
					name: "constructor",
					version: "2.0.0",
				},
				"node_modules/beta": {
					name: "beta",
					version: "1.0.0",
					dependencies: { consumer: "1.0.0" },
				},
				// A dependencies object inherits a "constructor" member.
				"node_modules/beta/node_modules/consumer": {
					name: "consumer",
					version: "1.0.0",
					dependencies: { other: "1.0.0" },
					peerDependencies: { constructor: "^1.0.0" },
					peerDependenciesMeta: {
						constructor: { optional: true },
					},
				},
				"node_modules/beta/node_modules/other": {
					name: "other",
					version: "1.0.0",
				},
			});
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["alpha", "beta"]),
				registryStub(),
			);
			expect(
				graph
					.filter(({ name }) => name === "constructor")
					.map(({ location }) => location),
			).toEqual(["node_modules/alpha/node_modules/constructor"]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps a plugin and its peer private beside an optional peer that another package lacks", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-absent-peer-plugin-"),
			),
		);
		try {
			await writeManifests(root, {
				"": { name: "app" },
				"node_modules/alpha": {
					name: "alpha",
					version: "1.0.0",
					dependencies: { leaf: "1.0.0", plugin: "1.0.0" },
				},
				"node_modules/alpha/node_modules/leaf": {
					name: "leaf",
					version: "1.0.0",
				},
				"node_modules/alpha/node_modules/plugin": {
					name: "plugin",
					version: "1.0.0",
					peerDependencies: { leaf: "^1.0.0" },
				},
				"node_modules/beta": {
					name: "beta",
					version: "1.0.0",
					dependencies: { consumer: "1.0.0" },
				},
				"node_modules/beta/node_modules/consumer": {
					name: "consumer",
					version: "1.0.0",
					peerDependencies: { leaf: "^1.0.0" },
					peerDependenciesMeta: { leaf: { optional: true } },
				},
			});
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["alpha", "beta"]),
				registryStub(),
			);
			expect(
				graph
					.filter(({ name }) =>
						["leaf", "plugin"].includes(name),
					)
					.map(({ location }) => location)
					.sort(),
			).toEqual([
				"node_modules/alpha/node_modules/leaf",
				"node_modules/alpha/node_modules/plugin",
			]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		// native's own snapshot adds helper, beside the app's other version.
		{ declared: false },
		{ declared: true },
	])(
		"takes a skipped owner's dependency from pnpm's lockfile (declared: $declared)",
		async ({ declared }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-skipped-owner-"),
				),
			);
			try {
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0", helper: "1.9.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: { native: "^1.0.0" },
					},
					"node_modules/helper": {
						name: "helper",
						version: "1.9.0",
					},
				});
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"carrier@1.0.0": ["node_modules/carrier"],
							"helper@1.9.0": ["node_modules/helper"],
						},
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							"carrier@1.0.0": { resolution: {} },
							"native@1.0.0": { resolution: {} },
							"helper@1.2.0": { resolution: {} },
							"helper@1.9.0": { resolution: {} },
						},
						snapshots: {
							"carrier@1.0.0": {
								optionalDependencies: { native: "1.0.0" },
							},
							"native@1.0.0": {
								dependencies: { helper: "1.2.0" },
								optional: true,
							},
							"helper@1.2.0": { optional: true },
							"helper@1.9.0": {},
						},
					}),
				);
				const graph = await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier", "helper"]),
					{
						resolve: (name, version) =>
							Promise.resolve({
								name,
								version,
								...(name === "native" && declared
									? { dependencies: { helper: "^1.0.0" } }
									: {}),
							}),
					},
				);
				expect(
					graph.find(({ name }) => name === "native"),
				).toMatchObject({ dependencies: { helper: "1.2.0" } });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps the peers of pnpm's skipped variant beside npm's copy of the same version", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-npm-ancestor-")),
		);
		try {
			// npm installed native with peer 1 in the outer folder; the app's
			// pnpm locked it with peer 2 and skipped it.
			await writeManifests(root, {
				"": { name: "outer" },
				"node_modules/native": {
					name: "native",
					version: "1.0.0",
					peerDependencies: { peer: "*" },
				},
				"node_modules/peer": { name: "peer", version: "1.0.0" },
				app: { name: "app", dependencies: { carrier: "1.0.0" } },
				"app/node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { native: "^1.0.0" },
				},
			});
			await writeFile(
				join(root, "node_modules/.package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/native": { version: "1.0.0" },
						"node_modules/peer": { version: "1.0.0" },
					},
				}),
			);
			await mkdir(join(root, "app/node_modules/.pnpm"));
			await writeFile(
				join(root, "app/node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
					},
				}),
			);
			await writeFile(
				join(root, "app/node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@1.0.0": { resolution: {} },
						"native@1.0.0": { resolution: {} },
						"peer@2.0.0": { resolution: {} },
					},
					snapshots: {
						"carrier@1.0.0": {
							optionalDependencies: {
								native: "1.0.0(peer@2.0.0)",
							},
						},
						"native@1.0.0(peer@2.0.0)": {
							dependencies: { peer: "2.0.0" },
							optional: true,
						},
						"peer@2.0.0": { optional: true },
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/app/`),
				new Set(["carrier"]),
				{
					resolve: (name, version) =>
						Promise.resolve({
							name,
							version,
							...(name === "native"
								? { peerDependencies: { peer: "*" } }
								: {}),
						}),
				},
			);
			expect(
				graph.find(({ name }) => name === "peer"),
			).toMatchObject({ version: "2.0.0" });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ location: "node_modules/entry", accepted: true },
		// The artifact places entry where the loader's path misses it.
		{
			location: "node_modules/target/node_modules/entry",
			accepted: false,
		},
	])(
		"follows the main of a folder at $location to a third package",
		async ({ location, accepted }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-third-package-main-"),
				),
			);
			try {
				const folder = (name: string) =>
					join(root, "node_modules", name);
				await writeManifests(root, {
					"node_modules/loader": {
						name: "loader",
						version: "1.0.0",
						main: "index.cjs",
					},
					"node_modules/entry": {
						name: "entry",
						version: "1.0.0",
						main: "../target/index.cjs",
					},
					"node_modules/target": {
						name: "target",
						version: "1.0.0",
						main: "index.cjs",
					},
				});
				await writeFile(
					join(folder("loader"), "index.cjs"),
					"require('../entry');",
				);
				await writeFile(join(folder("target"), "index.cjs"), "");
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "index.cjs",
							contents: "require('loader');",
						},
					],
					pathToFileURL(`${output}/`),
				);
				expect(trace.files).toContain(
					join(folder("target"), "index.cjs"),
				);
				const planning = planLocalArchives(
					[
						{
							name: "loader",
							version: "1.0.0",
							location: "node_modules/loader",
							localDirectory: folder("loader"),
						},
						{
							name: "entry",
							version: "1.0.0",
							location,
							installedDirectory: folder("entry"),
						},
						{
							name: "target",
							version: "1.0.0",
							location: "node_modules/target",
							installedDirectory: folder("target"),
						},
					],
					trace,
				);
				if (accepted)
					await expect(planning).resolves.toBeDefined();
				else
					await expect(planning).rejects.toThrow(
						/cannot reach it/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("plans a dependency that pnpm's packageExtensions add", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-package-extensions-"),
			),
		);
		try {
			// pnpm 10.33.2 (probe) records and links the added dependency; the
			// installed manifest stays as published.
			const store = "node_modules/.pnpm";
			const carrier = `${store}/carrier@1.0.0/node_modules`;
			const helper = `${store}/helper@1.2.0/node_modules/helper`;
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				[`${carrier}/carrier`]: {
					name: "carrier",
					version: "1.0.0",
				},
				[helper]: { name: "helper", version: "1.2.0" },
			});
			await symlink(
				join(root, helper),
				join(root, carrier, "helper"),
				"dir",
			);
			await symlink(
				join(root, carrier, "carrier"),
				join(root, "node_modules/carrier"),
				"dir",
			);
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "isolated",
					virtualStoreDir: ".pnpm",
				}),
			);
			await writeFile(
				join(root, store, "lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@1.0.0": { resolution: {} },
						"helper@1.2.0": { resolution: {} },
						"native@1.3.0": { resolution: {}, os: ["darwin"] },
					},
					snapshots: {
						"carrier@1.0.0": {
							dependencies: { helper: "1.2.0" },
							optionalDependencies: {
								native: "1.3.0",
							},
						},
						"helper@1.2.0": {},
						"native@1.3.0": { optional: true },
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "carrier"),
			).toMatchObject({
				dependencies: { helper: "1.2.0" },
				optionalDependencies: { native: "1.3.0" },
			});
			expect(
				graph
					.map(({ name, version }) => `${name}@${version}`)
					.sort(),
			).toEqual([
				"carrier@1.0.0",
				"helper@1.2.0",
				"native@1.3.0",
			]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ ancestor: "native@1.0.0(peer@1.0.0)", peer: "2.0.0" },
		{ ancestor: "native@1.0.0(peer@2.0.0)", peer: "1.0.0" },
	])(
		"keeps the peers of pnpm's skipped variant beside $ancestor",
		async ({ ancestor, peer }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-pinned-peers-"),
				),
			);
			try {
				const store = "node_modules/.pnpm";
				const rootPeer = peer === "1.0.0" ? "2.0.0" : "1.0.0";
				const carrier = `${store}/carrier@1.0.0/node_modules/carrier`;
				const slot = `${store}/native@1.0.0_peer@${rootPeer}/node_modules`;
				const host = `${store}/peer@${rootPeer}/node_modules/peer`;
				const native = {
					name: "native",
					version: "1.0.0",
					peerDependencies: { peer: "*" },
				};
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0", native: "1.0.0" },
					},
					[carrier]: {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: { native: "^1.0.0" },
					},
					[`${slot}/native`]: native,
					[host]: { name: "peer", version: rootPeer },
				});
				await symlink(
					join(root, host),
					join(root, slot, "peer"),
					"dir",
				);
				for (const [name, folder] of [
					["carrier", carrier],
					["native", `${slot}/native`],
				] as const)
					await symlink(
						join(root, folder),
						join(root, "node_modules", name),
						"dir",
					);
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "isolated",
						virtualStoreDir: ".pnpm",
					}),
				);
				const pinned = `native@1.0.0(peer@${peer})`;
				await writeFile(
					join(root, store, "lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							"carrier@1.0.0": { resolution: {} },
							"native@1.0.0": { resolution: {} },
							"peer@1.0.0": { resolution: {} },
							"peer@2.0.0": { resolution: {} },
						},
						snapshots: {
							"carrier@1.0.0": {
								optionalDependencies: {
									native: `1.0.0(peer@${peer})`,
								},
							},
							[ancestor]: { dependencies: { peer: rootPeer } },
							[pinned]: {
								dependencies: { peer },
								optional: true,
							},
							"peer@1.0.0": {},
							"peer@2.0.0": {},
						},
					}),
				);
				const graph = await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					{
						resolve: (name, version) =>
							Promise.resolve({
								name,
								version,
								...(name === "native"
									? { peerDependencies: { peer: "*" } }
									: {}),
							}),
					},
				);
				expect(
					graph.find(({ name }) => name === "peer"),
				).toMatchObject({ version: peer });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("takes a linked publish folder's skipped variant from its importer", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-publish-directory-pin-"),
			),
		);
		try {
			const manifest = {
				name: "carrier",
				version: "1.0.0",
				optionalDependencies: { native: "^1.0.0" },
			};
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: { carrier: "workspace:*" },
				},
				"packages/carrier": {
					...manifest,
					publishConfig: { directory: "dist" },
				},
				"packages/carrier/dist": manifest,
			});
			await mkdir(join(root, "node_modules/.pnpm"), {
				recursive: true,
			});
			// pnpm 10.33.2 (probe) links the publish folder and records it.
			await symlink(
				join(root, "packages/carrier/dist"),
				join(root, "node_modules/carrier"),
				"dir",
			);
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "isolated",
					virtualStoreDir: ".pnpm",
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					importers: {
						// YAML reads an importer without entries as null.
						"packages/empty": null,
						"packages/carrier": {
							optionalDependencies: {
								native: {
									specifier: "^1.0.0",
									version: "1.0.0",
								},
							},
							publishDirectory: "dist",
						},
					},
					packages: { "native@1.0.0": { resolution: {} } },
					snapshots: { "native@1.0.0": { optional: true } },
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				{
					// The registry has a newer release than pnpm locked.
					resolve: (name, requested) =>
						Promise.resolve({
							name,
							version: /^\d/.test(requested)
								? requested
								: "1.1.0",
						}),
				},
			);
			expect(
				graph.find(({ name }) => name === "native"),
			).toMatchObject({ version: "1.0.0" });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ path: "store", replacements: 1 },
		{ path: "store", replacements: 3 },
		// An atomic replacement can keep the replaced file's time.
		{ path: "project", replacements: 1 },
		{ path: "project", replacements: 3 },
		// pnpm's default store keeps one lockfile at both paths.
		{ path: "only", replacements: 1 },
		{ path: "only", replacements: 3 },
	])(
		"reads pnpm's lockfiles again when the $path one is replaced meanwhile ($replacements times)",
		async ({ path, replacements }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-pnpm-lock-race-")),
			);
			const modules = join(root, "node_modules");
			const storeLock = join(modules, ".vs/lock.yaml");
			const projectLock = join(modules, ".pnpm/lock.yaml");
			const handle = await open(root);
			const prototype = Object.getPrototypeOf(handle) as {
				readFile: (...args: unknown[]) => Promise<unknown>;
			};
			await handle.close();
			const readFile = prototype.readFile;
			try {
				await mkdir(join(modules, ".vs"), { recursive: true });
				await mkdir(join(modules, ".pnpm"));
				await writeFile(
					join(modules, ".modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						virtualStoreDir: path === "only" ? ".pnpm" : ".vs",
						hoistedLocations: {
							"carrier@1.0.0": ["node_modules/carrier"],
						},
					}),
				);
				const record = (native: string) =>
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							[`native@${native}`]: { resolution: {} },
						},
						snapshots: {
							"carrier@1.0.0": {
								optionalDependencies: { native },
							},
							[`native@${native}`]: {},
						},
					});
				// Whole seconds, which every file system stores exactly.
				const start =
					Math.floor(Date.now() / 1_000) * 1_000 - 100_000;
				const at = (seconds: number) =>
					new Date(start + seconds * 1_000);
				// The project's replacement keeps this exact time.
				const kept = at(10);
				await writeFile(storeLock, record("1.0.0"));
				await utimes(storeLock, at(0), at(0));
				await writeFile(projectLock, record("2.0.0"));
				await utimes(projectLock, kept, kept);
				let replaced = 0;
				prototype.readFile = async function (
					this: unknown,
					...args: unknown[]
				) {
					const text = await readFile.apply(this, args);
					// pnpm replaces a lockfile once the project's has been read.
					if (
						(String(text).includes('"native":"2.0.0"') ||
							(path !== "store" &&
								String(text).includes('"native":"3.0.0"'))) &&
						replaced < replacements
					) {
						replaced++;
						const target =
							path === "store" ? storeLock : projectLock;
						const time =
							path === "store" ? at(20 + replaced) : kept;
						await writeFile(`${target}.new`, record("3.0.0"));
						await utimes(`${target}.new`, time, time);
						await rename(`${target}.new`, target);
					}
					return text;
				};
				const bindings = await readPnpmLocalBindings(modules);
				expect(replaced).toBe(replacements);
				if (path !== "store")
					expect((await lstat(projectLock)).mtimeMs).toBe(
						kept.getTime(),
					);
				expect(
					bindings.registryPin(
						{
							name: "carrier",
							version: "1.0.0",
							directory: join(modules, "carrier"),
						},
						"native",
					)?.version,
				).toBe(replacements === 1 ? "3.0.0" : undefined);
			} finally {
				prototype.readFile = readFile;
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("records a namesake package that createRequire reaches from another scope", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-create-require-namesake-"),
			),
		);
		try {
			const output = join(root, "server");
			const vendored = join(output, "vendor/plugin");
			await mkdir(vendored, { recursive: true });
			await writeFile(
				join(vendored, "package.json"),
				'{"name":"app","version":"1.0.0"}',
			);
			await writeFile(join(vendored, "index.js"), "");
			// The installed app links into the server output.
			await mkdir(join(output, "nested/node_modules"), {
				recursive: true,
			});
			await symlink(
				vendored,
				join(output, "nested/node_modules/app"),
				"dir",
			);
			const trace = async (base: string) =>
				(
					await traceRuntimeDependencies(
						[
							{
								path: "package.json",
								contents: JSON.stringify({
									name: "app",
									exports: "./self.cjs",
								}),
							},
							{ path: "nested/package.json", contents: "{}" },
							{ path: "self.cjs", contents: "" },
							{
								path: "index.mjs",
								contents: [
									"import { createRequire } from 'node:module';",
									`const load = createRequire(${base});`,
									"load('app');",
								].join("\n"),
							},
						],
						pathToFileURL(`${output}/`),
					)
				).packages;
			// Node finds no self-name in nested's own scope.
			expect(
				await trace("new URL('./nested/x.js', import.meta.url)"),
			).toEqual(new Set(["app"]));
			expect(await trace("import.meta.url")).toEqual(new Set());
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ alias: true, expected: { registryName: "real-helper" } },
		{ alias: false, expected: {} },
	])(
		"keeps the registry name of an edge that only pnpm's lockfile records (alias: $alias)",
		async ({ alias, expected }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-added-alias-"),
				),
			);
			try {
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
					},
				});
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"carrier@1.0.0": ["node_modules/carrier"],
						},
					}),
				);
				const pinned = alias
					? "real-helper@1.2.0"
					: "helper@1.2.0";
				// pnpm 10.33.2 (probe) records an extension's alias by the
				// package's own key.
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							"carrier@1.0.0": { resolution: {} },
							[pinned]: { resolution: {}, os: ["darwin"] },
						},
						snapshots: {
							"carrier@1.0.0": {
								optionalDependencies: {
									helper: alias ? pinned : "1.2.0",
								},
							},
							[pinned]: { optional: true },
						},
					}),
				);
				// The registry's metadata names no package.
				const graph = await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					{
						resolve: (_name, version) =>
							Promise.resolve({ version }),
					},
				);
				const helper = graph.find(
					({ location }) => location === "node_modules/helper",
				);
				expect(helper).toMatchObject({
					version: "1.2.0",
					...expected,
				});
				if (!alias)
					expect(helper).not.toHaveProperty("registryName");
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("checks a peer that pnpm's packageExtensions add as a peer", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-extension-peer-"),
			),
		);
		try {
			// pnpm 10.33.2 (probe) records the effective peers on the package's
			// row; its installed manifest declares none.
			const store = "node_modules/.pnpm";
			const carrier = `${store}/carrier@1.0.0_api@1.0.0/node_modules`;
			const api = `${store}/api@1.0.0/node_modules/api`;
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: { carrier: "1.0.0", api: "1.0.0" },
				},
				[`${carrier}/carrier`]: {
					name: "carrier",
					version: "1.0.0",
				},
				[api]: { name: "api", version: "1.0.0" },
			});
			for (const [link, target] of [
				[`${carrier}/api`, api],
				["node_modules/carrier", `${carrier}/carrier`],
				["node_modules/api", api],
			] as const)
				await symlink(
					join(root, target),
					join(root, link),
					"dir",
				);
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "isolated",
					virtualStoreDir: ".pnpm",
				}),
			);
			await writeFile(
				join(root, store, "lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@1.0.0": {
							resolution: {},
							peerDependencies: { api: "^1.0.0", react: "*" },
							peerDependenciesMeta: {
								react: { optional: true },
							},
						},
						"api@1.0.0": { resolution: {} },
					},
					snapshots: {
						"carrier@1.0.0(api@1.0.0)": {
							dependencies: { api: "1.0.0" },
						},
						"api@1.0.0": {},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier", "api"]),
				registryStub(),
			);
			const planned = graph.find(
				({ name }) => name === "carrier",
			);
			expect(planned).toMatchObject({
				peerDependencies: { api: "1.0.0", react: "*" },
				peerDependenciesMeta: { react: { optional: true } },
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("rejects a folder load through a manifest that the local package does not pack", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-unpacked-redirect-")),
		);
		try {
			const folder = (name: string) =>
				join(root, "node_modules", name);
			await writeManifests(root, {
				"node_modules/loader": {
					name: "loader",
					version: "1.0.0",
					main: "index.cjs",
				},
				"node_modules/entry": {
					name: "entry",
					version: "1.0.0",
					// npm packs the root manifest whatever files lists.
					files: ["index.cjs"],
				},
				"node_modules/entry/redirect": {
					main: "../../target/index.cjs",
				},
				"node_modules/target": {
					name: "target",
					version: "1.0.0",
					main: "index.cjs",
				},
			});
			await writeFile(
				join(folder("loader"), "index.cjs"),
				"require('../entry/redirect');",
			);
			await writeFile(join(folder("entry"), "index.cjs"), "");
			await writeFile(join(folder("target"), "index.cjs"), "");
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('loader');" }],
				pathToFileURL(`${output}/`),
			);
			await expect(
				planLocalArchives(
					[
						{
							name: "loader",
							version: "1.0.0",
							location: "node_modules/loader",
							localDirectory: folder("loader"),
						},
						{
							name: "entry",
							version: "1.0.0",
							location: "node_modules/entry",
							localDirectory: folder("entry"),
						},
						{
							name: "target",
							version: "1.0.0",
							location: "node_modules/target",
							installedDirectory: folder("target"),
						},
					],
					trace,
				),
			).rejects.toThrow(/omits redirect\/package\.json/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("records a self-reference whose manifest stays outside the server output", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-self-outside-server-"),
			),
		);
		try {
			// The application's manifest above the server output names app; the
			// artifact does not carry it, so Node cannot resolve the name there.
			await writeManifests(root, {
				"": {
					name: "app",
					exports: { ".": "./server/self.cjs" },
				},
			});
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[
					{ path: "self.cjs", contents: "" },
					{ path: "index.cjs", contents: "require('app');" },
				],
				pathToFileURL(`${output}/`),
			);
			expect(trace.packages).toEqual(new Set(["app"]));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		// pnpm 10.33.2 (probe) records an optional peer that an extension adds
		// on the package's row, beside the manifest's own peerDependenciesMeta.
		{ installed: true, expected: "1.0.0" },
		// pnpm locked a provider for the skipped variant's optional peer.
		{ installed: false, expected: "1.0.0" },
	])(
		"keeps an optional peer that pnpm locked (provider installed: $installed)",
		async ({ installed, expected }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-locked-peer-"),
				),
			);
			try {
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						...(installed
							? {}
							: { optionalDependencies: { native: "^1.0.0" } }),
						...(installed
							? {
									peerDependenciesMeta: {
										api: { optional: true },
									},
								}
							: {}),
					},
					...(installed
						? {
								"node_modules/api": {
									name: "api",
									version: "1.0.0",
								},
							}
						: {}),
				});
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"carrier@1.0.0(api@1.0.0)": [
								"node_modules/carrier",
							],
							...(installed
								? { "api@1.0.0": ["node_modules/api"] }
								: {}),
						},
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							"carrier@1.0.0": {
								resolution: {},
								...(installed
									? {
											peerDependencies: { api: "^1.0.0" },
											peerDependenciesMeta: {
												api: { optional: true },
											},
										}
									: {}),
							},
							"api@1.0.0": { resolution: {} },
							"native@1.0.0": {
								resolution: {},
								peerDependencies: { api: "^1.0.0" },
								peerDependenciesMeta: {
									api: { optional: true },
								},
							},
						},
						snapshots: installed
							? {
									"carrier@1.0.0(api@1.0.0)": {
										dependencies: { api: "1.0.0" },
									},
									"api@1.0.0": {},
								}
							: {
									"carrier@1.0.0(api@1.0.0)": {
										optionalDependencies: {
											native: "1.0.0(api@1.0.0)",
										},
									},
									"native@1.0.0(api@1.0.0)": {
										dependencies: { api: "1.0.0" },
										optional: true,
									},
									"api@1.0.0": { optional: true },
								},
					}),
				);
				const graph = await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					{
						resolve: (name, version) =>
							Promise.resolve({
								name,
								version,
								...(name === "native"
									? {
											peerDependencies: { api: "^1.0.0" },
											peerDependenciesMeta: {
												api: { optional: true },
											},
										}
									: {}),
							}),
					},
				);
				expect(
					graph.find(({ name }) => name === "api"),
				).toMatchObject({ version: expected });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		// An override removed helper@^2, not the ^1 edge pnpm locked.
		{ reference: "1.2.0", planned: "1.2.0" },
		// pnpm locked a local archive for a package it skipped here.
		{ reference: "file:vendor/helper.tgz", planned: undefined },
	])(
		"plans the edge an extension adds to a skipped variant from $reference",
		async ({ reference, planned }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-added-reference-"),
				),
			);
			try {
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: { native: "^1.0.0" },
					},
				});
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"carrier@1.0.0": ["node_modules/carrier"],
						},
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						overrides: { "helper@^2": "-" },
						packages: {
							"carrier@1.0.0": { resolution: {} },
							"native@1.0.0": { resolution: {} },
							[`helper@${reference}`]: { resolution: {} },
						},
						snapshots: {
							"carrier@1.0.0": {
								optionalDependencies: { native: "1.0.0" },
							},
							"native@1.0.0": {
								dependencies: { helper: reference },
								optional: true,
							},
							[`helper@${reference}`]: { optional: true },
						},
					}),
				);
				const planning = resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					{
						// The registry's other helper must not stand in.
						resolve: (name, version) =>
							Promise.resolve({
								name,
								version:
									name === "helper" && !/^\d/.test(version)
										? "9.9.9"
										: version,
							}),
					},
				);
				if (planned)
					expect(
						(await planning).find(
							({ name }) => name === "helper",
						),
					).toMatchObject({ version: planned });
				else
					await expect(planning).rejects.toThrow(
						/packageExtensions add it from file:vendor\/helper\.tgz, which has no registry release/,
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps the optional flag that pnpm's lockfile adds to a declared peer", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-peer-meta-")),
		);
		try {
			// An extension marks the declared peer optional; pnpm records it on
			// the package's row, and installed no provider.
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					peerDependencies: { api: "^1.0.0" },
				},
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@1.0.0": {
							resolution: {},
							peerDependencies: { api: "^1.0.0" },
							peerDependenciesMeta: { api: { optional: true } },
						},
					},
					snapshots: { "carrier@1.0.0": {} },
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(graph).toMatchObject([
				{
					name: "carrier",
					peerDependenciesMeta: { api: { optional: true } },
				},
			]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not bind another package's copy to an edge that pnpm locked from an archive", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-added-archive-"),
			),
		);
		try {
			// pnpm skipped carrier's added helper archive here; the app's own
			// registry helper is another package.
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: { carrier: "1.0.0", helper: "9.0.0" },
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
				},
				"node_modules/helper": {
					name: "helper",
					version: "9.0.0",
				},
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
						"helper@9.0.0": ["node_modules/helper"],
					},
				}),
			);
			const archive = "helper@file:vendor/helper.tgz";
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@1.0.0": { resolution: {} },
						"helper@9.0.0": { resolution: {} },
						[archive]: {
							resolution: { tarball: "file:vendor/helper.tgz" },
							version: "1.0.0",
						},
					},
					snapshots: {
						"carrier@1.0.0": {
							optionalDependencies: {
								helper: "file:vendor/helper.tgz",
							},
						},
						"helper@9.0.0": {},
						[archive]: { optional: true },
					},
				}),
			);
			// The copy is pnpm's alone; another package's must not stand in, and
			// the optional edge stays absent, as where pnpm skipped it.
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier", "helper"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "carrier"),
			).not.toHaveProperty("optionalDependencies");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([1, 3])(
		"reads pnpm's layout and lockfile again when both are replaced meanwhile (%s times)",
		async (replacements) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-layout-race-"),
				),
			);
			const modules = join(root, "node_modules");
			const layout = join(modules, ".modules.yaml");
			const lockfile = join(modules, ".pnpm/lock.yaml");
			const handle = await open(root);
			const prototype = Object.getPrototypeOf(handle) as {
				readFile: (...args: unknown[]) => Promise<unknown>;
			};
			await handle.close();
			const readFile = prototype.readFile;
			try {
				await mkdir(join(modules, ".pnpm"), { recursive: true });
				// pnpm's hoisted install of carrier with peer 1, then with peer 2.
				const write = async (peer: string) => {
					const key = `carrier@1.0.0(peer@${peer})`;
					await writeFile(
						`${layout}.new`,
						JSON.stringify({
							nodeLinker: "hoisted",
							hoistedLocations: {
								[key]: ["node_modules/carrier"],
							},
						}),
					);
					await rename(`${layout}.new`, layout);
					await writeFile(
						`${lockfile}.new`,
						JSON.stringify({
							lockfileVersion: "9.0",
							packages: {
								[`native@${peer}`]: { resolution: {} },
							},
							snapshots: {
								[key]: {
									optionalDependencies: { native: peer },
								},
								[`native@${peer}`]: {},
							},
						}),
					);
					await rename(`${lockfile}.new`, lockfile);
				};
				await write("1.0.0");
				let replaced = 0;
				prototype.readFile = async function (
					this: unknown,
					...args: unknown[]
				) {
					const text = await readFile.apply(this, args);
					// pnpm installs again once the old layout has been read.
					if (
						String(text).includes("hoistedLocations") &&
						replaced < replacements
					) {
						replaced++;
						await write(
							replaced === 1 ? "2.0.0" : `2.0.${replaced}`,
						);
					}
					return text;
				};
				const bindings = await readPnpmLocalBindings(modules);
				expect(replaced).toBe(replacements);
				expect(
					bindings.registryPin(
						{
							name: "carrier",
							version: "1.0.0",
							directory: join(modules, "carrier"),
						},
						"native",
					)?.version,
				).toBe(replacements === 1 ? "2.0.0" : undefined);
				// Without a stable layout no key names the installed folder either.
				if (replacements === 3)
					expect(
						bindings.keyOf(
							join(modules, "carrier"),
							join(modules, "carrier"),
						),
					).toBeUndefined();
			} finally {
				prototype.readFile = readFile;
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ main: "../target/index.cjs", accepted: true },
		// Node resolves a main as a path, which drops a trailing "/", and
		// tries the file before the folder's index.
		{ main: "../target/", accepted: true, index: "index.js" },
		{
			main: "../target/main/",
			accepted: true,
			index: "main.js",
		},
		// Node adds .js, .json or .node to a main, never .cjs; the link that
		// would answer is not packed.
		{ main: "../target/index", accepted: false },
	])(
		"checks a folder main of $main against the extensions require adds",
		async ({ main, accepted, ...row }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-main-extension-")),
			);
			try {
				const folder = (name: string) =>
					join(root, "node_modules", name);
				await writeManifests(root, {
					"node_modules/loader": {
						name: "loader",
						version: "1.0.0",
						main: "index.cjs",
					},
					"node_modules/entry": {
						name: "entry",
						version: "1.0.0",
						main,
					},
					"node_modules/target": {
						name: "target",
						version: "1.0.0",
					},
				});
				await writeFile(
					join(folder("loader"), "index.cjs"),
					"require('../entry');",
				);
				await writeFile(join(folder("target"), "index.cjs"), "");
				if ("index" in row)
					await writeFile(
						join(folder("target"), row.index!),
						"",
					);
				else
					await symlink(
						"index.cjs",
						join(folder("target"), "index"),
					);
				const output = join(root, "server");
				await mkdir(output);
				const trace = await traceRuntimeDependencies(
					[
						{
							path: "index.cjs",
							contents: "require('loader');",
						},
					],
					pathToFileURL(`${output}/`),
				);
				const planning = planLocalArchives(
					[
						{
							name: "loader",
							version: "1.0.0",
							location: "node_modules/loader",
							localDirectory: folder("loader"),
						},
						{
							name: "entry",
							version: "1.0.0",
							location: "node_modules/entry",
							installedDirectory: folder("entry"),
						},
						{
							name: "target",
							version: "1.0.0",
							location: "node_modules/target",
							localDirectory: folder("target"),
						},
					],
					trace,
				);
				if (accepted)
					await expect(planning).resolves.toBeDefined();
				else await expect(planning).rejects.toThrow();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("rejects a server file's createRequire base on the build machine's path", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-fixed-self-reference-"),
			),
		);
		try {
			const output = join(root, "server");
			await mkdir(output);
			const tracing = traceRuntimeDependencies(
				[
					{
						path: "package.json",
						contents: JSON.stringify({
							name: "app",
							exports: "./self.cjs",
						}),
					},
					{ path: "self.cjs", contents: "" },
					{
						path: "nested/index.mjs",
						contents: [
							"import { createRequire } from 'node:module';",
							`const load = createRequire(${JSON.stringify(join(output, "base.cjs"))});`,
							"load('app');",
						].join("\n"),
					},
				],
				pathToFileURL(`${output}/`),
			);
			// After deployment that path does not exist, whatever package an
			// installed namesake would supply.
			await expect(tracing).rejects.toThrow(
				/a path on the build machine that the deployed Function Artifact does not have/,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("takes an installed owner's optional peer from pnpm's pin", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-pinned-optional-peer-"),
			),
		);
		try {
			// pnpm locked api 2 for carrier and skipped it here; the app's own
			// api 1 is another copy.
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: { carrier: "1.0.0", api: "1.0.0" },
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					peerDependencies: { api: "*" },
					peerDependenciesMeta: { api: { optional: true } },
				},
				"node_modules/api": { name: "api", version: "1.0.0" },
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0(api@2.0.0)": ["node_modules/carrier"],
						"api@1.0.0": ["node_modules/api"],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@1.0.0": { resolution: {} },
						"api@1.0.0": { resolution: {} },
						"api@2.0.0": { resolution: {}, os: ["darwin"] },
					},
					snapshots: {
						"carrier@1.0.0(api@2.0.0)": {
							dependencies: { api: "2.0.0" },
						},
						"api@1.0.0": {},
						"api@2.0.0": { optional: true },
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier", "api"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "carrier"),
			).toMatchObject({ peerDependencies: { api: "2.0.0" } });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps a dependency optional that pnpm's lockfile lists as optional", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-optional-flag-"),
			),
		);
		try {
			// An extension lists helper as optional beside the manifest's own
			// entry; pnpm skipped the pinned helper on this platform.
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { helper: "^1.0.0" },
				},
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@1.0.0": { resolution: {} },
						"helper@1.2.0": { resolution: {}, os: ["darwin"] },
					},
					snapshots: {
						"carrier@1.0.0": {
							optionalDependencies: { helper: "1.2.0" },
						},
						"helper@1.2.0": { optional: true },
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "carrier"),
			).toMatchObject({
				optionalDependencies: { helper: "1.2.0" },
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("leaves out an optional peer whose pinned release the registry no longer serves", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-gone-peer-")),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					peerDependencies: { api: "*" },
					peerDependenciesMeta: { api: { optional: true } },
				},
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0(api@2.0.0)": ["node_modules/carrier"],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@1.0.0": { resolution: {} },
						"api@2.0.0": { resolution: {}, os: ["darwin"] },
					},
					snapshots: {
						"carrier@1.0.0(api@2.0.0)": {
							dependencies: { api: "2.0.0" },
						},
						"api@2.0.0": { optional: true },
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				{
					resolve: (name, version) =>
						name === "api"
							? Promise.reject(
									new NoEligibleVersion(
										`${name}@${version} is gone`,
									),
								)
							: Promise.resolve({ name, version }),
				},
			);
			expect(graph.map(({ name }) => name)).toEqual(["carrier"]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps a peer that pnpm records for peerDependenciesMeta alone", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-meta-peer-")),
		);
		try {
			// The layout of a real pnpm 10.33.2 install of debug 4.3.4 beside
			// supports-color: pnpm reads the metadata-only peer as a peer.
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: {
						debug: "4.3.4",
						"supports-color": "8.1.1",
					},
				},
				"node_modules/debug": {
					name: "debug",
					version: "4.3.4",
					peerDependenciesMeta: {
						"supports-color": { optional: true },
					},
				},
				"node_modules/supports-color": {
					name: "supports-color",
					version: "8.1.1",
				},
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"debug@4.3.4(supports-color@8.1.1)": [
							"node_modules/debug",
						],
						"supports-color@8.1.1": [
							"node_modules/supports-color",
						],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"debug@4.3.4": {
							resolution: {},
							peerDependencies: { "supports-color": "*" },
							peerDependenciesMeta: {
								"supports-color": { optional: true },
							},
						},
						"supports-color@8.1.1": { resolution: {} },
					},
					snapshots: {
						"debug@4.3.4(supports-color@8.1.1)": {
							optionalDependencies: {
								"supports-color": "8.1.1",
							},
						},
						"supports-color@8.1.1": {},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["debug"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "debug"),
			).toMatchObject({
				peerDependencies: { "supports-color": "8.1.1" },
				peerDependenciesMeta: {
					"supports-color": { optional: true },
				},
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		// An extension adds helper as a regular dependency, which the manifest's
		// stale peer metadata names.
		{ case: "regular beside peer metadata" },
	])("plans an added edge: $case", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-added-regular-"),
			),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					peerDependenciesMeta: { helper: { optional: true } },
				},
				"node_modules/helper": {
					name: "helper",
					version: "1.2.0",
				},
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
						"helper@1.2.0": ["node_modules/helper"],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@1.0.0": { resolution: {} },
						"helper@1.2.0": { resolution: {} },
					},
					snapshots: {
						"carrier@1.0.0": {
							dependencies: { helper: "1.2.0" },
						},
						"helper@1.2.0": {},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "carrier"),
			).toMatchObject({ dependencies: { helper: "1.2.0" } });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("rejects a server file's createRequire base outside the server output", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-fixed-base-checkout-"),
			),
		);
		try {
			await writeManifests(root, {
				"": { name: "app" },
				"node_modules/leaf": { name: "leaf", version: "1.0.0" },
			});
			await writeFile(
				join(root, "node_modules/leaf/index.js"),
				"",
			);
			const output = join(root, "dist/server");
			await mkdir(output, { recursive: true });
			await expect(
				traceRuntimeDependencies(
					[
						{
							path: "index.mjs",
							contents: [
								"import { createRequire } from 'node:module';",
								`const load = createRequire(${JSON.stringify(join(root, "package.json"))});`,
								"load('leaf');",
							].join("\n"),
						},
					],
					pathToFileURL(`${output}/`),
				),
			).rejects.toThrow(/a path on the build machine/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps an extension-added peer that pnpm already overrode", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-peer-override-"),
			),
		);
		try {
			// The extension asked for api ^1, which pnpm overrode to 2.0.0; a
			// "-" rule for api@^2 applies to no request pnpm made.
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
				},
				"node_modules/api": { name: "api", version: "2.0.0" },
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0(api@2.0.0)": ["node_modules/carrier"],
						"api@2.0.0": ["node_modules/api"],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					overrides: { "api@^1": "2.0.0", "api@^2": "-" },
					packages: {
						"carrier@1.0.0": {
							resolution: {},
							peerDependencies: { api: "2.0.0" },
						},
						"api@2.0.0": { resolution: {} },
					},
					snapshots: {
						"carrier@1.0.0(api@2.0.0)": {
							dependencies: { api: "2.0.0" },
						},
						"api@2.0.0": {},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "carrier"),
			).toMatchObject({ peerDependencies: { api: "2.0.0" } });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		// A builtin loads without the base.
		{
			code: "const load = createRequire(FIXED); load('node:fs');",
			rejected: false,
		},
		// An object's own createRequire method is not Node's.
		{
			code: "const local = { createRequire: () => require }; const load = local.createRequire(FIXED); load('leaf'); require('leaf');",
			rejected: false,
		},
		{
			code: "const load = Module.createRequire(FIXED); load('leaf');",
			rejected: true,
		},
		{
			code: "const load = createRequire(FIXED); load('leaf');",
			rejected: true,
		},
		{
			code: "const create = require('node:module').createRequire; const load = create(FIXED); load('leaf');",
			rejected: true,
		},
		// A miss that the module catches is not the load it makes.
		{
			code: "const load = createRequire(FIXED); try { load('missing'); } catch { require('leaf'); }",
			rejected: false,
		},
		// Only a change before the call changes what it uses.
		{
			code: "let api = require('node:module'); const load = api.createRequire(FIXED); api = {}; load('leaf');",
			rejected: true,
		},
		{
			code: "let load = createRequire(FIXED); load = require; load('leaf'); require('leaf');",
			rejected: false,
		},
		// A binding given another value is no longer node:module.
		{
			code: "let api = require('node:module'); api = { createRequire: () => require }; const load = api.createRequire(FIXED); load('leaf'); require('leaf');",
			rejected: false,
		},
		// A local require is another function, so its factory is too.
		{
			code: "(function (require) { const make = require('node:module').createRequire; const load = make(FIXED); load('leaf'); })(() => ({ createRequire: () => () => {} })); require('leaf');",
			rejected: false,
		},
	])(
		"checks a server file's fixed createRequire base: $code",
		async ({ code, rejected }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-fixed-base-factory-"),
				),
			);
			try {
				await writeManifests(root, {
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await writeFile(
					join(root, "node_modules/leaf/index.js"),
					"",
				);
				const output = join(root, "server");
				await mkdir(output);
				const tracing = traceRuntimeDependencies(
					[
						{
							path: "index.cjs",
							contents: [
								"const Module = require('node:module');",
								"const { createRequire } = require('node:module');",
								code.replace(
									"FIXED",
									JSON.stringify(join(output, "base.cjs")),
								),
							].join("\n"),
						},
					],
					pathToFileURL(`${output}/`),
				);
				if (rejected)
					await expect(tracing).rejects.toThrow(
						/a path on the build machine/,
					);
				else await expect(tracing).resolves.toBeDefined();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps the peers of pnpm's skipped variant beside an unrecorded copy of the same version", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-unrecorded-ancestor-"),
			),
		);
		try {
			// No manager records the outer native, which loads peer 1.
			await writeManifests(root, {
				"": { name: "outer" },
				"node_modules/native": {
					name: "native",
					version: "1.0.0",
					peerDependencies: { peer: "*" },
				},
				"node_modules/peer": { name: "peer", version: "1.0.0" },
				app: { name: "app", dependencies: { carrier: "1.0.0" } },
				"app/node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { native: "^1.0.0" },
				},
			});
			await mkdir(join(root, "app/node_modules/.pnpm"));
			await writeFile(
				join(root, "app/node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
					},
				}),
			);
			await writeFile(
				join(root, "app/node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@1.0.0": { resolution: {} },
						"native@1.0.0": { resolution: {} },
						"peer@2.0.0": { resolution: {} },
					},
					snapshots: {
						"carrier@1.0.0": {
							optionalDependencies: {
								native: "1.0.0(peer@2.0.0)",
							},
						},
						"native@1.0.0(peer@2.0.0)": {
							dependencies: { peer: "2.0.0" },
							optional: true,
						},
						"peer@2.0.0": { optional: true },
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/app/`),
				new Set(["carrier"]),
				{
					resolve: (name, version) =>
						Promise.resolve({
							name,
							version,
							...(name === "native"
								? { peerDependencies: { peer: "*" } }
								: {}),
						}),
				},
			);
			expect(
				graph.find(({ name }) => name === "peer"),
			).toMatchObject({ version: "2.0.0" });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		// An extension's optional helper@^2 supersedes the manifest's ^1, and
		// pnpm pinned 2.0.0, skipped here.
		{ installed: undefined, version: "2.0.0" },
		// An extension adds helper@1.2.0 to an installed carrier; the app's
		// other helper is no stand-in.
		{ installed: "1.9.0", version: "1.2.0" },
	])(
		"plans an extension's edge at pnpm's pin (other installed copy: $installed)",
		async ({ installed, version }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-extension-pin-"),
				),
			);
			try {
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: {
							carrier: "1.0.0",
							...(installed ? { helper: installed } : {}),
						},
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						...(installed
							? {}
							: { dependencies: { helper: "^1.0.0" } }),
					},
					...(installed
						? {
								"node_modules/helper": {
									name: "helper",
									version: installed,
								},
							}
						: {}),
				});
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"carrier@1.0.0": ["node_modules/carrier"],
							...(installed
								? {
										[`helper@${installed}`]: [
											"node_modules/helper",
										],
									}
								: {}),
						},
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							"carrier@1.0.0": { resolution: {} },
							[`helper@${version}`]: { resolution: {} },
							...(installed
								? { [`helper@${installed}`]: { resolution: {} } }
								: {}),
						},
						snapshots: {
							"carrier@1.0.0": installed
								? { dependencies: { helper: version } }
								: { optionalDependencies: { helper: version } },
							[`helper@${version}`]: installed
								? {}
								: { optional: true },
							...(installed
								? { [`helper@${installed}`]: {} }
								: {}),
						},
					}),
				);
				const graph = await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				const carrier = graph.find(
					({ name }) => name === "carrier",
				);
				// The skipped helper is optional, the added one required.
				const [field, other] = installed
					? (["dependencies", "optionalDependencies"] as const)
					: (["optionalDependencies", "dependencies"] as const);
				expect(carrier?.[field]).toEqual({ helper: version });
				expect(carrier?.[other]?.helper).toBeUndefined();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps the peers of pnpm's skipped variant beside a copy pnpm does not record", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-unkeyed-ancestor-"),
			),
		);
		try {
			// The outer pnpm installation has a marker but no key for its native.
			await writeManifests(root, {
				"": { name: "outer" },
				"node_modules/native": {
					name: "native",
					version: "1.0.0",
					peerDependencies: { peer: "*" },
				},
				"node_modules/peer": { name: "peer", version: "1.0.0" },
				app: { name: "app", dependencies: { carrier: "1.0.0" } },
				"app/node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { native: "^1.0.0" },
				},
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {},
				}),
			);
			await mkdir(join(root, "app/node_modules/.pnpm"));
			await writeFile(
				join(root, "app/node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
					},
				}),
			);
			await writeFile(
				join(root, "app/node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@1.0.0": { resolution: {} },
						"native@1.0.0": { resolution: {} },
						"peer@2.0.0": { resolution: {} },
					},
					snapshots: {
						"carrier@1.0.0": {
							optionalDependencies: {
								native: "1.0.0(peer@2.0.0)",
							},
						},
						"native@1.0.0(peer@2.0.0)": {
							dependencies: { peer: "2.0.0" },
							optional: true,
						},
						"peer@2.0.0": { optional: true },
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/app/`),
				new Set(["carrier"]),
				{
					resolve: (name, version) =>
						Promise.resolve({
							name,
							version,
							...(name === "native"
								? { peerDependencies: { peer: "*" } }
								: {}),
						}),
				},
			);
			expect(
				graph.find(({ name }) => name === "peer"),
			).toMatchObject({ version: "2.0.0" });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("stops at a required edge whose target pnpm's lockfile does not hold", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-missing-target-"),
			),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { carrier: "1.0.0" } },
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { native: "^1.0.0" },
				},
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
					},
				}),
			);
			// The skipped native's helper has no snapshot of its own.
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@1.0.0": { resolution: {} },
						"native@1.0.0": { resolution: {} },
					},
					snapshots: {
						"carrier@1.0.0": {
							optionalDependencies: { native: "1.0.0" },
						},
						"native@1.0.0": {
							dependencies: { helper: "1.2.0" },
							optional: true,
						},
					},
				}),
			);
			await expect(
				resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				),
			).rejects.toThrow(
				/cannot resolve the runtime package "helper"/,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("reads pnpm's lockfile from the store that a link names after it moves", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-pnpm-store-link-")),
		);
		const modules = join(root, "node_modules");
		const handle = await open(root);
		const prototype = Object.getPrototypeOf(handle) as {
			readFile: (...args: unknown[]) => Promise<unknown>;
		};
		await handle.close();
		const readFile = prototype.readFile;
		try {
			await mkdir(modules);
			await writeFile(
				join(modules, ".modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					virtualStoreDir: ".vs",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
					},
				}),
			);
			for (const [store, native] of [
				["a", "1.0.0"],
				["b", "2.0.0"],
			] as const) {
				await mkdir(join(root, store));
				await writeFile(
					join(root, store, "lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							[`native@${native}`]: { resolution: {} },
						},
						snapshots: {
							"carrier@1.0.0": {
								optionalDependencies: { native },
							},
							[`native@${native}`]: {},
						},
					}),
				);
			}
			await symlink(
				join(root, "a"),
				join(modules, ".vs"),
				"dir",
			);
			let moved = false;
			prototype.readFile = async function (
				this: unknown,
				...args: unknown[]
			) {
				const text = await readFile.apply(this, args);
				// pnpm points the store link elsewhere once A's lockfile is read.
				if (
					!moved &&
					String(text).includes('"native":"1.0.0"')
				) {
					moved = true;
					await rm(join(modules, ".vs"));
					await symlink(
						join(root, "b"),
						join(modules, ".vs"),
						"dir",
					);
				}
				return text;
			};
			const bindings = await readPnpmLocalBindings(modules);
			expect(moved).toBe(true);
			expect(
				bindings.registryPin(
					{
						name: "carrier",
						version: "1.0.0",
						directory: join(modules, "carrier"),
					},
					"native",
				)?.version,
			).toBe("2.0.0");
		} finally {
			prototype.readFile = readFile;
			await rm(root, { recursive: true, force: true });
		}
	});

	it("leaves out an optional archive that pnpm's extension puts in place of a declared range", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-superseding-archive-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: { carrier: "1.0.0", helper: "1.9.0" },
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
					dependencies: { helper: "^1.0.0" },
				},
				"node_modules/helper": {
					name: "helper",
					version: "1.9.0",
				},
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0": ["node_modules/carrier"],
						"helper@1.9.0": ["node_modules/helper"],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@1.0.0": { resolution: {} },
						"helper@1.9.0": { resolution: {} },
					},
					snapshots: {
						"carrier@1.0.0": {
							optionalDependencies: {
								helper: "file:vendor/helper.tgz",
							},
						},
						"helper@1.9.0": {},
					},
				}),
			);
			const graph = await resolveWithLocalSources(
				pathToFileURL(`${root}/`),
				new Set(["carrier", "helper"]),
				registryStub(),
			);
			const carrier = graph.find(
				({ name }) => name === "carrier",
			);
			expect(carrier).toBeDefined();
			expect(carrier?.dependencies?.helper).toBeUndefined();
			expect(
				carrier?.optionalDependencies?.helper,
			).toBeUndefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("takes a required peer that pnpm's lockfile adds from its pin", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-pnpm-added-peer-pin-"),
			),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: { carrier: "1.0.0", api: "1.0.0" },
				},
				"node_modules/carrier": {
					name: "carrier",
					version: "1.0.0",
				},
				"node_modules/api": { name: "api", version: "1.0.0" },
			});
			await mkdir(join(root, "node_modules/.pnpm"));
			await writeFile(
				join(root, "node_modules/.modules.yaml"),
				JSON.stringify({
					nodeLinker: "hoisted",
					hoistedLocations: {
						"carrier@1.0.0(api@2.0.0)": ["node_modules/carrier"],
						"api@1.0.0": ["node_modules/api"],
					},
				}),
			);
			await writeFile(
				join(root, "node_modules/.pnpm/lock.yaml"),
				JSON.stringify({
					lockfileVersion: "9.0",
					packages: {
						"carrier@1.0.0": {
							resolution: {},
							peerDependencies: { api: "*" },
						},
						"api@1.0.0": { resolution: {} },
						"api@2.0.0": { resolution: {} },
					},
					snapshots: {
						"carrier@1.0.0(api@2.0.0)": {
							dependencies: { api: "2.0.0" },
						},
						"api@1.0.0": {},
						"api@2.0.0": {},
					},
				}),
			);
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["carrier", "api"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "carrier"),
			).toMatchObject({ peerDependencies: { api: "2.0.0" } });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ reference: "link:../helper@1.2.0", planned: false },
		{ reference: "@scope/real-helper@1.2.0", planned: true },
	])(
		"reads an extension edge locked as $reference as an alias only for a package name",
		async ({ reference, planned }) => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "yandex-pnpm-alias-name-")),
			);
			try {
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
					},
				});
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"carrier@1.0.0": ["node_modules/carrier"],
						},
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							"carrier@1.0.0": { resolution: {} },
							[reference]: { resolution: {}, os: ["darwin"] },
						},
						snapshots: {
							"carrier@1.0.0": {
								optionalDependencies: { helper: reference },
							},
							[reference]: { optional: true },
						},
					}),
				);
				const graph = await resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					{
						resolve: (name, version) =>
							Promise.resolve({ name, version }),
					},
				);
				const carrier = graph.find(
					({ name }) => name === "carrier",
				);
				if (planned)
					expect(carrier?.optionalDependencies).toEqual({
						helper: "npm:@scope/real-helper@1.2.0",
					});
				else
					expect(carrier).not.toHaveProperty(
						"optionalDependencies",
					);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("checks an alias's bundled peer apart from the same release under its own name", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-bundled-alias-peer-"),
			),
		);
		try {
			// plugin@1 bundles child, whose peer plugin@^1 the owner provides only
			// under its own name. first places plugin@1 below it, as the root
			// holds plugin@2; second installs the same release as plugin-alias.
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: {
						first: "1.0.0",
						plugin: "2.0.0",
						second: "1.0.0",
					},
				},
				"node_modules/first": {
					name: "first",
					version: "1.0.0",
					optionalDependencies: { plugin: "1.0.0" },
				},
				"node_modules/plugin": {
					name: "plugin",
					version: "2.0.0",
				},
				"node_modules/second": {
					name: "second",
					version: "1.0.0",
					optionalDependencies: {
						"plugin-alias": "npm:plugin@1.0.0",
					},
				},
			});
			const archive = join(root, "plugin-1.0.0.tgz");
			await writeFile(
				archive,
				tarball([
					[
						"package/package.json",
						JSON.stringify({
							name: "plugin",
							version: "1.0.0",
							dependencies: { child: "1.0.0" },
							bundleDependencies: ["child"],
						}),
					],
					[
						"package/node_modules/child/package.json",
						JSON.stringify({
							name: "child",
							version: "1.0.0",
							peerDependencies: { plugin: "^1.0.0" },
						}),
					],
				]),
			);
			await expect(
				resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["first", "plugin", "second"]),
					{
						resolve: (name, range) =>
							Promise.resolve(
								name === "plugin" && range !== "2.0.0"
									? {
											name: "plugin",
											version: "1.0.0",
											resolved: archive,
											dependencies: { child: "1.0.0" },
											bundleDependencies: ["child"],
										}
									: { name, version: range },
							),
					},
				),
			).rejects.toThrow(/needs external peer plugin@\^1\.0\.0/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([{ local: true, pinned: "1.0.0" }])(
		"takes pnpm's pin past another edge's local copy (local: $local)",
		async ({ pinned }) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-pin-past-local-"),
				),
			);
			try {
				// pnpm skipped carrier's leaf@1.0.0; the app's own local leaf@2.0.0
				// is hoisted where the lookup finds it.
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: {
							carrier: "1.0.0",
							leaf: "file:./vendor/leaf",
						},
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
						optionalDependencies: { leaf: "^1.0.0" },
					},
					"vendor/leaf": { name: "leaf", version: "2.0.0" },
				});
				await symlink(
					join(root, "vendor/leaf"),
					join(root, "node_modules/leaf"),
					"dir",
				);
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"carrier@1.0.0": ["node_modules/carrier"],
						},
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						importers: {
							".": {
								dependencies: {
									leaf: {
										specifier: "file:./vendor/leaf",
										version: "link:vendor/leaf",
									},
								},
							},
						},
						packages: {
							"carrier@1.0.0": { resolution: {} },
							[`leaf@${pinned}`]: {
								resolution: {},
								os: ["darwin"],
							},
						},
						snapshots: {
							"carrier@1.0.0": {
								optionalDependencies: { leaf: pinned },
							},
							[`leaf@${pinned}`]: { optional: true },
						},
					}),
				);
				const graph = await resolveWithLocalSources(
					pathToFileURL(`${root}/`),
					new Set(["carrier"]),
					registryStub(),
				);
				expect(
					graph.find(({ name }) => name === "carrier"),
				).toMatchObject({
					optionalDependencies: { leaf: pinned },
				});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("rejects a local package's self-reference through a fixed createRequire base", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-fixed-self-local-")),
		);
		try {
			const widget = join(root, "node_modules/widget");
			await writeManifests(root, {
				"node_modules/widget": {
					name: "widget",
					version: "1.0.0",
					main: "index.cjs",
					exports: { ".": "./index.cjs", "./sub": "./sub.cjs" },
				},
			});
			await writeFile(join(widget, "sub.cjs"), "");
			await writeFile(
				join(widget, "index.cjs"),
				[
					"const { createRequire } = require('node:module');",
					`const load = createRequire(${JSON.stringify(join(widget, "base.cjs"))});`,
					"load('widget/sub');",
				].join("\n"),
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.cjs", contents: "require('widget');" }],
				pathToFileURL(`${output}/`),
			);
			await expect(
				planLocalArchives(
					[
						{
							name: "widget",
							version: "1.0.0",
							location: "node_modules/widget",
							localDirectory: widget,
						},
					],
					trace,
				),
			).rejects.toThrow(/absolute build path/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps an installed bundle owner's range for the child its archive supplies", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-installed-bundle-range-"),
			),
		);
		try {
			await writeManifests(root, {
				"": { name: "app", dependencies: { owner: "1.0.0" } },
				"node_modules/owner": {
					name: "owner",
					version: "1.0.0",
					dependencies: { child: "^1.0.0" },
					bundleDependencies: ["child"],
				},
				"node_modules/owner/node_modules/child": {
					name: "child",
					version: "1.2.0",
				},
			});
			const graph = await resolvePinnedRuntimeDependencies(
				pathToFileURL(`${root}/`),
				new Set(["owner"]),
				registryStub(),
			);
			expect(
				graph.find(({ name }) => name === "owner"),
			).toMatchObject({ dependencies: { child: "^1.0.0" } });
			expect(
				graph.find(({ name }) => name === "child"),
			).toMatchObject({ version: "1.2.0", inBundle: true });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["carrier", "leaf"])(
		"leaves an npm override that cannot apply out of a pnpm installation's scan (imports %s)",
		async (imported) => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-pnpm-npm-override-"),
				),
			);
			try {
				// The npm-only rule names a value the manifest does not set, for leaf
				// whether or not the runtime imports it.
				await writeManifests(root, {
					"": {
						name: "app",
						dependencies: { carrier: "1.0.0" },
						devDependencies: { tool: "1.0.0" },
						overrides: { leaf: "$missing" },
					},
					"node_modules/carrier": {
						name: "carrier",
						version: "1.0.0",
					},
					"node_modules/tool": {
						name: "tool",
						version: "1.0.0",
						dependencies: { leaf: "^1.0.0" },
					},
					"node_modules/leaf": {
						name: "leaf",
						version: "1.0.0",
					},
				});
				await mkdir(join(root, "node_modules/.pnpm"));
				await writeFile(
					join(root, "node_modules/.modules.yaml"),
					JSON.stringify({
						nodeLinker: "hoisted",
						hoistedLocations: {
							"carrier@1.0.0": ["node_modules/carrier"],
							"tool@1.0.0": ["node_modules/tool"],
							"leaf@1.0.0": ["node_modules/leaf"],
						},
					}),
				);
				await writeFile(
					join(root, "node_modules/.pnpm/lock.yaml"),
					JSON.stringify({
						lockfileVersion: "9.0",
						packages: {
							"carrier@1.0.0": { resolution: {} },
							"tool@1.0.0": { resolution: {} },
							"leaf@1.0.0": { resolution: {} },
						},
						snapshots: {
							"carrier@1.0.0": {},
							"tool@1.0.0": { dependencies: { leaf: "1.0.0" } },
							"leaf@1.0.0": {},
						},
					}),
				);
				await expect(
					resolvePinnedRuntimeDependencies(
						pathToFileURL(`${root}/`),
						new Set([imported]),
						registryStub(),
					),
				).resolves.toMatchObject([
					{ name: imported, version: "1.0.0" },
				]);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("reads a padded registry alias as a registry request", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-padded-alias-")),
		);
		try {
			await writeManifests(root, {
				"": {
					name: "app",
					dependencies: { renderer: " npm:actual-renderer@^1 " },
				},
				"node_modules/renderer": {
					name: "actual-renderer",
					version: "1.0.0",
				},
			});
			await expect(
				resolvePinnedRuntimeDependencies(
					pathToFileURL(`${root}/`),
					new Set(["renderer"]),
					registryStub(),
				),
			).resolves.toMatchObject([
				{ name: "renderer", registryName: "actual-renderer" },
			]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("needs no manifest for an imports map whose lookup fails", async () => {
		const root = await realpath(
			await mkdtemp(
				join(tmpdir(), "yandex-failed-mapped-scope-"),
			),
		);
		try {
			const local = join(root, "node_modules/local");
			await writeManifests(root, {
				"node_modules/local": {
					name: "local",
					version: "1.0.0",
					main: "index.mjs",
				},
				"node_modules/local/plugins": {
					imports: { "#probe": "./missing.mjs" },
				},
			});
			await writeFile(
				join(local, "index.mjs"),
				"import './plugins/load.mjs';",
			);
			await writeFile(
				join(local, "plugins/load.mjs"),
				"await import('#probe').catch(() => {});",
			);
			const output = join(root, "server");
			await mkdir(output);
			const trace = await traceRuntimeDependencies(
				[{ path: "index.mjs", contents: "import 'local';" }],
				pathToFileURL(`${output}/`),
			);
			expect(trace.files).not.toContain(
				join(local, "plugins/package.json"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
