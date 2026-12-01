import { afterEach, describe, expect, it, vi } from "vitest";
import { dirname, join, sep } from "node:path";
import {
	mkdir,
	mkdtemp,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const command = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => {
	const execFile = () => {};
	Object.defineProperty(
		execFile,
		Symbol.for("nodejs.util.promisify.custom"),
		{ value: command },
	);
	return { execFile };
});

import { resolvePinnedRuntimeDependencies } from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency";
import { npmRegistry } from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Registry.ts";

const selectionFields = [
	"version",
	"dist-tags",
	"deprecated",
	"engines",
];

afterEach(() => {
	command.mockReset();
	vi.unstubAllEnvs();
});

/** Answers npm view with `value` and npm config get tag with `tag`. */
function metadata(value: unknown, tag = "latest") {
	command.mockImplementation(
		(
			_file: string,
			args: string[],
			options: { cwd: URL | string },
		) =>
			Promise.resolve({
				stdout: args.includes("config")
					? `${tag}\n`
					: args.includes("prefix")
						? (options.cwd instanceof URL
								? fileURLToPath(options.cwd)
								: options.cwd) + "\n"
						: JSON.stringify(value),
				stderr: "",
			}),
	);
}

/** Answers npm view by requested spec; an exact request reads its version from any answer. */
function views(
	byRequest: Record<string, unknown>,
	tag = "latest",
) {
	command.mockImplementation((_file: string, args: string[]) => {
		if (args.includes("config"))
			return Promise.resolve({ stdout: `${tag}\n`, stderr: "" });
		if (args.includes("prefix"))
			return Promise.resolve({ stdout: process.cwd() + "\n" });
		const spec = args[args.indexOf("--") + 1]!;
		const request = spec.slice(spec.lastIndexOf("@") + 1);
		const exact = Object.values(byRequest)
			.flat()
			.find(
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

	it("does not choose a deprecated wildcard tag if the other candidates cannot be read", async () => {
		command.mockImplementation(
			(_file: string, args: string[]) => {
				if (args.includes("config"))
					return Promise.resolve({ stdout: "latest\n" });
				if (args.includes("prefix"))
					return Promise.resolve({
						stdout: process.cwd() + "\n",
					});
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
		{ failure: "ENOWORKSPACES", tag: "lts" },
		{ failure: "EACCES", tag: undefined },
	])(
		"retries npm prefix without workspaces only for ENOWORKSPACES ($failure)",
		async ({ failure, tag }) => {
			const workspaceRoot = "/workspace";
			command.mockImplementation(
				(
					_file: string,
					args: string[],
					options: { cwd: URL },
				) => {
					if (args[0] === "prefix") {
						// npm 10.9.0 at a workspace root with workspaces=true in .npmrc.
						if (!args.includes("--workspaces=false"))
							return Promise.reject(
								Object.assign(
									new Error("Command failed: npm prefix"),
									{ stderr: `npm error code ${failure}\n` },
								),
							);
						return Promise.resolve({
							stdout: workspaceRoot + "\n",
						});
					}
					if (args.includes("config"))
						return Promise.resolve({
							stdout:
								options.cwd.href ===
								pathToFileURL(workspaceRoot + "/").href
									? "lts\n"
									: "latest\n",
						});
					const rows = [
						{
							version: "1.0.0",
							"dist-tags": { latest: "1.0.0", lts: "1.1.0" },
						},
						{ version: "1.1.0" },
					];
					const specifier = args[args.indexOf("--") + 1];
					return Promise.resolve({
						stdout: JSON.stringify(
							specifier === "child@^1"
								? rows
								: rows.find(
										({ version }) =>
											`child@${version}` === specifier,
									),
						),
					});
				},
			);
			const resolved = npmRegistry.resolve(
				"child",
				"^1",
				pathToFileURL(workspaceRoot + "/"),
			);
			if (tag)
				await expect(resolved).resolves.toMatchObject({
					version: "1.1.0",
				});
			else
				await expect(resolved).rejects.toThrow(
					"cannot read the configured npm tag",
				);
		},
	);

	it("reads a workspace's npm tag without replacing the configuration prefix", async () => {
		const workspace = pathToFileURL("/workspace/packages/app/");
		const workspaceRoot = "/workspace";
		command.mockImplementation(
			(_file: string, args: string[], options: { cwd: URL }) => {
				if (args[0] === "prefix")
					return Promise.resolve({
						stdout: workspaceRoot + "\n",
					});
				if (args.includes("config"))
					return args.includes("--workspaces=false") &&
						args.includes("--include-workspace-root")
						? Promise.resolve({
								stdout:
									!args.includes("--prefix") &&
									options.cwd.href ===
										pathToFileURL(workspaceRoot + "/").href
										? "lts\n"
										: "latest\n",
							})
						: Promise.reject(new Error("ENOWORKSPACES"));
				const rows = [
					{
						version: "1.0.0",
						"dist-tags": { latest: "1.0.0", lts: "1.1.0" },
					},
					{ version: "1.1.0" },
				];
				const specifier = args[args.indexOf("--") + 1];
				return Promise.resolve({
					stdout: JSON.stringify(
						specifier === "child@^1"
							? rows
							: rows.find(
									({ version }) =>
										`child@${version}` === specifier,
								),
					),
				});
			},
		);
		await expect(
			npmRegistry.resolve("child", "^1", workspace),
		).resolves.toMatchObject({
			version: "1.1.0",
		});
		expect(command).toHaveBeenCalledWith(
			expect.any(String),
			expect.arrayContaining(["config", "get", "tag"]),
			expect.objectContaining({
				cwd: pathToFileURL(workspaceRoot + "/"),
			}),
		);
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
				if (args.includes("config"))
					return Promise.resolve({
						stdout: "next\n",
						stderr: "",
					});
				if (args.includes("prefix"))
					return Promise.resolve({
						stdout: process.cwd() + "\n",
					});
				// npm view child@* fails when the configured tag is missing.
				if (args.includes("child@*"))
					return Promise.reject(new Error("E404 no such tag"));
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

	it("selects tags and manifests from one registry snapshot", async () => {
		// The tag moved between the two reads.
		views({
			"*": {
				version: "1.0.0",
				"dist-tags": { latest: "1.0.0" },
			},
			">=0.0.0": [
				{
					version: "1.0.0",
					deprecated: "moved",
					"dist-tags": { latest: "1.1.0" },
				},
				{ version: "1.1.0", "dist-tags": { latest: "1.1.0" } },
				{ version: "1.2.0", "dist-tags": { latest: "1.1.0" } },
			],
		});
		expect(
			await npmRegistry.resolve("child", "*"),
		).toMatchObject({
			version: "1.1.0",
		});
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
