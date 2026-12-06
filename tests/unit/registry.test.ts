import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { dirname, join, sep } from "node:path";
import {
	mkdir,
	mkdtemp,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

import type * as ChildProcess from "node:child_process";

const command = vi.hoisted(() => vi.fn());
// Every launch, including those the mock hands to the real npm or Node.
const launched = vi.hoisted(() => [] as string[][]);
vi.mock("node:child_process", async (original) => {
	const actual = await original<typeof ChildProcess>();
	const { promisify } = await import("node:util");
	const path = await import("node:path");
	// Read before the tests stand in another platform.
	const windows = process.platform === "win32";
	const execFile = () => {};
	// npm's own config loader, which the planner runs with Node where npm
	// config refuses a workspace, runs for real against each test's files,
	// from the npm that npm exec names.
	Object.defineProperty(
		execFile,
		Symbol.for("nodejs.util.promisify.custom"),
		{
			value: (
				file: string,
				args: string[],
				options?: unknown,
			) =>
				launched.push(
					file === process.execPath && args[1] === "exec"
						? args.slice(1)
						: args,
				) &&
				file === process.execPath &&
				args.includes("-e")
					? promisify(actual.execFile)(
							file,
							args,
							options as Parameters<typeof actual.execFile>[2],
						)
					: // npm exec, as runNpm launches it on either platform, runs
						// the host's npm: through the npm CLI that runNpm chose, or
						// the one beside Node for a bare npm on Windows.
						file === process.execPath && args[1] === "exec"
						? promisify(actual.execFile)(
								file,
								args,
								options as Parameters<typeof actual.execFile>[2],
							)
						: file === "npm" && args[0] === "exec"
							? promisify(actual.execFile)(
									windows ? process.execPath : "npm",
									[
										...(windows
											? [
													path.join(
														path.dirname(process.execPath),
														"node_modules/npm/bin/npm-cli.js",
													),
												]
											: []),
										...args,
									],
									options as Parameters<
										typeof actual.execFile
									>[2],
								)
							: (command(
									file,
									args,
									options,
								) as Promise<unknown>),
		},
	);
	return { execFile };
});

import { resolvePinnedRuntimeDependencies } from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency";
import {
	NoEligibleVersion,
	npmRegistry,
	readRegistryTarball,
	RegistryNotFound,
	satisfiesRequirement,
} from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Registry.ts";

const selectionFields = [
	"version",
	"dist-tags",
	"deprecated",
	"engines",
];

// runNpm launches npm differently on Windows; the fixtures expect the POSIX
// layout, and the Windows test sets its own platform.
const hostPlatform = Object.getOwnPropertyDescriptor(
	process,
	"platform",
)!;

// Without an application root the reads start at the working directory, whose
// own .npmrc must not reach them.
let project: string;
beforeAll(async () => {
	project = await realpath(
		await mkdtemp(join(tmpdir(), "yandex-registry-project-")),
	);
	await writeFile(join(project, "package.json"), "{}");
});
afterAll(() => rm(project, { recursive: true, force: true }));

beforeEach(() => {
	vi.spyOn(process, "cwd").mockReturnValue(project);
	Object.defineProperty(process, "platform", { value: "linux" });
	// An inherited npm setting or config file would reach npm's own config
	// loader; each test sets its own, and the user's and global config files
	// are empty ones here.
	for (const name of Object.keys(process.env))
		if (/^npm_config_/i.test(name)) vi.stubEnv(name, undefined);
	vi.stubEnv(
		"npm_config_userconfig",
		join(project, "user.npmrc"),
	);
	vi.stubEnv(
		"npm_config_globalconfig",
		join(project, "global.npmrc"),
	);
});

afterEach(() => {
	Object.defineProperty(process, "platform", hostPlatform);
	command.mockReset();
	launched.length = 0;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

/** Answers npm view with `value` and npm config get tag with `tag`. */
function metadata(value: unknown, tag = "latest") {
	command.mockImplementation((_file: string, args: string[]) =>
		args[0] === "config"
			? Promise.resolve({ stdout: `${tag}\n`, stderr: "" })
			: tagRead(args)
				? tagVersion(value, tag)
				: Promise.resolve({
						stdout: JSON.stringify(value),
						stderr: "",
					}),
	);
}

/** npm view name version reads the configured tag; a missing tag is E404. */
function tagRead(args: string[]): boolean {
	if (args[0] !== "view") return false;
	// The adapter always separates the package argument with "--".
	const separator = args.indexOf("--");
	if (separator === -1)
		throw new Error(`npm view without "--": ${args.join(" ")}`);
	return !args[separator + 1]!.slice(1).includes("@");
}

function tagVersion(rows: unknown, tag: string) {
	const tags = [rows]
		.flat()
		.map(
			(row) =>
				(
					row as
						{ "dist-tags"?: Record<string, string> } | undefined
				)?.["dist-tags"],
		)
		.find((entry) => entry?.[tag] !== undefined);
	const version = tags?.[tag];
	// npm 10.9 prints nothing for a package without a latest tag.
	if (version === undefined && tag === "latest")
		return Promise.resolve({ stdout: "", stderr: "" });
	// npm 10.9 reports a tag whose version has no manifest as E404.
	const published = [rows]
		.flat()
		.some(
			(row) =>
				(row as { version?: string } | undefined)?.version ===
				version,
		);
	return version === undefined || !published
		? Promise.reject(
				Object.assign(new Error("Command failed: npm view"), {
					stdout: JSON.stringify({ error: { code: "E404" } }),
				}),
			)
		: Promise.resolve({
				// npm view prints the requested selection fields of that version.
				stdout: JSON.stringify({
					version,
					"dist-tags": tags,
					...Object.fromEntries(
						Object.entries(
							// The latest listed row: the tag read follows the others.
							(
								[rows].flat() as Record<string, unknown>[]
							).findLast((row) => row?.version === version) ??
								{},
						).filter(([field]) =>
							["deprecated", "engines"].includes(field),
						),
					),
				}),
				stderr: "",
			});
}

/** Answers npm view by requested spec; an exact request reads its version from any answer. */
function views(
	byRequest: Record<string, unknown>,
	tag = "latest",
) {
	command.mockImplementation((_file: string, args: string[]) => {
		// npm config names the configured tag.
		if (args[0] === "config")
			return Promise.resolve({ stdout: `${tag}\n`, stderr: "" });
		if (tagRead(args))
			return tagVersion(Object.values(byRequest).flat(), tag);
		const spec = args[args.indexOf("--") + 1]!;
		const request = spec.slice(spec.lastIndexOf("@") + 1);
		// The registry answers an exact read with its latest row for it.
		const exact = Object.values(byRequest)
			.flat()
			.findLast(
				(entry) =>
					(entry as { version?: string }).version === request,
			);
		return Promise.resolve({
			stdout: JSON.stringify(byRequest[request] ?? exact ?? []),
			stderr: "",
		});
	});
}

/** Runs npm command expectations under a fixed host platform. */
async function onPlatform<T>(
	value: NodeJS.Platform,
	run: () => Promise<T>,
): Promise<T> {
	const platform = Object.getOwnPropertyDescriptor(
		process,
		"platform",
	)!;
	Object.defineProperty(process, "platform", { value });
	try {
		return await run();
	} finally {
		Object.defineProperty(process, "platform", platform);
	}
}

describe("install registry metadata", () => {
	it.each([
		{
			field: "bundleDependencies",
			value: ["child"],
			expected: ["child"],
		},
		{
			field: "bundledDependencies",
			value: ["child"],
			expected: ["child"],
		},
		{
			field: "bundleDependencies",
			value: true,
			expected: ["child", "optional"],
		},
		{ field: "bundleDependencies", value: false, expected: [] },
	])(
		"retains canonical bundle membership from registry metadata: %j",
		async ({ field, value, expected }) => {
			metadata({
				version: "1.0.0",
				dependencies: { child: "1.0.0" },
				optionalDependencies: { optional: "2.0.0" },
				[field]: value,
			});
			expect(
				(await npmRegistry.resolve("parent", "1.0.0"))
					.bundleDependencies,
			).toEqual(expected);
		},
	);
	it.each([
		{
			name: "generator",
			bin: "./bin/cli.js",
			expected: { generator: "bin/cli.js" },
		},
		{
			name: "@scope/generator",
			bin: "bin/cli.js",
			expected: { generator: "bin/cli.js" },
		},
		{
			name: "generator",
			bin: { generate: "./bin/cli.js", ignored: 42 },
			expected: { generate: "bin/cli.js" },
		},
		{
			name: "generator",
			bin: ["./bin/cli.js", "bin/other.js"],
			expected: {
				"cli.js": "bin/cli.js",
				"other.js": "bin/other.js",
			},
		},
	])(
		"retains npm executable declarations in registry metadata: %j",
		async ({ name, bin, expected }) => {
			metadata({ version: "1.0.0", bin });
			expect(
				(await npmRegistry.resolve(name, "1.0.0")).bin,
			).toEqual(expected);
		},
	);
	it.each([
		{ value: { hasInstallScript: true }, expected: true },
		{
			value: { scripts: { postinstall: "node install.cjs" } },
			expected: true,
		},
		{
			value: { scripts: { prepare: "node build.cjs" } },
			expected: undefined,
		},
	])(
		"preserves registry lifecycle information: %j",
		async ({ value, expected }) => {
			metadata({ version: "1.0.0", ...value });
			expect(
				(await npmRegistry.resolve("example", "1.0.0"))
					.hasInstallScript,
			).toBe(expected);
		},
	);
	it("requests the exact scoped package from npm in the supplied application context", async () => {
		metadata({
			version: "1.0.0",
			peerDependencies: { peer: "^1.0.0" },
			peerDependenciesMeta: { peer: { optional: true } },
		});
		const root = new URL("file:///application/");
		expect(
			await onPlatform("linux", () =>
				npmRegistry.resolve("@scope/pkg", "1.0.0", root),
			),
		).toMatchObject({
			peerDependencies: { peer: "^1.0.0" },
			peerDependenciesMeta: { peer: { optional: true } },
		});
		expect(command).toHaveBeenCalledWith(
			"npm",
			["view", "--json", "--", "@scope/pkg@1.0.0"],
			expect.objectContaining({ cwd: root, timeout: 30_000 }),
		);
	});
	it("resolves installed and missing runtime packages in the application's npm context", async () => {
		const directory = await mkdtemp(
			join(tmpdir(), "yandex-registry-root-"),
		);
		try {
			await mkdir(join(directory, "node_modules/renderer"), {
				recursive: true,
			});
			await writeFile(
				join(directory, "node_modules/renderer/package.json"),
				JSON.stringify({
					name: "renderer",
					version: "1.0.0",
					optionalDependencies: { native: "^1.0.0" },
				}),
			);
			metadata({ version: "1.0.0" });
			await onPlatform("linux", () =>
				resolvePinnedRuntimeDependencies(
					pathToFileURL(`${directory}/`),
					new Set(["renderer"]),
					npmRegistry,
				),
			);
			const root = pathToFileURL(
				(await realpath(directory)) + sep,
			);
			for (const args of [
				["renderer@1.0.0"],
				["native@^1.0.0", ...selectionFields],
				["native@1.0.0"],
			])
				expect(command).toHaveBeenCalledWith(
					"npm",
					["view", "--json", "--", ...args],
					expect.objectContaining({ cwd: root }),
				);
			expect(
				command.mock.calls.every(
					([, , options]) =>
						String((options as { cwd?: unknown }).cwd) ===
						root.href,
				),
			).toBe(true);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("reads the archive npm 12 names in an object keyed by package", async () => {
		command.mockImplementation(
			async (_file: string, args: string[]) => {
				const folder =
					args[args.indexOf("--pack-destination") + 1]!;
				await writeFile(
					join(folder, "child-1.0.0.tgz"),
					"bytes",
				);
				return {
					stdout: JSON.stringify({
						child: { filename: "child-1.0.0.tgz" },
					}),
					stderr: "",
				};
			},
		);
		await expect(
			readRegistryTarball(
				"child@1.0.0",
				pathToFileURL(`${project}/`),
			),
		).resolves.toEqual(Buffer.from("bytes"));
	});

	it("writes the inspected archive under a dry-run setting", async () => {
		command.mockImplementation(
			async (_file: string, args: string[]) => {
				const folder =
					args[args.indexOf("--pack-destination") + 1]!;
				// npm 10.9.0 (probe) reports the name without a file when
				// dry-run=true is configured and no flag overrides it.
				if (args.includes("--dry-run=false"))
					await writeFile(
						join(folder, "child-1.0.0.tgz"),
						"bytes",
					);
				return {
					stdout: JSON.stringify([
						{ filename: "child-1.0.0.tgz" },
					]),
					stderr: "",
				};
			},
		);
		await expect(
			readRegistryTarball(
				"child@1.0.0",
				pathToFileURL(`${project}/`),
			),
		).resolves.toEqual(Buffer.from("bytes"));
	});

	it.each([
		{ name: "actual-leaf", expected: true },
		{ name: "other", expected: false },
	])(
		"checks a spaced npm alias against its target ($name)",
		({ name, expected }) => {
			// npm-package-arg trims " npm:actual-leaf@^1 " before reading it.
			expect(
				satisfiesRequirement("leaf", " npm:actual-leaf@^1 ", {
					name,
					version: "1.2.3",
				}),
			).toBe(expected);
		},
	);

	it("pins missing optional package ranges from registry metadata", async () => {
		metadata([
			{ version: "1.0.0" },
			{
				version: "1.2.0",
				os: ["linux"],
				cpu: ["x64"],
				libc: ["glibc"],
			},
			{ version: "2.0.0" },
		]);
		expect(
			await npmRegistry.resolve("native-helper", "^1.0.0"),
		).toMatchObject({
			version: "1.2.0",
			os: ["linux"],
			cpu: ["x64"],
			libc: ["glibc"],
		});
	});
	it.each([
		{
			name: "the compatible latest tag",
			latest: "1.2.0",
			versions: [{ version: "1.2.0" }, { version: "1.3.0" }],
			expected: "1.2.0",
		},
		{
			name: "the highest version when latest is out of range",
			latest: "2.0.0",
			versions: [{ version: "1.2.0" }, { version: "1.3.0" }],
			expected: "1.3.0",
		},
		{
			name: "a version that is not deprecated",
			latest: "2.0.0",
			versions: [
				{ version: "1.2.0" },
				{ version: "1.3.0", deprecated: "use 1.2.0" },
			],
			expected: "1.2.0",
		},
	])(
		"selects $name for an uninstalled range like npm",
		async ({ latest, versions, expected }) => {
			metadata(
				versions.map((entry) => ({
					...entry,
					"dist-tags": { latest, next: "1.3.0" },
				})),
			);
			expect(
				await npmRegistry.resolve("child", "^1"),
			).toMatchObject({ version: expected });
		},
	);

	it("falls back from a deprecated latest tag for a wildcard like npm", async () => {
		const tags = { latest: "2.0.0-beta.1" };
		// npm view child@* returns only the latest manifest.
		views({
			"*": {
				version: "2.0.0-beta.1",
				deprecated: "use 1.0.0",
				"dist-tags": tags,
			},
			">=0.0.0": [{ version: "1.0.0", "dist-tags": tags }],
			">=0.0.0-0 || 2.0.0-beta.1": [
				{ version: "1.0.0", "dist-tags": tags },
				{
					version: "2.0.0-beta.1",
					deprecated: "use 1.0.0",
					"dist-tags": tags,
				},
			],
		});
		expect(
			await npmRegistry.resolve("child", "*"),
		).toMatchObject({
			version: "1.0.0",
		});
	});

	it("keeps a usable wildcard tag when the other candidates cannot be read", async () => {
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args.includes("child@>=0.0.0"))
					return Promise.reject(new Error("ETIMEDOUT"));
				return Promise.resolve({
					stdout: JSON.stringify({
						version: "2.0.0",
						"dist-tags": { latest: "2.0.0" },
						...(args.includes("child@2.0.0")
							? {
									dist: {
										tarball:
											"https://registry.example.test/child-2.0.0.tgz",
									},
								}
							: {}),
					}),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).resolves.toMatchObject({
			version: "2.0.0",
		});
	});

	it.each(["first", "confirming"] as const)(
		"takes the configured tag from the range rows when the %s tag read fails",
		async (failing) => {
			const tags = { latest: "1.2.3" };
			const rows = ["1.2.3", "1.9.0"].map((version) => ({
				version,
				"dist-tags": tags,
			}));
			let tagReads = 0;
			command.mockImplementation(
				(_file: string, args: string[]) => {
					if (args[0] === "config")
						return Promise.resolve({
							stdout: "latest\n",
							stderr: "",
						});
					if (tagRead(args)) {
						tagReads++;
						// Only the named read fails: the first, before the candidates,
						// or the one confirming them.
						return tagReads === (failing === "first" ? 1 : 2)
							? Promise.reject(new Error("ETIMEDOUT"))
							: Promise.resolve({
									stdout: JSON.stringify({
										version: "1.2.3",
										"dist-tags": tags,
									}),
								});
					}
					return Promise.resolve({
						stdout: JSON.stringify(
							args.includes("child@^1.0.0")
								? rows
								: rows.find((row) =>
										args.includes(`child@${row.version}`),
									),
						),
					});
				},
			);
			await expect(
				npmRegistry.resolve("child", "^1.0.0"),
			).resolves.toMatchObject({ version: "1.2.3" });
			// The failing read was reached; a failed first read needs no confirmation.
			expect(tagReads).toBe(failing === "first" ? 1 : 2);
		},
	);

	it.each([false, true])(
		"confirms a wildcard tag through npm view name when every name@* read fails (deprecated since: %s)",
		async (deprecatedLater) => {
			let tagReads = 0;
			command.mockImplementation(
				(_file: string, args: string[]) => {
					if (args[0] === "config")
						return Promise.resolve({
							stdout: "latest\n",
							stderr: "",
						});
					if (
						args.includes("child@*") ||
						args.includes("child@>=0.0.0")
					)
						return Promise.reject(new Error("ETIMEDOUT"));
					if (tagRead(args)) {
						tagReads++;
						return Promise.resolve({
							stdout: JSON.stringify({
								version: "2.0.0",
								"dist-tags": { latest: "2.0.0" },
								// The confirming read can show a deprecation since the first.
								...(deprecatedLater && tagReads > 1
									? { deprecated: "use 1.0.0" }
									: {}),
							}),
						});
					}
					return Promise.resolve({
						stdout: JSON.stringify({
							version: "2.0.0",
							dist: {
								tarball:
									"https://registry.example.test/child-2.0.0.tgz",
							},
						}),
					});
				},
			);
			const resolving = npmRegistry.resolve("child", "*");
			if (deprecatedLater)
				await expect(resolving).rejects.toThrow();
			else
				await expect(resolving).resolves.toMatchObject({
					version: "2.0.0",
				});
			expect(tagReads).toBeGreaterThanOrEqual(2);
		},
	);

	it("takes the configured tag from the stable rows when only the confirming tag read fails", async () => {
		const tags = { latest: "1.0.0" };
		const rows = ["1.0.0", "2.0.0"].map((version) => ({
			version,
			"dist-tags": tags,
		}));
		let tagReads = 0;
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args[0] === "config")
					return Promise.resolve({
						stdout: "latest\n",
						stderr: "",
					});
				// npm view name@* and the stable rows succeed; npm view name times out.
				if (tagRead(args)) {
					tagReads++;
					return Promise.reject(new Error("ETIMEDOUT"));
				}
				return Promise.resolve({
					stdout: JSON.stringify(
						args.includes("child@*")
							? rows[0]
							: args.includes("child@>=0.0.0")
								? rows
								: {
										...rows[0],
										dist: {
											tarball:
												"https://registry.example.test/child-1.0.0.tgz",
										},
									},
					),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).resolves.toMatchObject({ version: "1.0.0" });
		expect(tagReads).toBe(1);
	});

	it("ignores a configured tag without a manifest when every tag read fails", async () => {
		// latest names 2.0.0, which has no manifest among the candidates.
		const tags = { latest: "2.0.0" };
		const rows = ["1.0.0", "1.1.0"].map((version) => ({
			version,
			"dist-tags": tags,
		}));
		let stableReads = 0;
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args[0] === "config")
					return Promise.resolve({
						stdout: "latest\n",
						stderr: "",
					});
				if (args.includes("child@*") || tagRead(args))
					return Promise.reject(new Error("ETIMEDOUT"));
				if (args.includes("child@>=0.0.0")) stableReads++;
				return Promise.resolve({
					stdout: JSON.stringify(
						args.includes("child@>=0.0.0")
							? rows
							: {
									...rows[1],
									dist: {
										tarball:
											"https://registry.example.test/child-1.1.0.tgz",
									},
								},
					),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).resolves.toMatchObject({ version: "1.1.0" });
		// One consistent snapshot needs no retry.
		expect(stableReads).toBe(1);
	});

	it("reads a prerelease tag target when the confirming tag read fails", async () => {
		// latest moved from 1.0.0 to 2.0.0-rc.1 after npm view child@*.
		const moved = { latest: "2.0.0-rc.1" };
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args[0] === "config")
					return Promise.resolve({
						stdout: "latest\n",
						stderr: "",
					});
				if (tagRead(args))
					return Promise.reject(new Error("ETIMEDOUT"));
				const stable = { version: "1.0.0", "dist-tags": moved };
				const prerelease = {
					version: "2.0.0-rc.1",
					"dist-tags": moved,
				};
				return Promise.resolve({
					stdout: JSON.stringify(
						args.includes("child@*")
							? {
									version: "1.0.0",
									"dist-tags": { latest: "1.0.0" },
								}
							: args.includes("child@>=0.0.0")
								? [stable]
								: args.includes("child@>=0.0.0-0 || 2.0.0-rc.1")
									? [stable, prerelease]
									: {
											...prerelease,
											dist: {
												tarball:
													"https://registry.example.test/child-2.0.0-rc.1.tgz",
											},
										},
					),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).resolves.toMatchObject({ version: "2.0.0-rc.1" });
	});

	it("confirms a wildcard tag through name@* when the candidates and the tag read fail", async () => {
		let wildcardReads = 0;
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args[0] === "config")
					return Promise.resolve({
						stdout: "latest\n",
						stderr: "",
					});
				if (args.includes("child@>=0.0.0") || tagRead(args))
					return Promise.reject(new Error("ETIMEDOUT"));
				if (args.includes("child@*")) wildcardReads++;
				return Promise.resolve({
					stdout: JSON.stringify({
						version: "2.0.0",
						"dist-tags": { latest: "2.0.0" },
						...(args.includes("child@*")
							? {}
							: {
									dist: {
										tarball:
											"https://registry.example.test/child-2.0.0.tgz",
									},
								}),
					}),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).resolves.toMatchObject({ version: "2.0.0" });
		expect(wildcardReads).toBe(2);
	});

	it("confirms a wildcard tag whose deprecation was lifted while the candidates could not be read", async () => {
		let wildcardReads = 0;
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args.includes("child@>=0.0.0"))
					return Promise.reject(new Error("ETIMEDOUT"));
				// The first wildcard read still shows the deprecation the registry lifted.
				const deprecated =
					args.includes("child@*") && ++wildcardReads === 1;
				return Promise.resolve({
					stdout: JSON.stringify({
						version: "2.0.0",
						"dist-tags": { latest: "2.0.0" },
						...(deprecated ? { deprecated: "use 1.0.0" } : {}),
						...(args.includes("child@2.0.0")
							? {
									dist: {
										tarball:
											"https://registry.example.test/child-2.0.0.tgz",
									},
								}
							: {}),
					}),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).resolves.toMatchObject({ version: "2.0.0" });
	});

	it("reads again when the tagged version is deprecated after the candidate read", async () => {
		let stableReads = 0;
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args[0] === "config")
					return Promise.resolve({
						stdout: "latest\n",
						stderr: "",
					});
				if (args.includes("child@>=0.0.0")) stableReads++;
				// latest keeps 1.0.0, which is deprecated after the first candidate read.
				const deprecated =
					stableReads > 1 ||
					(tagRead(args) && stableReads === 1);
				const tags = { latest: "1.0.0" };
				const first = {
					version: "1.0.0",
					"dist-tags": tags,
					...(deprecated ? { deprecated: "use 2.0.0" } : {}),
				};
				const rows = [
					first,
					{ version: "2.0.0", "dist-tags": tags },
				];
				return Promise.resolve({
					stdout: JSON.stringify(
						args.includes("child@>=0.0.0")
							? rows
							: args.includes("child@*") || tagRead(args)
								? first
								: {
										...rows[1],
										dist: {
											tarball:
												"https://registry.example.test/child-2.0.0.tgz",
										},
									},
					),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).resolves.toMatchObject({ version: "2.0.0" });
		expect(stableReads).toBe(2);
	});

	it("reads again when the tagged version trades its deprecation for incompatible engines", async () => {
		let stableReads = 0;
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args[0] === "config")
					return Promise.resolve({
						stdout: "latest\n",
						stderr: "",
					});
				if (args.includes("child@>=0.0.0")) stableReads++;
				// After the first candidate read, 2.0.0 is no longer deprecated but
				// requires a newer Node; it stays unusable either way.
				const fresh =
					stableReads > 1 ||
					(tagRead(args) && stableReads === 1);
				const tags = { latest: "2.0.0" };
				const tagged = {
					version: "2.0.0",
					"dist-tags": tags,
					...(fresh
						? { engines: { node: ">=99" } }
						: { deprecated: "use 1.0.0" }),
				};
				const rows = [
					{
						version: "1.0.0",
						"dist-tags": tags,
						deprecated: "old",
					},
					tagged,
				];
				return Promise.resolve({
					stdout: JSON.stringify(
						args.includes("child@>=0.0.0")
							? rows
							: args.includes("child@*") || tagRead(args)
								? tagged
								: {
										...rows.find((row) =>
											args.includes(`child@${row.version}`),
										),
										dist: {
											tarball:
												"https://registry.example.test/child.tgz",
										},
									},
					),
				});
			},
		);
		// The deprecated 1.0.0 supports the runtime; 2.0.0 does not, and npm
		// ranks engine support ahead of deprecation.
		await expect(
			npmRegistry.resolve("child", "*"),
		).resolves.toMatchObject({ version: "1.0.0" });
		// The confirming read disagreed with the first snapshot, so it ran again.
		expect(stableReads).toBe(2);
	});

	it("reads again when a confirmed in-range tag version is missing from the candidates", async () => {
		let candidateReads = 0;
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args[0] === "config")
					return Promise.resolve({
						stdout: "latest\n",
						stderr: "",
					});
				const tags = { latest: "1.0.0" };
				if (tagRead(args))
					return Promise.resolve({
						stdout: JSON.stringify({
							version: "1.0.0",
							"dist-tags": tags,
						}),
					});
				if (args.includes("child@^1")) {
					candidateReads++;
					// The first candidate read predates 1.0.0's row.
					const rows =
						candidateReads === 1
							? ["1.9.0"]
							: ["1.0.0", "1.9.0"];
					return Promise.resolve({
						stdout: JSON.stringify(
							rows.map((version) => ({
								version,
								"dist-tags": tags,
							})),
						),
					});
				}
				return Promise.resolve({
					stdout: JSON.stringify({
						version: "1.0.0",
						dist: {
							tarball:
								"https://registry.example.test/child-1.0.0.tgz",
						},
					}),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "^1"),
		).resolves.toMatchObject({ version: "1.0.0" });
		expect(candidateReads).toBe(2);
	});

	it("selects again when the selected version's full row changes its engines", async () => {
		// The registry adds an engines range the function runtime fails to 1.0.0
		// between the confirming tag read and the exact read.
		let changed = false;
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args[0] === "config")
					return Promise.resolve({
						stdout: "latest\n",
						stderr: "",
					});
				const tags = { latest: "1.0.0" };
				const first = {
					version: "1.0.0",
					"dist-tags": tags,
					...(changed ? { engines: { node: ">=99" } } : {}),
				};
				const rows = [
					first,
					{ version: "1.1.0", "dist-tags": tags },
				];
				if (tagRead(args))
					return Promise.resolve({
						stdout: JSON.stringify(first),
					});
				if (args.includes("child@^1"))
					return Promise.resolve({
						stdout: JSON.stringify(rows),
					});
				const version = args.includes("child@1.0.0")
					? "1.0.0"
					: "1.1.0";
				if (version === "1.0.0") changed = true;
				return Promise.resolve({
					stdout: JSON.stringify({
						version,
						...(version === "1.0.0"
							? { engines: { node: ">=99" } }
							: {}),
						dist: {
							tarball: `https://registry.example.test/child-${version}.tgz`,
						},
					}),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "^1"),
		).resolves.toMatchObject({ version: "1.1.0" });
	});

	it("selects again when the selected version's full row shows the requested tag moved", async () => {
		// beta moves from 1.0.0 to 1.1.0 between the tag read and the exact read
		// of 1.0.0; npm view repeats the new tags in that full row.
		let moved = false;
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args[0] === "config")
					return Promise.resolve({
						stdout: "latest\n",
						stderr: "",
					});
				const tags = {
					latest: "1.0.0",
					beta: moved ? "1.1.0" : "1.0.0",
				};
				const row = (version: string) => ({
					version,
					"dist-tags": tags,
					dist: {
						tarball: `https://registry.example.test/child-${version}.tgz`,
					},
				});
				if (args.includes("child@1.0.0")) {
					moved = true;
					return Promise.resolve({
						stdout: JSON.stringify({
							...row("1.0.0"),
							"dist-tags": { latest: "1.0.0", beta: "1.1.0" },
						}),
					});
				}
				if (args.includes("child@1.1.0"))
					return Promise.resolve({
						stdout: JSON.stringify(row("1.1.0")),
					});
				return Promise.resolve({
					stdout: JSON.stringify(
						row(tagRead(args) ? tags.latest : tags.beta),
					),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "beta"),
		).resolves.toMatchObject({ version: "1.1.0" });
	});

	it.each([
		// The exact row lists its tags without beta: it was deleted.
		{ tags: { latest: "1.0.0" }, reads: 2 },
		// A row without any tags says nothing about beta.
		{ tags: undefined, reads: 1 },
		{ tags: { latest: "1.0.0", beta: "1.0.0" }, reads: 1 },
	])(
		"compares an explicit tag with the exact row's tags: $tags",
		async ({ tags, reads }) => {
			let exact = 0;
			command.mockImplementation(
				(_file: string, args: string[]) => {
					if (args[0] === "config")
						return Promise.resolve({
							stdout: "latest\n",
							stderr: "",
						});
					const pinned = args.includes("child@1.0.0");
					const version =
						pinned || exact === 0 || reads === 1
							? "1.0.0"
							: "1.1.0";
					if (pinned) exact++;
					if (args.includes("child@1.1.0")) exact++;
					return Promise.resolve({
						stdout: JSON.stringify({
							version: args.includes("child@1.1.0")
								? "1.1.0"
								: version,
							...(pinned
								? { "dist-tags": tags }
								: {
										"dist-tags": {
											latest: "1.0.0",
											beta: version,
										},
									}),
							dist: {
								tarball: `https://registry.example.test/child-${version}.tgz`,
							},
						}),
					});
				},
			);
			await expect(
				npmRegistry.resolve("child", "beta"),
			).resolves.toMatchObject({
				version: reads === 1 ? "1.0.0" : "1.1.0",
			});
			expect(exact).toBe(reads);
		},
	);

	it("takes the configured tag from the stable rows when both tag reads fail", async () => {
		const tags = { latest: "1.0.0" };
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args[0] === "config")
					return Promise.resolve({
						stdout: "latest\n",
						stderr: "",
					});
				if (args.includes("child@*") || tagRead(args))
					return Promise.reject(new Error("ETIMEDOUT"));
				const rows = [
					{ version: "1.0.0", "dist-tags": tags },
					{ version: "2.0.0", "dist-tags": tags },
				];
				return Promise.resolve({
					stdout: JSON.stringify(
						args.includes("child@>=0.0.0")
							? rows
							: {
									...rows[0],
									dist: {
										tarball:
											"https://registry.example.test/child-1.0.0.tgz",
									},
								},
					),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).resolves.toMatchObject({ version: "1.0.0" });
	});

	it("reads a prerelease configured tag beside the stable rows when both tag reads fail", async () => {
		const tags = { latest: "2.0.0-rc.1" };
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args[0] === "config")
					return Promise.resolve({
						stdout: "latest\n",
						stderr: "",
					});
				if (args.includes("child@*") || tagRead(args))
					return Promise.reject(new Error("ETIMEDOUT"));
				const stable = { version: "1.0.0", "dist-tags": tags };
				const prerelease = {
					version: "2.0.0-rc.1",
					"dist-tags": tags,
				};
				return Promise.resolve({
					stdout: JSON.stringify(
						args.includes("child@>=0.0.0")
							? [stable]
							: args.includes("child@>=0.0.0-0 || 2.0.0-rc.1")
								? [stable, prerelease]
								: {
										...prerelease,
										dist: {
											tarball:
												"https://registry.example.test/child-2.0.0-rc.1.tgz",
										},
									},
					),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).resolves.toMatchObject({ version: "2.0.0-rc.1" });
	});

	it("rejects a wildcard tag that moved while the other candidates could not be read", async () => {
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args.includes("child@>=0.0.0"))
					return Promise.reject(new Error("ETIMEDOUT"));
				// latest moved to 3.0.0 after npm view child@* reported 2.0.0.
				const version = tagRead(args) ? "3.0.0" : "2.0.0";
				return Promise.resolve({
					stdout: JSON.stringify({
						version,
						"dist-tags": { latest: version },
					}),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).rejects.toThrow(/registry changed/);
	});

	it("reads again when the wildcard tag moved by the fallback's final read", async () => {
		let wildcardReads = 0;
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args.includes("child@>=0.0.0"))
					return Promise.reject(new Error("ETIMEDOUT"));
				// The final wildcard read of each attempt sees latest moved to 3.0.0.
				const version =
					args.includes("child@*") && ++wildcardReads % 2 === 0
						? "3.0.0"
						: "2.0.0";
				return Promise.resolve({
					stdout: JSON.stringify({
						version,
						"dist-tags": { latest: version },
					}),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).rejects.toThrow(/registry changed/);
		expect(wildcardReads).toBe(6);
	});

	it("rejects a wildcard tag deprecated while the other candidates could not be read", async () => {
		let wildcardReads = 0;
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args.includes("child@>=0.0.0"))
					return Promise.reject(new Error("ETIMEDOUT"));
				// latest still names 2.0.0, which was deprecated after the first read.
				const deprecated =
					args.includes("child@*") && ++wildcardReads > 1;
				return Promise.resolve({
					stdout: JSON.stringify({
						version: "2.0.0",
						...(deprecated ? { deprecated: "use 1.0.0" } : {}),
						"dist-tags": { latest: "2.0.0" },
					}),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).rejects.toThrow('"child@>=0.0.0"');
	});

	it.each(["", "*", " * "])(
		"selects the configured tag for the requirement %j like *",
		async (requirement) => {
			// The configured tag is below the highest candidate.
			const tags = { latest: "1.0.0" };
			views({
				"*": { version: "1.0.0", "dist-tags": tags },
				">=0.0.0": [
					{ version: "1.0.0", "dist-tags": tags },
					{ version: "1.1.0", "dist-tags": tags },
				],
			});
			await expect(
				npmRegistry.resolve("child", requirement),
			).resolves.toMatchObject({ version: "1.0.0" });
		},
	);

	it.each([true, false])(
		"selects from the range when the configured tag reads as a range (npm config readable: %s)",
		async (readable) => {
			// NPM_CONFIG_TAG=1.2: npm view lists the versions 1.2 matches, and npm
			// install finds no dist-tag named 1.2.
			const tags = { latest: "1.2.2" };
			const rows = ["1.2.1", "1.2.2", "1.3.0"].map(
				(version) => ({
					version,
					"dist-tags": tags,
				}),
			);
			command.mockImplementation(
				(_file: string, args: string[]) =>
					args[0] === "config"
						? readable
							? Promise.resolve({ stdout: "1.2\n", stderr: "" })
							: Promise.reject(new Error("ENOWORKSPACES"))
						: Promise.resolve({
								stdout: JSON.stringify(
									tagRead(args)
										? rows.slice(0, 2)
										: args.includes("child@^1.0.0")
											? rows
											: rows.find((row) =>
													args.includes(`child@${row.version}`),
												),
								),
							}),
			);
			await expect(
				npmRegistry.resolve("child", "^1.0.0"),
			).resolves.toMatchObject({ version: "1.3.0" });
			// A readable range-like tag name skips the tag read entirely.
			if (readable)
				expect(
					command.mock.calls.some(([, args]) =>
						tagRead(args as string[]),
					),
				).toBe(false);
		},
	);

	it("selects from the range when the configured tag name is no dist-tag", async () => {
		// npm 10.9.0 with tag=4.0: npm view reads 4.0 as a range and reports
		// its single match 4.0.0; npm install finds no dist-tag named 4.0.
		const tags = { latest: "4.1.0" };
		const rows = ["4.0.0", "4.1.0"].map((version) => ({
			version,
			"dist-tags": tags,
		}));
		command.mockImplementation((_file: string, args: string[]) =>
			Promise.resolve({
				stdout:
					args[0] === "config"
						? "4.0\n"
						: JSON.stringify(
								tagRead(args)
									? { version: "4.0.0", "dist-tags": tags }
									: args.includes("child@^4.0.0")
										? rows
										: rows.find((row) =>
												args.includes(`child@${row.version}`),
											),
							),
			}),
		);
		await expect(
			npmRegistry.resolve("child", "^4.0.0"),
		).resolves.toMatchObject({ version: "4.1.0" });
	});

	it("keeps npm's configured tag when only another tag that shared its version moves", async () => {
		command.mockImplementation(
			(_file: string, args: string[]) => {
				// npm config names latest; next keeps moving between the reads.
				if (args[0] === "config")
					return Promise.resolve({ stdout: "latest\n" });
				const shared = { latest: "1.2.0", next: "1.2.0" };
				const moved = { latest: "1.2.0", next: "1.3.0" };
				if (tagRead(args) || args.includes("child@*"))
					return Promise.resolve({
						stdout: JSON.stringify({
							version: "1.2.0",
							"dist-tags": shared,
						}),
					});
				const rows = ["1.2.0", "1.3.0"].map((version) => ({
					version,
					"dist-tags": moved,
				}));
				const specifier = args[args.indexOf("--") + 1];
				return Promise.resolve({
					stdout: JSON.stringify(
						specifier === "child@>=0.0.0"
							? rows
							: rows.find(
									(row) => `child@${row.version}` === specifier,
								),
					),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).resolves.toMatchObject({
			version: "1.2.0",
		});
	});

	it("reads again when the named configured tag appears only in the candidate snapshot", async () => {
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args[0] === "config")
					return Promise.resolve({ stdout: "beta\n" });
				// beta is absent from every configured-tag read.
				if (tagRead(args))
					return Promise.reject(
						Object.assign(
							new Error("Command failed: npm view"),
							{
								stdout: JSON.stringify({
									error: { code: "E404" },
								}),
							},
						),
					);
				// The candidate snapshot shows beta at 1.1.0.
				const tags = { latest: "1.2.0", beta: "1.1.0" };
				const rows = ["1.1.0", "1.2.0"].map((version) => ({
					version,
					"dist-tags": tags,
				}));
				const specifier = args[args.indexOf("--") + 1];
				return Promise.resolve({
					stdout: JSON.stringify(
						specifier === "child@^1"
							? rows
							: rows.find(
									(row) => `child@${row.version}` === specifier,
								),
					),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "^1"),
		).rejects.toThrow(/registry changed/);
		// Each attempt read the configured tag again after the candidates.
		const calls = command.mock.calls.map(([, args]) =>
			tagRead(args as string[])
				? "tag"
				: (args as string[]).join(" "),
		);
		// The first disagreement started another attempt: a second candidate
		// read, followed by its own configured-tag read.
		const candidates = calls.flatMap((call, index) =>
			call.includes("child@^1") ? [index] : [],
		);
		expect(candidates.length).toBeGreaterThanOrEqual(2);
		expect(calls.slice(candidates[1]! + 1)).toContain("tag");
	});

	it("selects from the range when the configured tag names a version with no manifest", async () => {
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args[0] === "config")
					return Promise.resolve({ stdout: "latest\n" });
				// latest names 2.0.0, which npm view cannot find.
				if (tagRead(args))
					return Promise.reject(
						Object.assign(
							new Error("Command failed: npm view"),
							{
								stdout: JSON.stringify({
									error: { code: "E404" },
								}),
							},
						),
					);
				const tags = { latest: "2.0.0" };
				const rows = ["1.0.0", "1.1.0"].map((version) => ({
					version,
					"dist-tags": tags,
				}));
				const specifier = args[args.indexOf("--") + 1];
				return Promise.resolve({
					stdout: JSON.stringify(
						specifier === "child@^1.0.0"
							? rows
							: rows.find(
									(row) => `child@${row.version}` === specifier,
								),
					),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "^1.0.0"),
		).resolves.toMatchObject({ version: "1.1.0" });
	});

	it("does not prefer a version no dist-tag names when npm config is unavailable", async () => {
		// npm view read a range-like tag such as 1.2 and reported its single
		// match; no dist-tag names 1.2.3.
		const tags = { latest: "1.3.0" };
		const rows = ["1.2.3", "1.3.0"].map((version) => ({
			version,
			"dist-tags": tags,
		}));
		command.mockImplementation(
			(_file: string, args: string[]) =>
				args[0] === "config"
					? Promise.reject(
							new Error("Command failed: npm config"),
						)
					: Promise.resolve({
							stdout: JSON.stringify(
								tagRead(args)
									? { version: "1.2.3", "dist-tags": tags }
									: args.includes("child@^1")
										? rows
										: rows.find((row) =>
												args.includes(`child@${row.version}`),
											),
							),
						}),
		);
		await expect(
			npmRegistry.resolve("child", "^1"),
		).resolves.toMatchObject({
			version: "1.3.0",
		});
	});

	it("reads npm 12's single-row array as the configured tag's row", async () => {
		const tags = { next: "1.0.0", latest: "2.0.0" };
		const rows = ["1.0.0", "1.1.0"].map((version) => ({
			version,
			"dist-tags": tags,
		}));
		command.mockImplementation((_file: string, args: string[]) =>
			Promise.resolve({
				stdout:
					args[0] === "config"
						? "next\n"
						: JSON.stringify(
								// npm 12 wraps even one row in an array.
								tagRead(args)
									? [{ version: "1.0.0", "dist-tags": tags }]
									: args.includes("child@^1.0.0")
										? rows
										: [
												rows.find((row) =>
													args.includes(`child@${row.version}`),
												),
											],
							),
			}),
		);
		await expect(
			npmRegistry.resolve("child", "^1.0.0"),
		).resolves.toMatchObject({
			version: "1.0.0",
		});
	});

	it.each([true, false])(
		"reads npm's lone version for a tag name no dist-tag holds (npm config readable: %s)",
		async (readable) => {
			const rows = ["1.2.3", "1.3.0"].map((version) => ({
				version,
			}));
			command.mockImplementation(
				(_file: string, args: string[]) =>
					args[0] === "config" && !readable
						? Promise.reject(
								new Error("Command failed: npm config"),
							)
						: Promise.resolve({
								stdout:
									args[0] === "config"
										? "1.2\n"
										: JSON.stringify(
												// npm prints the lone matching version for tag=1.2.
												tagRead(args)
													? "1.2.3"
													: args.includes("child@^1")
														? rows
														: rows.find((row) =>
																args.includes(
																	`child@${row.version}`,
																),
															),
											),
							}),
			);
			await expect(
				npmRegistry.resolve("child", "^1"),
			).resolves.toMatchObject({
				version: "1.3.0",
			});
			// A readable range-like value skips the unqualified read; without it,
			// npm's bare version answer must be parsed.
			expect(
				command.mock.calls.some(([, args]) =>
					tagRead(args as string[]),
				),
			).toBe(!readable);
		},
	);

	it.each(["^1.0.0", ">=1 <2"])(
		"does not take latest for a configured tag value %s that is no dist-tag name",
		async (value) => {
			// npm 10.9 with tag=^1.0.0: npm view reads the value as a range and
			// reports 1.2.0, which latest also names.
			const tags = { latest: "1.2.0" };
			const configured = { version: "1.2.0", "dist-tags": tags };
			const rows = ["1.2.0", "2.0.0"].map((version) => ({
				version,
				"dist-tags": tags,
			}));
			command.mockImplementation(
				(_file: string, args: string[]) =>
					Promise.resolve({
						stdout:
							args[0] === "config"
								? `${value}\n`
								: JSON.stringify(
										tagRead(args) || args.includes("child@*")
											? configured
											: args.includes("child@>=0.0.0")
												? rows
												: rows.find((row) =>
														args.includes(
															`child@${row.version}`,
														),
													),
									),
					}),
			);
			await expect(
				npmRegistry.resolve("child", "*"),
			).resolves.toMatchObject({
				version: "2.0.0",
			});
		},
	);

	it("does not query npm view for a configured tag that is a range such as *", async () => {
		const rows = ["1.0.0", "1.3.0"].map((version) => ({
			version,
		}));
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args[0] === "config")
					return Promise.resolve({ stdout: "*\n" });
				// An unqualified npm view could print every version.
				if (tagRead(args))
					return Promise.reject(
						new Error("unexpected tag read"),
					);
				return Promise.resolve({
					stdout: JSON.stringify(
						args.includes("child@^1")
							? rows
							: rows.find((row) =>
									args.includes(`child@${row.version}`),
								),
					),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "^1"),
		).resolves.toMatchObject({
			version: "1.3.0",
		});
		expect(
			command.mock.calls.some(([, args]) =>
				tagRead(args as string[]),
			),
		).toBe(false);
	});

	it("prefers npm's configured tag inside a loose range like 01.x", async () => {
		const tags = { latest: "1.0.0" };
		metadata([
			{ version: "1.0.0", "dist-tags": tags },
			{ version: "1.3.0", "dist-tags": tags },
		]);
		await expect(
			npmRegistry.resolve("child", "01.x"),
		).resolves.toMatchObject({ version: "1.0.0" });
	});

	it("keeps a usable wildcard tag that a fresh read confirms after the first read failed", async () => {
		let wildcardReads = 0;
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args.includes("child@>=0.0.0"))
					return Promise.reject(new Error("ETIMEDOUT"));
				if (args.includes("child@*") && ++wildcardReads === 1)
					return Promise.reject(new Error("ETIMEDOUT"));
				return Promise.resolve({
					stdout: JSON.stringify({
						version: "2.0.0",
						"dist-tags": { latest: "2.0.0" },
					}),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).resolves.toMatchObject({ version: "2.0.0" });
		// The wildcard was read again after its first read failed.
		expect(wildcardReads).toBeGreaterThanOrEqual(2);
	});

	it("keeps a usable wildcard tag whose engines.node is empty when the other candidates cannot be read", async () => {
		command.mockImplementation(
			(_file: string, args: string[]) =>
				args.includes("child@>=0.0.0")
					? Promise.reject(new Error("ETIMEDOUT"))
					: Promise.resolve({
							stdout: JSON.stringify({
								version: "2.0.0",
								// npm-install-checks reads "" as no constraint.
								engines: { node: "" },
								"dist-tags": { latest: "2.0.0" },
							}),
						}),
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).resolves.toMatchObject({
			version: "2.0.0",
		});
	});

	it("does not choose a deprecated wildcard tag if the other candidates cannot be read", async () => {
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args.includes("child@>=0.0.0"))
					return Promise.reject(
						new Error("private npm diagnostics"),
					);
				return Promise.resolve({
					stdout: JSON.stringify({
						version: "2.0.0",
						deprecated: "use 1.0.0",
						"dist-tags": { latest: "2.0.0" },
					}),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "*"),
		).rejects.toThrow(
			'cannot resolve the runtime package "child@>=0.0.0" from the configured npm registry',
		);
		expect(
			command.mock.calls.some(
				([, args]) =>
					Array.isArray(args) && args.includes("child@2.0.0"),
			),
		).toBe(false);
	});

	it.each([
		// npm view applies .npmrc, workspace and environment settings itself.
		{ answer: "1.0.0", version: "1.0.0" },
		// npm install selects from the range alone when the tag does not exist.
		{ answer: "E404", version: "1.2.0" },
		{ answer: "EACCES", version: undefined },
		// npm 10.9 prints nothing when the package has no latest tag.
		{ answer: "empty", version: "1.2.0" },
	])(
		"reads the configured tag's version through npm view in the project ($answer)",
		async ({ answer, version }) => {
			const member = pathToFileURL(`${project}/`);
			command.mockImplementation(
				(_file: string, args: string[]) => {
					// npm 10.9.0 rejects npm config in a workspace member.
					if (args[0] === "config")
						return Promise.reject(
							Object.assign(
								new Error("Command failed: npm config"),
								{
									code: "ENOWORKSPACES",
								},
							),
						);
					if (tagRead(args) && answer === "empty")
						return Promise.resolve({ stdout: "" });
					if (tagRead(args))
						return answer === "1.0.0"
							? Promise.resolve({
									stdout: JSON.stringify({
										version: "1.0.0",
										"dist-tags": {
											lts: "1.0.0",
											latest: "1.2.0",
										},
									}),
								})
							: Promise.reject(
									Object.assign(
										new Error("Command failed: npm view"),
										{
											stdout: JSON.stringify({
												error: { code: answer },
											}),
										},
									),
								);
					// npm view reads dist-tags from the packument for every row.
					const rows = ["1.0.0", "1.1.0", "1.2.0"].map(
						(entry) => ({
							version: entry,
							...(answer === "1.0.0"
								? {
										"dist-tags": {
											lts: "1.0.0",
											latest: "1.2.0",
										},
									}
								: {}),
						}),
					);
					const specifier = args[args.indexOf("--") + 1];
					return Promise.resolve({
						stdout: JSON.stringify(
							specifier === "child@^1"
								? rows
								: rows.find(
										(row) =>
											`child@${row.version}` === specifier,
									),
						),
					});
				},
			);
			const resolved = npmRegistry.resolve(
				"child",
				"^1",
				member,
			);
			if (version)
				await expect(resolved).resolves.toMatchObject({
					version,
				});
			else
				await expect(resolved).rejects.toThrow(
					"cannot read the configured npm tag",
				);
			// npm discovers the project from the application's own directory.
			expect(command).toHaveBeenCalledWith(
				expect.any(String),
				[
					"view",
					"--json",
					"--",
					"child",
					"version",
					"dist-tags",
					"deprecated",
					"engines",
				],
				expect.objectContaining({ cwd: member }),
			);
			// npm config names the configured tag in the same project.
			expect(command).toHaveBeenCalledWith(
				"npm",
				["config", "get", "tag"],
				expect.objectContaining({ cwd: member }),
			);
			// npm config's before cutoff runs npm's own loader, from the CLI that
			// npm exec names in an empty folder; the tag read runs no exec.
			for (const args of launched) {
				expect(args[0]).not.toBe("prefix");
				if (args[0] === "exec")
					expect(args).toContain(
						"node --input-type=commonjs -p process.env.npm_execpath",
					);
			}
		},
	);

	it.each([
		{ moves: 1, version: "1.2.0" },
		{ moves: 3, version: undefined },
	])(
		"reads again when tags that shared npm's version diverge (moves=$moves)",
		async ({ moves, version }) => {
			let wildcardReads = 0;
			command.mockImplementation(
				(_file: string, args: string[]) => {
					// npm's configured tag, read again after the candidates.
					if (tagRead(args))
						return Promise.resolve({
							stdout: JSON.stringify({
								version: "1.2.0",
								"dist-tags": { latest: "1.2.0", next: "1.3.0" },
							}),
						});
					// latest and next shared 1.2.0 until next moved; a still-changing
					// registry keeps showing the shared state first.
					if (args.includes("child@*"))
						return Promise.resolve({
							stdout: JSON.stringify({
								version: "1.2.0",
								"dist-tags":
									++wildcardReads <= moves
										? { latest: "1.2.0", next: "1.2.0" }
										: { latest: "1.2.0", next: "1.3.0" },
							}),
						});
					const tags = { latest: "1.2.0", next: "1.3.0" };
					const rows = ["1.2.0", "1.3.0"].map((entry) => ({
						version: entry,
						"dist-tags": tags,
					}));
					const specifier = args[args.indexOf("--") + 1];
					return Promise.resolve({
						stdout: JSON.stringify(
							specifier === "child@>=0.0.0"
								? rows
								: rows.find(
										(row) =>
											`child@${row.version}` === specifier,
									),
						),
					});
				},
			);
			// npm does not report which of the shared tags is configured.
			const resolved = npmRegistry.resolve("child", "*");
			if (version)
				await expect(resolved).resolves.toMatchObject({
					version,
				});
			else
				await expect(resolved).rejects.toThrow(
					/registry changed/,
				);
		},
	);

	it.each([
		{ answer: "1.0.0", version: "1.0.0" },
		{ answer: "E404", version: "2.0.0" },
		{ answer: "ETIMEDOUT", version: undefined },
	])(
		"keeps npm's configured tag when the wildcard read fails ($answer)",
		async ({ answer, version }) => {
			command.mockImplementation(
				(_file: string, args: string[]) => {
					// npm config names next, which no row's dist-tags hold, so npm
					// view name reports E404; otherwise npm config is unreadable.
					if (args[0] === "config")
						return answer === "E404"
							? Promise.resolve({ stdout: "next\n", stderr: "" })
							: Promise.reject(
									new Error("Command failed: npm config"),
								);
					if (args.includes("child@*"))
						return Promise.reject(
							new Error("Command failed: npm view"),
						);
					if (tagRead(args))
						return answer === "1.0.0"
							? Promise.resolve({
									stdout: JSON.stringify({
										version: "1.0.0",
										"dist-tags": { latest: "1.0.0" },
									}),
								})
							: Promise.reject(
									Object.assign(
										new Error("Command failed: npm view"),
										{
											stdout: JSON.stringify({
												error: { code: answer },
											}),
										},
									),
								);
					// 2.0.0 is untagged; npm install prefers the configured 1.0.0.
					const rows = [
						{
							version: "1.0.0",
							"dist-tags": { latest: "1.0.0" },
						},
						{
							version: "2.0.0",
							"dist-tags": { latest: "1.0.0" },
						},
					];
					const specifier = args[args.indexOf("--") + 1];
					return Promise.resolve({
						stdout: JSON.stringify(
							specifier === "child@>=0.0.0"
								? rows
								: rows.find(
										(row) =>
											`child@${row.version}` === specifier,
									),
						),
					});
				},
			);
			const resolved = npmRegistry.resolve("child", "*");
			if (version)
				await expect(resolved).resolves.toMatchObject({
					version,
				});
			else
				await expect(resolved).rejects.toThrow(
					"cannot read the configured npm tag",
				);
		},
	);

	it.each(["=1.2.0", "v1.2.0"])(
		"reads a loose exact version %s without npm's configured tag",
		async (requirement) => {
			command.mockImplementation(
				(_file: string, args: string[]) =>
					tagRead(args)
						? Promise.reject(new Error("ETIMEDOUT"))
						: // npm reads the requested exact version and nothing else.
							args.includes(`child@${requirement}`)
							? Promise.resolve({
									stdout: JSON.stringify({ version: "1.2.0" }),
									stderr: "",
								})
							: Promise.reject(
									new Error(`unexpected ${args.join(" ")}`),
								),
			);
			await expect(
				npmRegistry.resolve("child", requirement),
			).resolves.toMatchObject({ version: "1.2.0" });
			expect(
				command.mock.calls.some(
					([, args]) =>
						// Neither npm view nor npm config reads the configured tag.
						tagRead(args as string[]) ||
						(args as string[])[0] === "config",
				),
			).toBe(false);
		},
	);

	// npm view applies no before cutoff; npm install's npm-pick-manifest
	// takes only versions published by then, the configured tag's included.
	describe("npm's before cutoff", () => {
		// npm config prints a configured date as Date#toString does.
		const cutoff = new Date(
			"2020-06-01T00:00:00.000Z",
		).toString();
		const tags = { latest: "1.1.0", beta: "1.1.0" };
		const time = {
			"1.0.0": "2020-01-01T00:00:00.000Z",
			"1.1.0": "2021-01-01T00:00:00.000Z",
		};
		const rows = [
			{ version: "1.0.0", "dist-tags": tags, time },
			{ version: "1.1.0", "dist-tags": tags, time },
		];
		const answer = (before: string) =>
			command.mockImplementation(
				(_file: string, args: string[]) => {
					if (args[0] === "config")
						return Promise.resolve({
							stdout: `${args[2] === "before" ? before : "latest"}\n`,
							stderr: "",
						});
					const specifier = args[args.indexOf("--") + 1]!;
					const version = specifier.slice("child@".length);
					const exact = rows.find(
						(row) => row.version === version,
					);
					return Promise.resolve({
						stdout: JSON.stringify(
							exact
								? {
										...exact,
										dist: {
											tarball: `https://registry.example.test/child-${version}.tgz`,
										},
									}
								: // npm view name@* reads the configured tag's row.
									["beta", "*"].includes(version) ||
									  tagRead(args)
									? rows[1]
									: rows,
						),
						stderr: "",
					});
				},
			);

		it.each([
			[cutoff, "^1.0.0", "1.0.0"],
			["null", "^1.0.0", "1.1.0"],
			[cutoff, "*", "1.0.0"],
			["null", "*", "1.1.0"],
			// A tag published after the cutoff gives way to the highest
			// earlier version below it.
			[cutoff, "beta", "1.0.0"],
			["null", "beta", "1.1.0"],
			// npm 10.9.0 (probe) prints this for before=garbage, which names no
			// date to apply.
			["Invalid Date", "^1.0.0", "1.1.0"],
		])(
			"with before=%s selects child@%s as %s",
			async (before, range, version) => {
				answer(before);
				await expect(
					npmRegistry.resolve("child", range),
				).resolves.toMatchObject({ version });
			},
		);
	});

	describe("npm's before cutoff in other layouts", () => {
		const cutoff = new Date("2020-06-01T00:00:00.000Z");
		const time = {
			"1.0.0-beta.1": "2020-01-01T00:00:00.000Z",
			"1.0.0": "2020-01-01T00:00:00.000Z",
			"1.1.0": "2021-01-01T00:00:00.000Z",
			"1.2.0": "2021-02-01T00:00:00.000Z",
		};
		const viewed = (specifier: string) =>
			specifier.slice("child@".length);
		const reply = (value: unknown) =>
			Promise.resolve({
				stdout: JSON.stringify(value),
				stderr: "",
			});

		it("dates candidates from npm 12's array-wrapped time read", async () => {
			const rows = ["1.0.0", "1.1.0"].map((version) => ({
				version,
				"dist-tags": { latest: "1.1.0" },
			}));
			command.mockImplementation(
				(_file: string, args: string[]) => {
					if (args[0] === "config")
						return Promise.resolve({
							stdout: `${args[2] === "before" ? cutoff.toString() : "latest"}\n`,
							stderr: "",
						});
					const separator = args.indexOf("--");
					const version = viewed(args[separator + 1]!);
					// The head read times out, so the times are read alone.
					if (version === "*")
						return Promise.reject(new Error("ETIMEDOUT"));
					// npm 12 wraps even one version's answer in an array.
					if (args[separator + 2] === "time")
						return reply([time]);
					return reply(
						version === ">=0.0.0"
							? rows
							: rows.find((row) => row.version === version),
					);
				},
			);
			await expect(
				npmRegistry.resolve("child", "*"),
			).resolves.toMatchObject({ version: "1.0.0" });
		});

		it("selects a release from a registry that lists no publication times", async () => {
			const row = {
				version: "1.0.0",
				"dist-tags": { latest: "1.0.0" },
			};
			command.mockImplementation(
				(_file: string, args: string[]) => {
					if (args[0] === "config")
						return Promise.resolve({
							stdout: `${args[2] === "before" ? cutoff.toString() : "latest"}\n`,
							stderr: "",
						});
					const separator = args.indexOf("--");
					const version = viewed(args[separator + 1]!);
					// The head read times out, so the times are read alone.
					if (version === "*")
						return Promise.reject(new Error("ETIMEDOUT"));
					// npm 10.9.0's view prints nothing for a field the
					// packument lacks, and reports E404 only for no match.
					if (args[separator + 2] === "time")
						return Promise.resolve({ stdout: "", stderr: "" });
					return reply(row);
				},
			);
			await expect(
				npmRegistry.resolve("child", "*"),
			).resolves.toMatchObject({ version: "1.0.0" });
		});

		it("selects a prerelease tag target when the package has no stable release", async () => {
			const tags = { latest: "1.0.0-beta.1" };
			const row = {
				version: "1.0.0-beta.1",
				"dist-tags": tags,
				time,
			};
			command.mockImplementation(
				(_file: string, args: string[]) => {
					if (args[0] === "config")
						return Promise.resolve({
							stdout: `${args[2] === "before" ? cutoff.toString() : "latest"}\n`,
							stderr: "",
						});
					const version = viewed(args[args.indexOf("--") + 1]!);
					// npm view lists the prerelease for the configured tag, for
					// itself, or for a range semver does not collapse to "*";
					// >=0.0.0, alone or with the prerelease, matches no stable
					// version (E404).
					return version === "*" ||
						version === "1.0.0-beta.1" ||
						version.startsWith(">=0.0.0-0 ||")
						? reply(row)
						: Promise.reject(new Error("E404"));
				},
			);
			await expect(
				npmRegistry.resolve("child", "*"),
			).resolves.toMatchObject({
				version: "1.0.0-beta.1",
			});
		});

		it("does not take a prerelease tag target alone when the candidates time out", async () => {
			// 1.1.0 is usable, and npm would prefer it to the deprecated tag
			// target, but only the candidate read lists it.
			const row = {
				version: "1.0.0-beta.1",
				"dist-tags": { latest: "1.0.0-beta.1" },
				deprecated: "use 1.1.0",
				time,
			};
			command.mockImplementation(
				(_file: string, args: string[]) => {
					if (args[0] === "config")
						return Promise.resolve({
							stdout: `${args[2] === "before" ? cutoff.toString() : "latest"}\n`,
							stderr: "",
						});
					const version = viewed(args[args.indexOf("--") + 1]!);
					return version === "*" || version === "1.0.0-beta.1"
						? reply(row)
						: Promise.reject(new Error("ETIMEDOUT"));
				},
			);
			await expect(
				npmRegistry.resolve("child", ">=1.0.0-0 <2"),
			).rejects.toThrow();
		});

		it("selects a prerelease tag target beside a stable release published after the cutoff", async () => {
			const tags = { latest: "2.0.0-rc.1" };
			const dated = {
				"1.0.0": "2021-01-01T00:00:00.000Z",
				"2.0.0-rc.1": "2020-01-01T00:00:00.000Z",
			};
			const stable = {
				version: "1.0.0",
				"dist-tags": tags,
				time: dated,
			};
			const pre = {
				version: "2.0.0-rc.1",
				"dist-tags": tags,
				time: dated,
			};
			command.mockImplementation(
				(_file: string, args: string[]) => {
					if (args[0] === "config")
						return Promise.resolve({
							stdout: `${args[2] === "before" ? cutoff.toString() : "latest"}\n`,
							stderr: "",
						});
					const version = viewed(args[args.indexOf("--") + 1]!);
					if (version === "*" || version === "2.0.0-rc.1")
						return reply({
							...pre,
							dist: {
								tarball:
									"https://registry.example.test/child.tgz",
							},
						});
					// semver collapses ">=0.0.0 || 2.0.0-rc.1" to "*", without the
					// prerelease; ">=0.0.0-0 || 2.0.0-rc.1" keeps it.
					return reply(
						version.startsWith(">=0.0.0-0")
							? [stable, pre]
							: [stable],
					);
				},
			);
			await expect(
				npmRegistry.resolve("child", "*"),
			).resolves.toMatchObject({
				version: "2.0.0-rc.1",
			});
		});

		it("takes the configured tag from npm view when npm config cannot name it", async () => {
			vi.stubEnv("npm_config_before", "2020-06-01");
			// tag=next names 1.0.0, below the highest eligible 1.1.0.
			const tags = { latest: "1.1.0", next: "1.0.0" };
			const dated = {
				"1.0.0": "2020-01-01T00:00:00.000Z",
				"1.1.0": "2020-02-01T00:00:00.000Z",
			};
			const rows = ["1.0.0", "1.1.0"].map((version) => ({
				version,
				"dist-tags": tags,
				time: dated,
			}));
			command.mockImplementation(
				(_file: string, args: string[]) => {
					// npm config rejects the workspace; npm view applies tag=next.
					if (args[0] === "config")
						return Promise.reject(
							new Error("Command failed: npm config"),
						);
					const version = viewed(args[args.indexOf("--") + 1]!);
					const exact = rows.find(
						(row) => row.version === version,
					);
					return reply(
						version === "*"
							? rows[0]
							: exact
								? {
										...exact,
										dist: {
											tarball:
												"https://registry.example.test/child.tgz",
										},
									}
								: rows,
					);
				},
			);
			await expect(
				npmRegistry.resolve("child", "^1.0.0"),
			).resolves.toMatchObject({ version: "1.0.0" });
		});

		it("selects from one registry state when the tag moves between the reads", async () => {
			const dated = {
				"1.0.0": "2020-01-01T00:00:00.000Z",
				"1.1.0": "2020-02-01T00:00:00.000Z",
				"1.2.0": "2020-03-01T00:00:00.000Z",
			};
			// The first tag read sees next at a deprecated 1.0.0; every later read
			// sees next at 1.1.0 and 1.0.0 usable. Neither state picks 1.0.0.
			let reads = 0;
			command.mockImplementation(
				(_file: string, args: string[]) => {
					if (args[0] === "config")
						return Promise.resolve({
							stdout: `${args[2] === "before" ? cutoff.toString() : "next"}\n`,
							stderr: "",
						});
					const first = reads++ === 0;
					const tags = {
						latest: "1.2.0",
						next: first ? "1.0.0" : "1.1.0",
					};
					const version = viewed(args[args.indexOf("--") + 1]!);
					const rows = Object.keys(dated).map((entry) => ({
						version: entry,
						"dist-tags": tags,
						time: dated,
						// The move lifts 1.0.0's deprecation.
						...(first && entry === "1.0.0"
							? { deprecated: "use 1.1.0" }
							: {}),
					}));
					return reply(
						version === "*"
							? rows.find((row) => row.version === tags.next)
							: (rows.find((row) => row.version === version) ??
									rows),
					);
				},
			);
			await expect(
				npmRegistry.resolve("child", "^1.0.0"),
			).resolves.toMatchObject({ version: "1.1.0" });
		});

		it("takes the configured tag from the candidates when the tag read fails", async () => {
			const tags = { latest: "1.1.0", next: "1.0.0" };
			const dated = {
				"1.0.0": "2020-01-01T00:00:00.000Z",
				"1.1.0": "2020-02-01T00:00:00.000Z",
			};
			const rows = ["1.0.0", "1.1.0"].map((version) => ({
				version,
				"dist-tags": tags,
			}));
			command.mockImplementation(
				(_file: string, args: string[]) => {
					if (args[0] === "config")
						return Promise.resolve({
							stdout: `${args[2] === "before" ? cutoff.toString() : "next"}\n`,
							stderr: "",
						});
					const version = viewed(args[args.indexOf("--") + 1]!);
					// npm view child@* times out; the other reads succeed.
					if (version === "*")
						return Promise.reject(new Error("ETIMEDOUT"));
					const exact = rows.find(
						(row) => row.version === version,
					);
					return reply(
						exact
							? args.includes("time")
								? dated
								: {
										...exact,
										time: dated,
										dist: {
											tarball:
												"https://registry.example.test/child.tgz",
										},
									}
							: rows,
					);
				},
			);
			await expect(
				npmRegistry.resolve("child", "^1.0.0"),
			).resolves.toMatchObject({ version: "1.0.0" });
		});

		it.each([
			{ moves: false, version: "2.0.0-rc.1" },
			// next names the stable release by the second candidate read.
			{ moves: true, version: "1.0.0" },
		])(
			"reads a prerelease tag target that only the candidates' tags name (moves: $moves)",
			async ({ moves, version }) => {
				let target = "2.0.0-rc.1";
				const dated = {
					"1.0.0": "2020-01-01T00:00:00.000Z",
					"2.0.0-rc.1": "2020-02-01T00:00:00.000Z",
				};
				const row = (selected: string) => ({
					version: selected,
					"dist-tags": { latest: "1.0.0", next: target },
				});
				command.mockImplementation(
					(_file: string, args: string[]) => {
						if (args[0] === "config")
							return Promise.resolve({
								stdout: `${args[2] === "before" ? cutoff.toString() : "next"}\n`,
								stderr: "",
							});
						const request = viewed(
							args[args.indexOf("--") + 1]!,
						);
						// npm view child@* times out; the other reads succeed.
						if (request === "*")
							return Promise.reject(new Error("ETIMEDOUT"));
						if (request in dated)
							return reply(
								args.includes("time")
									? dated
									: {
											...row(request),
											time: dated,
											dist: {
												tarball:
													"https://registry.example.test/child.tgz",
											},
										},
							);
						// npm view omits a prerelease that the range does not name.
						if (!request.includes("||"))
							return reply([row("1.0.0")]);
						if (moves) target = "1.0.0";
						return reply([row("1.0.0"), row("2.0.0-rc.1")]);
					},
				);
				await expect(
					npmRegistry.resolve("child", "*"),
				).resolves.toMatchObject({ version });
			},
		);

		it.each([
			{ listed: "2020-06-01T00:00:00.500Z", version: "1.1.0" },
			// npm config get alone prints the cutoff without milliseconds.
			{ listed: undefined, version: "1.0.0" },
		])(
			"keeps the cutoff's milliseconds from npm's JSON listing ($listed)",
			async ({ listed, version }) => {
				const tags = { latest: "1.1.0" };
				const dated = {
					"1.0.0": "2020-01-01T00:00:00.000Z",
					"1.1.0": "2020-06-01T00:00:00.300Z",
				};
				const rows = ["1.0.0", "1.1.0"].map((entry) => ({
					version: entry,
					"dist-tags": tags,
					time: dated,
					dist: {
						tarball: "https://registry.example.test/child.tgz",
					},
				}));
				command.mockImplementation(
					(_file: string, args: string[]) => {
						if (args[1] === "list")
							return listed
								? reply({ before: listed, tag: "latest" })
								: Promise.reject(new Error("ETIMEDOUT"));
						if (args[0] === "config")
							return Promise.resolve({
								stdout: `${args[2] === "before" ? cutoff.toString() : "latest"}\n`,
								stderr: "",
							});
						const request = viewed(
							args[args.indexOf("--") + 1]!,
						);
						return reply(
							request === "*"
								? rows[1]
								: (rows.find((row) => row.version === request) ??
										rows),
						);
					},
				);
				await expect(
					npmRegistry.resolve("child", "^1.0.0"),
				).resolves.toMatchObject({ version });
			},
		);

		it.each([
			{ failure: "E404", recovers: true },
			{ failure: "ETIMEDOUT", recovers: false },
		])(
			"selects again when the version read for its times is gone ($failure)",
			async ({ failure, recovers }) => {
				let published = ["1.0.0", "1.1.0"];
				const dated = {
					"1.0.0": "2020-01-01T00:00:00.000Z",
					"1.1.0": "2020-02-01T00:00:00.000Z",
				};
				command.mockImplementation(
					(_file: string, args: string[]) => {
						if (args[0] === "config")
							return Promise.resolve({
								stdout: `${args[2] === "before" ? cutoff.toString() : "latest"}\n`,
								stderr: "",
							});
						const request = viewed(
							args[args.indexOf("--") + 1]!,
						);
						if (request === "*")
							return Promise.reject(new Error("ETIMEDOUT"));
						if (request === "1.0.0") {
							published = ["1.1.0"];
							return Promise.reject(
								Object.assign(new Error(failure), {
									stdout: JSON.stringify({
										error: { code: failure },
									}),
								}),
							);
						}
						const rows = published.map((version) => ({
							version,
							"dist-tags": { latest: "1.1.0" },
						}));
						if (request !== "1.1.0") return reply(rows);
						return reply(
							args.includes("dist.tarball") ||
								!args.includes("time") ||
								args.includes("version")
								? {
										...rows.at(-1),
										time: dated,
										dist: {
											tarball:
												"https://registry.example.test/child.tgz",
										},
									}
								: dated,
						);
					},
				);
				const resolving = npmRegistry.resolve("child", "^1.0.0");
				if (recovers)
					await expect(resolving).resolves.toMatchObject({
						version: "1.1.0",
					});
				else await expect(resolving).rejects.toThrow();
			},
		);

		it("reads again when the pick's own row dates it after the cutoff", async () => {
			// 1.2.0 was published after the first time read, which lists no time
			// for it; its own row, and the next time read, date it.
			// npm's configured tag names a version outside the range, whose row
			// carries the times.
			const tags = { latest: "1.1.0", other: "0.9.0" };
			const early = {
				"0.9.0": "2019-01-01T00:00:00.000Z",
				"1.0.0": "2020-01-01T00:00:00.000Z",
				"1.1.0": "2020-02-01T00:00:00.000Z",
			};
			const all = {
				...early,
				"1.2.0": "2021-01-01T00:00:00.000Z",
			};
			let heads = 0;
			const rows = ["1.0.0", "1.1.0", "1.2.0"].map(
				(version) => ({
					version,
					"dist-tags": tags,
				}),
			);
			command.mockImplementation(
				(_file: string, args: string[]) => {
					if (args[0] === "config")
						return Promise.resolve({
							stdout: `${args[2] === "before" ? cutoff.toString() : "other"}\n`,
							stderr: "",
						});
					const version = viewed(args[args.indexOf("--") + 1]!);
					if (version === "*")
						return reply({
							version: "0.9.0",
							"dist-tags": tags,
							time: heads++ === 0 ? early : all,
						});
					const exact = rows.find(
						(row) => row.version === version,
					);
					return reply(
						exact
							? {
									...exact,
									time: all,
									dist: {
										tarball:
											"https://registry.example.test/child.tgz",
									},
								}
							: rows,
					);
				},
			);
			await expect(
				npmRegistry.resolve("child", "^1.0.0"),
			).resolves.toMatchObject({ version: "1.1.0" });
			expect(heads).toBe(2);
		});

		it.each(["1.0.0", undefined])(
			"selects again when its pick was unpublished (left: %s)",
			async (left) => {
				// 1.1.0 is gone once its own row is read.
				let published = ["1.0.0", "1.1.0"];
				const missing = () =>
					Promise.reject(
						Object.assign(
							new Error("Command failed: npm view"),
							{
								stdout: JSON.stringify({
									error: { code: "E404" },
								}),
							},
						),
					);
				command.mockImplementation(
					(_file: string, args: string[]) => {
						if (args[0] === "config")
							return Promise.resolve({
								stdout: "null\n",
								stderr: "",
							});
						const separator = args.indexOf("--");
						const version = args[separator + 1]!.slice(
							"child@".length,
						);
						if (version === "1.1.0")
							published = left ? [left] : [];
						const rows = published.map((entry) => ({
							version: entry,
							"dist-tags": { latest: published.at(-1)! },
						}));
						const tagged = version === "" || version === "*";
						const found = tagged
							? rows.at(-1)
							: version.startsWith("^")
								? rows
								: rows.find((row) => row.version === version);
						return found === undefined || rows.length === 0
							? missing()
							: reply(found);
					},
				);
				const resolving = npmRegistry.resolve("child", "^1.0.0");
				if (left)
					await expect(resolving).resolves.toMatchObject({
						version: left,
					});
				// The planner can then omit an optional edge.
				else
					await expect(resolving).rejects.toBeInstanceOf(
						RegistryNotFound,
					);
			},
		);

		it("reads npm's empty answer for a missing tag as no version", async () => {
			// npm 10.9.0 exits with 0 and prints nothing for a missing latest tag.
			command.mockImplementation(
				(_file: string, args: string[]) =>
					Promise.resolve({
						stdout: args[0] === "config" ? "null\n" : "\n",
						stderr: "",
					}),
			);
			await expect(
				npmRegistry.resolve("child", "latest", undefined, true),
			).rejects.toBeInstanceOf(NoEligibleVersion);
			command.mockImplementation(
				(_file: string, args: string[]) =>
					Promise.resolve({
						stdout: args[0] === "config" ? "null\n" : "{",
						stderr: "",
					}),
			);
			await expect(
				npmRegistry.resolve("child", "latest", undefined, true),
			).rejects.not.toBeInstanceOf(NoEligibleVersion);
		});

		it("reports the registry's E404 apart from other failures", async () => {
			command.mockImplementation(
				(_file: string, args: string[]) =>
					args[0] === "config"
						? Promise.resolve({ stdout: "null\n", stderr: "" })
						: Promise.reject(
								Object.assign(
									new Error("Command failed: npm view"),
									{
										stdout: JSON.stringify({
											error: { code: "E404" },
										}),
									},
								),
							),
			);
			await expect(
				npmRegistry.resolve("child", "1.0.0"),
			).rejects.toBeInstanceOf(RegistryNotFound);
			command.mockImplementation(
				(_file: string, args: string[]) =>
					args[0] === "config"
						? Promise.resolve({ stdout: "null\n", stderr: "" })
						: Promise.reject(new Error("ETIMEDOUT")),
			);
			await expect(
				npmRegistry.resolve("child", "1.0.0"),
			).rejects.not.toBeInstanceOf(RegistryNotFound);
		});

		it.each([true, false])(
			"reads a lone prerelease that latest names as eligible unless deprecated (deprecated: %s)",
			async (deprecated) => {
				const row = {
					version: "1.0.0-rc.1",
					"dist-tags": { latest: "1.0.0-rc.1" },
					...(deprecated ? { deprecated: "Use 2." } : {}),
				};
				command.mockImplementation(
					(_file: string, args: string[]) =>
						args[0] === "config"
							? Promise.resolve({
									stdout: `${args[2] === "before" ? "null" : "latest"}\n`,
									stderr: "",
								})
							: reply(
									viewed(args[args.indexOf("--") + 1]!) === "*"
										? row
										: [row],
								),
				);
				const resolving = npmRegistry.resolve("child", "*");
				// npm-pick-manifest skips a deprecated default tag and leaves
				// prereleases out of *, so an optional edge can be omitted.
				if (deprecated)
					await expect(resolving).rejects.toBeInstanceOf(
						NoEligibleVersion,
					);
				else
					await expect(resolving).resolves.toMatchObject({
						version: "1.0.0-rc.1",
					});
			},
		);

		it("reports a range whose versions all follow the cutoff as no eligible version", async () => {
			const tags = { latest: "1.1.0" };
			const dated = { "1.1.0": "2021-01-01T00:00:00.000Z" };
			const row = {
				version: "1.1.0",
				"dist-tags": tags,
				time: dated,
			};
			command.mockImplementation(
				(_file: string, args: string[]) =>
					args[0] === "config"
						? Promise.resolve({
								stdout: `${args[2] === "before" ? cutoff.toString() : "latest"}\n`,
								stderr: "",
							})
						: reply(
								viewed(args[args.indexOf("--") + 1]!) === "*"
									? row
									: [row],
							),
			);
			await expect(
				npmRegistry.resolve("child", "^1.0.0", undefined, true),
			).rejects.toBeInstanceOf(NoEligibleVersion);
		});

		it("keeps a candidate whose publication time the registry does not list", async () => {
			const tags = { latest: "1.1.0" };
			// npm-pick-manifest takes a version without a time as published in time.
			const dated = { "1.1.0": "2021-01-01T00:00:00.000Z" };
			const rows = ["1.0.0", "1.1.0"].map((version) => ({
				version,
				"dist-tags": tags,
			}));
			command.mockImplementation(
				(_file: string, args: string[]) => {
					if (args[0] === "config")
						return Promise.resolve({
							stdout: `${args[2] === "before" ? cutoff.toString() : "latest"}\n`,
							stderr: "",
						});
					const version = viewed(args[args.indexOf("--") + 1]!);
					const exact = rows.find(
						(row) => row.version === version,
					);
					return reply(
						version === "*"
							? { ...rows[1], time: dated }
							: exact
								? {
										...exact,
										time: dated,
										dist: {
											tarball:
												"https://registry.example.test/child.tgz",
										},
									}
								: rows,
					);
				},
			);
			await expect(
				npmRegistry.resolve("child", "^1.0.0"),
			).resolves.toMatchObject({ version: "1.0.0" });
		});

		it("reads publication times once, not with every candidate row", async () => {
			const tags = { latest: "1.1.0" };
			const rows = ["1.0.0", "1.1.0"].map((version) => ({
				version,
				"dist-tags": tags,
			}));
			command.mockImplementation(
				(_file: string, args: string[]) => {
					if (args[0] === "config")
						return Promise.resolve({
							stdout: `${args[2] === "before" ? cutoff.toString() : "latest"}\n`,
							stderr: "",
						});
					const version = viewed(args[args.indexOf("--") + 1]!);
					const exact = rows.find(
						(row) => row.version === version,
					);
					return reply(
						version === "*"
							? { ...rows[1], time }
							: exact
								? {
										...exact,
										time,
										dist: {
											tarball:
												"https://registry.example.test/child.tgz",
										},
									}
								: rows,
					);
				},
			);
			await expect(
				npmRegistry.resolve("child", "^1.0.0"),
			).resolves.toMatchObject({ version: "1.0.0" });
			const timed = command.mock.calls.filter(
				([, args]) =>
					(args as string[])[0] === "view" &&
					(args as string[]).includes("time"),
			);
			expect(timed).toHaveLength(1);
			expect(timed[0]![1]).toContain("child@*");
		});

		it("reads again when an explicit tag's full row names another target than its read", async () => {
			let tagged = "1.1.0";
			command.mockImplementation(
				(_file: string, args: string[]) => {
					if (args[0] === "config")
						return Promise.resolve({
							stdout: `${args[2] === "before" ? cutoff.toString() : "latest"}\n`,
							stderr: "",
						});
					const version = viewed(args[args.indexOf("--") + 1]!);
					const tags = { latest: "1.0.0", beta: tagged };
					const row = (v: string) => ({
						version: v,
						"dist-tags": tags,
						time,
					});
					if (version === "*") return reply(row("1.0.0"));
					if (version === "beta") return reply(row(tagged));
					// The full row of the pick shows beta moved since it was read.
					if (version === "1.0.0") {
						tagged = "1.2.0";
						return reply({
							...row("1.0.0"),
							"dist-tags": { latest: "1.0.0", beta: "1.2.0" },
							dist: {
								tarball:
									"https://registry.example.test/child.tgz",
							},
						});
					}
					return reply(
						[row("1.0.0"), row("1.1.0"), row("1.2.0")].filter(
							({ version: v }) =>
								// The fallback reads "<=" the tag's target.
								v.localeCompare(
									version.replace(/^<=/, ""),
									undefined,
									{
										numeric: true,
									},
								) <= 0,
						),
					);
				},
			);
			await expect(
				npmRegistry.resolve("child", "beta"),
			).resolves.toMatchObject({ version: "1.0.0" });
			// The selection ran again after the full row contradicted its tag read.
			expect(
				command.mock.calls.filter(([, args]) =>
					(args as string[]).includes("child@beta"),
				),
			).toHaveLength(2);
		});

		it.each([
			"before=2020-06-01",
			// ini 5.0.0's rules: an inline comment, quotes, and a section.
			"before = 2020-06-01T00:00:00.000Z # freeze",
			"before=2020-06-01 ; freeze",
			'"before"="2020-06-01"',
			"before=${CUTOFF}",
			"before=2020-06-01\n[section]\nbefore=2022-01-01",
			"environment",
			"environment's other spelling",
			// npm 10.9.0 skips an empty environment value.
			"before=2020-06-01\n; beside an empty environment value",
		] as const)(
			"applies a cutoff from the %s when npm config rejects the workspace",
			async (layer) => {
				const root = await realpath(
					await mkdtemp(
						join(tmpdir(), "yandex-npm-before-layer-"),
					),
				);
				try {
					vi.stubEnv("CUTOFF", "2020-06-01");
					if (layer.endsWith("empty environment value"))
						vi.stubEnv("NPM_CONFIG_BEFORE", "");
					if (layer === "environment's other spelling")
						vi.stubEnv("NPM_CONFIG_BEFORE", "");
					if (layer.startsWith("environment"))
						vi.stubEnv("npm_config_before", "2020-06-01");
					else
						await writeFile(
							join(root, ".npmrc"),
							`workspace=app\n${layer}\n`,
						);
					const app = join(root, "app");
					await mkdir(app);
					// npm 10.9.0 reads the workspace root's .npmrc and ignores a
					// member's own, here with a later date.
					await writeFile(
						join(root, "package.json"),
						JSON.stringify({
							name: "root",
							workspaces: ["app"],
						}),
					);
					await writeFile(
						join(app, "package.json"),
						JSON.stringify({ name: "app", version: "1.0.0" }),
					);
					await writeFile(
						join(app, ".npmrc"),
						"before=2022-01-01\n",
					);
					const tags = { latest: "1.1.0" };
					const rows = ["1.0.0", "1.1.0"].map((version) => ({
						version,
						"dist-tags": tags,
						time,
					}));
					command.mockImplementation(
						(_file: string, args: string[]) => {
							// npm 10.9.0 rejects npm config under a workspace setting.
							if (args[0] === "config")
								return Promise.reject(
									Object.assign(
										new Error("Command failed: npm config"),
										{
											code: "ENOWORKSPACES",
										},
									),
								);
							const version = viewed(
								args[args.indexOf("--") + 1]!,
							);
							const exact = rows.find(
								(row) => row.version === version,
							);
							return reply(
								version === "*"
									? rows[1]
									: exact
										? {
												...exact,
												dist: {
													tarball:
														"https://registry.example.test/child.tgz",
												},
											}
										: rows,
							);
						},
					);
					await expect(
						npmRegistry.resolve(
							"child",
							"^1.0.0",
							pathToFileURL(`${app}/`),
						),
					).resolves.toMatchObject({ version: "1.0.0" });
				} finally {
					await rm(root, { recursive: true, force: true });
				}
			},
		);

		it("reads the cutoff from the global config under the prefix that a workspace names", async () => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-npm-before-prefix-"),
				),
			);
			try {
				// npm 10.9.0 (probe) derives the global config from the prefix.
				vi.stubEnv("npm_config_globalconfig", undefined);
				const app = join(root, "app");
				await mkdir(join(app, "toolchain/etc"), {
					recursive: true,
				});
				await writeFile(
					join(root, "package.json"),
					JSON.stringify({ name: "root", workspaces: ["app"] }),
				);
				await writeFile(join(app, "package.json"), "{}");
				await writeFile(
					join(root, ".npmrc"),
					"workspace=app\nprefix=./toolchain\n",
				);
				await writeFile(
					join(app, "toolchain/etc/npmrc"),
					"before=2020-06-01\n",
				);
				const rows = ["1.0.0", "1.1.0"].map((version) => ({
					version,
					"dist-tags": { latest: "1.1.0" },
					time,
					dist: {
						tarball: "https://registry.example.test/child.tgz",
					},
				}));
				command.mockImplementation(
					(_file: string, args: string[]) => {
						if (args[0] === "config")
							return Promise.reject(new Error("ENOWORKSPACES"));
						const request = viewed(
							args[args.indexOf("--") + 1]!,
						);
						return reply(
							request === "*"
								? rows[1]
								: (rows.find((row) => row.version === request) ??
										rows),
						);
					},
				);
				await expect(
					npmRegistry.resolve(
						"child",
						"^1.0.0",
						pathToFileURL(`${app}/`),
					),
				).resolves.toMatchObject({ version: "1.0.0" });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		});

		it.each([
			// The temporary folder sits in a workspace whose config names a shell
			// that does not exist.
			{ setting: "TMPDIR" },
			// Node may default to ES modules for code it is given.
			{ setting: "NODE_OPTIONS" },
		])(
			"finds npm and its cutoff under the $setting setting",
			async ({ setting }) => {
				const root = await realpath(
					await mkdtemp(
						join(tmpdir(), "yandex-npm-before-isolated-"),
					),
				);
				try {
					const app = join(root, "app");
					await mkdir(join(root, "tmp"), { recursive: true });
					await mkdir(app);
					await writeFile(
						join(root, "package.json"),
						JSON.stringify({
							name: "root",
							workspaces: ["app"],
						}),
					);
					await writeFile(join(app, "package.json"), "{}");
					await writeFile(
						join(root, ".npmrc"),
						`workspace=app\nbefore=2020-06-01\n${
							setting === "TMPDIR"
								? "script-shell=/nonexistent/shell\n"
								: ""
						}`,
					);
					if (setting === "TMPDIR")
						vi.stubEnv("TMPDIR", join(root, "tmp"));
					else
						vi.stubEnv(
							"NODE_OPTIONS",
							"--experimental-default-type=module",
						);
					const rows = ["1.0.0", "1.1.0"].map((version) => ({
						version,
						"dist-tags": { latest: "1.1.0" },
						time,
						dist: {
							tarball: "https://registry.example.test/child.tgz",
						},
					}));
					command.mockImplementation(
						(_file: string, args: string[]) => {
							if (args[0] === "config")
								return Promise.reject(
									new Error("ENOWORKSPACES"),
								);
							const request = viewed(
								args[args.indexOf("--") + 1]!,
							);
							return reply(
								request === "*"
									? rows[1]
									: (rows.find(
											(row) => row.version === request,
										) ?? rows),
							);
						},
					);
					await expect(
						npmRegistry.resolve(
							"child",
							"^1.0.0",
							pathToFileURL(`${app}/`),
						),
					).resolves.toMatchObject({ version: "1.0.0" });
				} finally {
					await rm(root, { recursive: true, force: true });
				}
			},
		);

		it("finds npm while the user config selects a workspace", async () => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-npm-before-user-workspace-"),
				),
			);
			try {
				// The user config selects the workspace and sets the cutoff.
				await writeFile(
					join(project, "user.npmrc"),
					"workspace=app\nbefore=2020-06-01\n",
				);
				const app = join(root, "app");
				await mkdir(app);
				await writeFile(
					join(root, "package.json"),
					JSON.stringify({ name: "root", workspaces: ["app"] }),
				);
				await writeFile(join(app, "package.json"), "{}");
				const rows = ["1.0.0", "1.1.0"].map((version) => ({
					version,
					"dist-tags": { latest: "1.1.0" },
					time,
					dist: {
						tarball: "https://registry.example.test/child.tgz",
					},
				}));
				command.mockImplementation(
					(_file: string, args: string[]) => {
						if (args[0] === "config")
							return Promise.reject(new Error("ENOWORKSPACES"));
						const request = viewed(
							args[args.indexOf("--") + 1]!,
						);
						return reply(
							request === "*"
								? rows[1]
								: (rows.find((row) => row.version === request) ??
										rows),
						);
					},
				);
				await expect(
					npmRegistry.resolve(
						"child",
						"^1.0.0",
						pathToFileURL(`${app}/`),
					),
				).resolves.toMatchObject({ version: "1.0.0" });
			} finally {
				await rm(join(project, "user.npmrc"), { force: true });
				await rm(root, { recursive: true, force: true });
			}
		});

		it("passes over an ancestor manifest npm cannot parse while finding the workspace root", async () => {
			const root = await realpath(
				await mkdtemp(
					join(tmpdir(), "yandex-npm-before-bad-manifest-"),
				),
			);
			try {
				const app = join(root, "packages/app");
				await mkdir(app, { recursive: true });
				await writeFile(
					join(root, "package.json"),
					JSON.stringify({
						name: "root",
						workspaces: ["packages/app"],
					}),
				);
				await writeFile(
					join(root, "packages/package.json"),
					"{",
				);
				await writeFile(join(app, "package.json"), "{}");
				await writeFile(
					join(root, ".npmrc"),
					"workspace=packages/app\nbefore=2020-06-01\n",
				);
				const rows = ["1.0.0", "1.1.0"].map((version) => ({
					version,
					"dist-tags": { latest: "1.1.0" },
					time,
					dist: {
						tarball: "https://registry.example.test/child.tgz",
					},
				}));
				command.mockImplementation(
					(_file: string, args: string[]) => {
						if (args[0] === "config")
							return Promise.reject(new Error("ENOWORKSPACES"));
						const request = viewed(
							args[args.indexOf("--") + 1]!,
						);
						return reply(
							request === "*"
								? rows[1]
								: (rows.find((row) => row.version === request) ??
										rows),
						);
					},
				);
				await expect(
					npmRegistry.resolve(
						"child",
						"^1.0.0",
						pathToFileURL(`${app}/`),
					),
				).resolves.toMatchObject({ version: "1.0.0" });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		});

		it.each([
			{ environment: {}, applied: true },
			// An inherited workspace selection would make npm's global mode fail.
			{
				environment: { npm_config_workspace: "app" },
				applied: true,
			},
			{
				environment: { NPM_CONFIG_WORKSPACES: "true" },
				applied: true,
			},
		])(
			"lets npm expand the environment's cutoff outside the workspace ($environment)",
			async ({ environment, applied }) => {
				const root = await realpath(
					await mkdtemp(
						join(tmpdir(), "yandex-npm-before-env-"),
					),
				);
				try {
					vi.stubEnv("npm_config_before", "${CUT}");
					vi.stubEnv("CUT", "2020-06-01T00:00:00.500Z");
					for (const [name, value] of Object.entries(
						environment as Record<string, string>,
					))
						vi.stubEnv(name, value);
					const app = join(root, "app");
					await mkdir(app);
					await writeFile(
						join(root, "package.json"),
						JSON.stringify({
							name: "root",
							workspaces: ["app"],
						}),
					);
					await writeFile(join(app, "package.json"), "{}");
					await writeFile(
						join(root, ".npmrc"),
						"workspace=app\n",
					);
					const dated = {
						"1.0.0": "2020-01-01T00:00:00.000Z",
						"1.1.0": "2020-06-01T00:00:00.250Z",
						"1.2.0": "2021-01-01T00:00:00.000Z",
					};
					const rows = Object.keys(dated).map((version) => ({
						version,
						"dist-tags": { latest: "1.2.0" },
						time: dated,
						dist: {
							tarball: "https://registry.example.test/child.tgz",
						},
					}));
					command.mockImplementation(
						(_file: string, args: string[]) => {
							// The project's own read meets the workspace.
							if (args[0] === "config")
								return Promise.reject(
									new Error("ENOWORKSPACES"),
								);
							const request = viewed(
								args[args.indexOf("--") + 1]!,
							);
							return reply(
								request === "*"
									? rows[2]
									: (rows.find(
											(row) => row.version === request,
										) ?? rows),
							);
						},
					);
					await expect(
						npmRegistry.resolve(
							"child",
							"^1.0.0",
							pathToFileURL(`${app}/`),
						),
					).resolves.toMatchObject({
						version: applied ? "1.1.0" : "1.2.0",
					});
				} finally {
					await rm(root, { recursive: true, force: true });
				}
			},
		);

		it.each([
			{
				project: "./config/rc",
				environment: undefined,
				applied: true,
			},
			// npm takes the environment's userconfig over the project's, and
			// resolves either from the folder it runs in.
			{
				project: "./config/rc",
				environment: "./other",
				applied: false,
			},
			{
				project: "./other",
				environment: "./config/rc",
				applied: true,
			},
			{
				project: undefined,
				environment: "./config/rc",
				applied: true,
			},
			// npm expands a workspace variable that the read itself leaves out.
			{
				project: undefined,
				environment: "./${NPM_CONFIG_WORKSPACE}/rc",
				applied: true,
			},
			// npm reads an escaped reference as written, once.
			{
				project: undefined,
				environment: "./\\${CONFIG_DIR}/rc",
				applied: false,
			},
			// npm expands the project's reference once: RC names a literal
			// ${PROFILE} folder.
			{
				project: "./${RC}/rc",
				environment: undefined,
				applied: true,
				variables: { RC: "config" },
			},
			{
				project: "./${RC}/rc",
				environment: undefined,
				applied: false,
				variables: { RC: "${PROFILE}", PROFILE: "config" },
			},
			// A workspace variable expanded here stays one pass deep for npm.
			{
				project: undefined,
				environment: "./${NPM_CONFIG_WORKSPACE}/rc",
				applied: false,
				variables: {
					WORKSPACE_VALUE: "${PROFILE}",
					PROFILE: "config",
				},
			},
		])(
			"reads the cutoff from the user config that a workspace names ($project, environment: $environment)",
			async ({
				project: named,
				environment,
				applied,
				variables,
			}: {
				project?: string;
				environment?: string;
				applied: boolean;
				variables?: Record<string, string | undefined>;
			}) => {
				const root = await realpath(
					await mkdtemp(
						join(tmpdir(), "yandex-npm-before-userconfig-"),
					),
				);
				try {
					for (const [name, value] of Object.entries(
						variables ?? {},
					))
						if (value !== undefined) vi.stubEnv(name, value);
					vi.stubEnv("npm_config_userconfig", environment);
					if (environment) {
						vi.stubEnv(
							"NPM_CONFIG_WORKSPACE",
							variables?.WORKSPACE_VALUE ?? "config",
						);
						vi.stubEnv("CONFIG_DIR", "config");
					}
					const app = join(root, "app");
					await mkdir(app);
					await writeFile(
						join(root, "package.json"),
						JSON.stringify({
							name: "root",
							workspaces: ["app"],
						}),
					);
					await writeFile(join(app, "package.json"), "{}");
					await writeFile(
						join(root, ".npmrc"),
						`workspace=app\n${named ? `userconfig=${named}\n` : ""}`,
					);
					const tags = { latest: "1.2.0" };
					// 1.1.0 is within the cutoff's last second.
					const dated = {
						"1.0.0": "2020-01-01T00:00:00.000Z",
						"1.1.0": "2020-06-01T00:00:00.250Z",
						"1.2.0": "2021-01-01T00:00:00.000Z",
					};
					const rows = Object.keys(dated).map((version) => ({
						version,
						"dist-tags": tags,
						time: dated,
						dist: {
							tarball: "https://registry.example.test/child.tgz",
						},
					}));
					// npm config meets the workspace; npm's own loader reads the files.
					await mkdir(join(app, "config"));
					await writeFile(
						join(app, "config/rc"),
						"before=2020-06-01T00:00:00.500Z\n",
					);
					command.mockImplementation(
						(_file: string, args: string[]) => {
							if (args[0] === "config")
								return Promise.reject(
									new Error("ENOWORKSPACES"),
								);
							const request = viewed(
								args[args.indexOf("--") + 1]!,
							);
							return reply(
								request === "*"
									? rows[2]
									: (rows.find(
											(row) => row.version === request,
										) ?? rows),
							);
						},
					);
					await expect(
						npmRegistry.resolve(
							"child",
							"^1.0.0",
							pathToFileURL(`${app}/`),
						),
					).resolves.toMatchObject({
						version: applied ? "1.1.0" : "1.2.0",
					});
				} finally {
					await rm(root, { recursive: true, force: true });
				}
			},
		);

		it.each([true, false])(
			"applies the cutoff to an exact version only when npm would install it fresh (%s)",
			async (fresh) => {
				command.mockImplementation(
					(_file: string, args: string[]) =>
						args[0] === "config"
							? Promise.resolve({
									stdout: `${args[2] === "before" ? cutoff.toString() : "latest"}\n`,
									stderr: "",
								})
							: reply({
									version: "1.1.0",
									"dist-tags": { latest: "1.1.0" },
									time,
									dist: {
										tarball:
											"https://registry.example.test/child.tgz",
									},
								}),
				);
				const resolving = npmRegistry.resolve(
					"child",
					"1.1.0",
					undefined,
					fresh,
				);
				if (fresh)
					await expect(resolving).rejects.toThrow(/before date/);
				else
					await expect(resolving).resolves.toMatchObject({
						version: "1.1.0",
					});
			},
		);
	});

	it("does not read npm's configured tag for an explicit tag request", async () => {
		const tags = { latest: "1.0.0", beta: "1.1.0" };
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (tagRead(args))
					return Promise.reject(new Error("ETIMEDOUT"));
				const specifier = args[args.indexOf("--") + 1];
				return Promise.resolve({
					stdout: JSON.stringify({
						version:
							specifier === "child@beta" ||
							specifier === "child@1.1.0"
								? "1.1.0"
								: "1.0.0",
						"dist-tags": tags,
					}),
				});
			},
		);
		expect(
			await npmRegistry.resolve("child", "beta"),
		).toMatchObject({
			version: "1.1.0",
		});
		expect(
			command.mock.calls.some(
				([, args]) =>
					// Neither npm view nor npm config reads the configured tag.
					tagRead(args as string[]) ||
					((args as string[])[0] === "config" &&
						(args as string[])[2] === "tag"),
			),
		).toBe(false);
	});

	it("resolves an explicit tag request from the registry's own tags", async () => {
		const tags = { latest: "1.0.0", beta: "1.1.0" };
		views({
			beta: { version: "1.1.0", "dist-tags": tags },
			"1.0.0": { version: "1.0.0", "dist-tags": tags },
		});
		expect(
			await npmRegistry.resolve("child", "beta"),
		).toMatchObject({
			version: "1.1.0",
		});
	});

	it("reads again when npm's configured tag appears between the reads", async () => {
		const calls: string[] = [];
		let candidatesRead = false;
		command.mockImplementation(
			(_file: string, args: string[]) => {
				const specifier = args[args.indexOf("--") + 1]!;
				calls.push(tagRead(args) ? "tag" : specifier);
				// beta and 1.0.0 appear once the first candidate read has run.
				if (tagRead(args))
					return candidatesRead
						? Promise.resolve({
								stdout: JSON.stringify({
									version: "1.0.0",
									"dist-tags": { beta: "1.0.0" },
								}),
							})
						: Promise.reject(
								Object.assign(
									new Error("Command failed: npm view"),
									{
										stdout: JSON.stringify({
											error: { code: "E404" },
										}),
									},
								),
							);
				const tags = { beta: "1.0.0" };
				const rows = ["1.0.0", "2.0.0"].map((entry) => ({
					version: entry,
					"dist-tags": tags,
				}));
				// The first candidate snapshot predates beta and 1.0.0, so only a
				// resolver that uses the retry's payload can select 1.0.0.
				const first =
					specifier === "child@>=1" && !candidatesRead;
				if (specifier === "child@>=1") candidatesRead = true;
				return Promise.resolve({
					stdout: JSON.stringify(
						first
							? [{ version: "2.0.0" }]
							: specifier === "child@>=1"
								? rows
								: rows.find(
										(row) =>
											`child@${row.version}` === specifier,
									),
					),
				});
			},
		);
		expect(
			await npmRegistry.resolve("child", ">=1"),
		).toMatchObject({
			version: "1.0.0",
		});
		// The first configured-tag read ran before the candidates and saw E404.
		expect(
			calls.filter((call) => call !== "config").slice(0, 2),
		).toEqual(["tag", "child@>=1"]);
		// The tag that appeared started another attempt: fresh candidates after
		// it, then a confirming tag read.
		const views = calls.filter((call) => call !== "config");
		const appeared = views.indexOf(
			"tag",
			views.indexOf("child@>=1") + 1,
		);
		const fresh = views.indexOf("child@>=1", appeared + 1);
		expect(appeared).toBeGreaterThan(0);
		expect(fresh).toBeGreaterThan(appeared);
		expect(views.indexOf("tag", fresh + 1)).toBeGreaterThan(
			fresh,
		);
		// A configured-tag read after a candidate read found beta.
		expect(
			calls.slice(calls.indexOf("child@>=1")).includes("tag"),
		).toBe(true);
	});

	it("keeps npm's configured tag when selecting *", async () => {
		const tags = { latest: "1.0.0", next: "2.0.0-beta.1" };
		views(
			{
				"*": { version: "2.0.0-beta.1", "dist-tags": tags },
				">=0.0.0": [{ version: "1.0.0", "dist-tags": tags }],
				">=0.0.0-0 || 2.0.0-beta.1": [
					{ version: "1.0.0", "dist-tags": tags },
					{ version: "2.0.0-beta.1", "dist-tags": tags },
				],
			},
			"next",
		);
		expect(
			await npmRegistry.resolve("child", "*"),
		).toMatchObject({
			version: "2.0.0-beta.1",
		});
	});

	it("prefers npm's configured tag inside a range", async () => {
		const tags = { latest: "1.0.0", next: "1.1.0" };
		views(
			{
				"^1": [
					{ version: "1.0.0", "dist-tags": tags },
					{ version: "1.1.0", "dist-tags": tags },
					{ version: "1.2.0", "dist-tags": tags },
				],
			},
			"next",
		);
		expect(
			await npmRegistry.resolve("child", "^1"),
		).toMatchObject({
			version: "1.1.0",
		});
	});

	it("selects a range from version-only rows, then reads that version's metadata", async () => {
		// npm view --json unwraps rows to bare values when the first row has one field.
		views({
			"^1": ["1.0.0", "1.1.0"],
			"1.1.0": {
				version: "1.1.0",
				dependencies: { leaf: "^2" },
			},
		});
		expect(
			await npmRegistry.resolve("child", "^1"),
		).toMatchObject({
			version: "1.1.0",
			dependencies: { leaf: "^2" },
		});
		expect(command).toHaveBeenCalledWith(
			"npm",
			["view", "--json", "--", "child@^1", ...selectionFields],
			expect.anything(),
		);
	});

	it("skips a version whose engines exclude the function runtime", async () => {
		const tags = { latest: "1.1.0" };
		metadata([
			{ version: "1.0.0", "dist-tags": tags },
			{
				version: "1.1.0",
				engines: { node: ">=24" },
				"dist-tags": tags,
			},
		]);
		expect(
			await npmRegistry.resolve("child", "^1"),
		).toMatchObject({
			version: "1.0.0",
		});
	});

	it("selects a wildcard when the configured tag does not exist", async () => {
		command.mockImplementation(
			(_file: string, args: string[]) => {
				// npm 10.9.0 reports the missing configured tag as the same
				// structured E404 for npm view child@* and npm view child.
				if (args.includes("child@*") || tagRead(args))
					return Promise.reject(
						Object.assign(
							new Error("Command failed: npm view"),
							{
								stdout: JSON.stringify({
									error: { code: "E404" },
								}),
							},
						),
					);
				return Promise.resolve({
					stdout: JSON.stringify([
						{
							version: "1.0.0",
							"dist-tags": { latest: "1.0.0" },
						},
					]),
					stderr: "",
				});
			},
		);
		expect(
			await npmRegistry.resolve("child", "*"),
		).toMatchObject({
			version: "1.0.0",
		});
	});

	it("rejects a candidate snapshot that disagrees with both tag reads", async () => {
		// Both configured-tag reads name 1.0.0; only the snapshot names 1.1.0.
		views({
			"*": {
				version: "1.0.0",
				"dist-tags": { latest: "1.0.0" },
			},
			">=0.0.0": [
				{
					version: "1.0.0",
					"dist-tags": { latest: "1.1.0" },
				},
				{ version: "1.1.0", "dist-tags": { latest: "1.1.0" } },
				{ version: "1.2.0", "dist-tags": { latest: "1.1.0" } },
			],
		});
		await expect(
			npmRegistry.resolve("child", "*"),
		).rejects.toThrow(/registry changed/);
	});

	it("selects a prerelease wildcard tag from the snapshot that lists it", async () => {
		const tags = { latest: "2.0.0-beta.1" };
		const stable = [
			{ version: "1.0.0", "dist-tags": tags },
			{ version: "1.1.0", "dist-tags": tags },
		];
		// The tag target's deprecation was cleared and 1.1.0 published between the reads.
		views({
			"*": {
				version: "2.0.0-beta.1",
				deprecated: "use 1.0.0",
				"dist-tags": tags,
			},
			">=0.0.0": stable,
			">=0.0.0-0 || 2.0.0-beta.1": [
				...stable,
				{ version: "2.0.0-beta.1", "dist-tags": tags },
			],
		});
		expect(
			await npmRegistry.resolve("child", "*"),
		).toMatchObject({ version: "2.0.0-beta.1" });
	});

	it("selects a prerelease configured tag for a padded wildcard", async () => {
		const tags = { latest: "2.0.0-beta.1" };
		const stable = [{ version: "1.0.0", "dist-tags": tags }];
		views({
			"*": { version: "2.0.0-beta.1", "dist-tags": tags },
			">=0.0.0": stable,
			">=0.0.0-0 || 2.0.0-beta.1": [
				...stable,
				{ version: "2.0.0-beta.1", "dist-tags": tags },
			],
		});
		await expect(
			npmRegistry.resolve("child", " * "),
		).resolves.toMatchObject({ version: "2.0.0-beta.1" });
	});

	it("rejects a wildcard when the prerelease tag moved between reads", async () => {
		const moved = { latest: "2.0.0-beta.2" };
		views({
			"*": {
				version: "2.0.0-beta.1",
				"dist-tags": { latest: "2.0.0-beta.1" },
			},
			">=0.0.0": [{ version: "1.0.0", "dist-tags": moved }],
			">=0.0.0-0 || 2.0.0-beta.1": [
				{ version: "1.0.0", "dist-tags": moved },
				{ version: "2.0.0-beta.1", "dist-tags": moved },
			],
		});
		await expect(
			npmRegistry.resolve("child", "*"),
		).rejects.toThrow(/registry changed/);
	});

	it("launches the npm CLI with Node and separate arguments on Windows", async () => {
		metadata({ version: "1.0.0" });
		const platform = Object.getOwnPropertyDescriptor(
			process,
			"platform",
		)!;
		const root = new URL("file:///application/");
		vi.stubEnv("npm_execpath", undefined);
		try {
			Object.defineProperty(process, "platform", {
				value: "win32",
			});
			await npmRegistry.resolve("@scope/package", "1.0.0", root);
		} finally {
			Object.defineProperty(process, "platform", platform);
		}
		expect(command).toHaveBeenCalledWith(
			process.execPath,
			[
				join(
					dirname(process.execPath),
					"node_modules",
					"npm",
					"bin",
					"npm-cli.js",
				),
				"view",
				"--json",
				"--",
				"@scope/package@1.0.0",
			],
			expect.objectContaining({ cwd: root, timeout: 30_000 }),
		);
	});
	it("bounds registry requests and excludes npm private diagnostics from errors", async () => {
		command.mockRejectedValue(
			new Error("npm private fixture-token diagnostics"),
		);
		await expect(
			onPlatform("linux", () =>
				npmRegistry.resolve("stalled-package", "1.0.0"),
			),
		).rejects.toMatchObject({
			message:
				'The "install" dependency strategy cannot resolve the runtime package "stalled-package@1.0.0" from the configured npm registry. Check npm configuration and network access and try again.',
		});
		expect(command).toHaveBeenCalledWith(
			"npm",
			expect.any(Array),
			expect.objectContaining({ timeout: 30_000 }),
		);
	});
});
