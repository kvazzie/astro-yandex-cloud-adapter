import { createServer } from "node:http";
import { createHash } from "node:crypto";
import {
	execFile,
	type ExecFileOptions,
} from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import {
	access,
	chmod,
	cp,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readlink,
	readdir,
	realpath,
	rename,
	rm,
	symlink,
	truncate,
	writeFile,
} from "node:fs/promises";
import { constants } from "node:buffer";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import {
	basename,
	delimiter,
	dirname,
	join,
	relative,
	sep,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as Effect from "effect/Effect";
import * as S from "effect/Schema";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as FunctionArtifact from "../../packages/adapter/src/conditional/FunctionArtifact";
import * as Options from "../../packages/adapter/src/Options";
import {
	isNotFoundRoute,
	type RoutePlan,
} from "../../packages/adapter/src/mandatory/ArtifactGeneration/RouteRequirements";
import { hasRuntimeImageCalls } from "../../packages/adapter/src/mandatory/ArtifactGeneration/RuntimeImageRoutes";
import {
	completeBuild,
	hasServerIslandEntries,
	writeDeploymentManifest,
} from "../../packages/adapter/src/mandatory/ArtifactGeneration/index.ts";
import { reportArtifactSizes } from "../../packages/adapter/src/mandatory/ArtifactGeneration/.sizeReport.ts";
import {
	planPackageFiles,
	validateFunctionEntrypoint,
} from "../../packages/adapter/src/conditional/FunctionArtifact/Prepare.ts";
import { externalBundledPeers } from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Archive.ts";
import {
	npmRegistry,
	parseRegistryRequirement,
} from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Registry.ts";
import { applicationRegistry } from "../../packages/adapter/src/conditional/FunctionArtifact/.plan.ts";
import { parseRuntimeRequirement } from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Source.ts";
import { traceRuntimeDependencies } from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Trace.ts";
import { bundledSharpImageEndpoint } from "../../packages/adapter/src/conditional/FunctionArtifact/BuildConfiguration.ts";
import { wrapFunctionPolicy } from "../../packages/adapter/src/conditional/FunctionArtifact/.output.ts";
import { nearestNotFoundScope } from "../../packages/adapter/src/conditional/Scope404";
import {
	isSyntaxNode,
	parseModule,
	readIdentifierBindings,
	visitSyntax,
} from "../../packages/adapter/src/.emittedModules.ts";

/** An emitted Astro asset chunk's configuration and image service, as getImage binds it. */
const imageConfig =
	'export const config={endpoint:{route:"/_image"}, service:{entrypoint:"astro/service"}}; async function getConfiguredImageService(){return globalThis.astroAsset.imageService} const service = await getConfiguredImageService();';

const directories: string[] = [];
const fixtureRegistries: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await Promise.all(
		fixtureRegistries
			.splice(0)
			.map(
				(server) =>
					new Promise<void>((resolve) =>
						server.close(() => resolve()),
					),
			),
	);
	await Promise.all(
		directories
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	);
});

async function snapshot(
	directory: string,
): Promise<Record<string, string>> {
	const result: Record<string, string> = {};
	// Keys use "/" on every platform, as the lookups that read them do.
	const key = (child: string) =>
		relative(directory, child).split(sep).join("/");
	const visit = async (path: string): Promise<void> => {
		for (const entry of await readdir(path, {
			withFileTypes: true,
		})) {
			const child = join(path, entry.name);
			if (entry.isDirectory()) {
				result[key(child) + "/"] = "directory";
				await visit(child);
			} else if (entry.isSymbolicLink())
				result[key(child)] =
					"symlink:" + (await readlink(child));
			else
				result[key(child)] = (await readFile(child)).toString(
					"base64",
				);
		}
	};
	await visit(directory);
	return result;
}

async function serveFixtureTarballs() {
	const tarballs = new Map<string, Buffer>();
	const registry = createServer((request, response) => {
		const bytes = tarballs.get(request.url ?? "");
		if (bytes) response.end(bytes);
		else response.writeHead(404).end();
	});
	fixtureRegistries.push(registry);
	await new Promise<void>((resolve) =>
		registry.listen(0, "127.0.0.1", resolve),
	);
	const address = registry.address();
	if (!address || typeof address === "string")
		throw new Error("Expected registry port");
	return (filename: string, bytes: Buffer) => {
		tarballs.set("/" + filename, bytes);
		return {
			resolved: `http://127.0.0.1:${address.port}/${filename}`,
			integrity:
				"sha512-" +
				createHash("sha512").update(bytes).digest("base64"),
		};
	};
}

async function seedFixtureTarballCache(
	directory: string,
	entries: { resolved: string }[],
): Promise<string> {
	const cache = join(directory, "npm-cache");
	for (const { resolved } of entries)
		await npmCli(
			[
				"cache",
				"add",
				resolved,
				"--cache",
				cache,
				"--offline=false",
				"--ignore-scripts",
			],
			{ cwd: directory },
		);
	return cache;
}

/** Runs the npm CLI without a shell; Windows exposes npm only as npm.cmd. */
function npmCli(args: string[], given: ExecFileOptions = {}) {
	// Fixture packs and installs must write local files whatever the user's npmrc says.
	const options = {
		...given,
		env: {
			...(given.env ?? process.env),
			npm_config_dry_run: "false",
			npm_config_global: "false",
		},
	};
	if (process.platform !== "win32")
		return promisify(execFile)("npm", args, options);
	// Prefer the running npm, then one beside node.exe, then the npm on PATH.
	const candidates = [
		process.env.npm_execpath?.endsWith("npm-cli.js") === true
			? process.env.npm_execpath
			: undefined,
		join(
			dirname(process.execPath),
			"node_modules/npm/bin/npm-cli.js",
		),
		...(process.env.PATH ?? "")
			.split(delimiter)
			.filter(Boolean)
			.map((directory) =>
				join(directory, "node_modules/npm/bin/npm-cli.js"),
			),
	];
	const cli = candidates.find(
		(candidate) =>
			candidate !== undefined && existsSync(candidate),
	);
	if (!cli)
		throw new Error("Cannot find the npm CLI for the tests.");
	return promisify(execFile)(
		process.execPath,
		[cli, ...args],
		options,
	);
}

/** Writes a ustar header with a valid checksum; `size` may differ from the payload. */
function ustarHeader(
	name: string,
	size: number,
	type: string,
): Buffer {
	const header = Buffer.alloc(512);
	const octal = (value: number, width: number) =>
		value.toString(8).padStart(width - 1, "0") + "\0";
	header.write(name, 0, "utf8");
	header.write(octal(0o644, 8), 100, "ascii");
	header.write(octal(0, 8), 108, "ascii");
	header.write(octal(0, 8), 116, "ascii");
	header.write(octal(size, 12), 124, "ascii");
	header.write(octal(0, 12), 136, "ascii");
	header.write(" ".repeat(8), 148, "ascii");
	header.write(type, 156, "ascii");
	header.write("ustar\0", 257, "ascii");
	header.write("00", 263, "ascii");
	const checksum = header.reduce((sum, byte) => sum + byte, 0);
	header.write(
		`${checksum.toString(8).padStart(6, "0")}\0 `,
		148,
		"ascii",
	);
	return header;
}

/** Pads tar data to a whole number of 512-byte blocks. */
function ustarPadded(data: Buffer): Buffer {
	return Buffer.concat([
		data,
		Buffer.alloc((512 - (data.length % 512)) % 512),
	]);
}

/** Builds an uncompressed ustar archive of regular files. */
function ustar(entries: Record<string, string>): Buffer {
	return Buffer.concat([
		...Object.entries(entries).flatMap(([name, contents]) => {
			const data = Buffer.from(contents);
			return [
				ustarHeader(name, data.length, "0"),
				ustarPadded(data),
			];
		}),
		Buffer.alloc(1024),
	]);
}

async function fixture(parent = tmpdir()) {
	const directory = await mkdtemp(
		join(parent, "astro-function-plan-"),
	);
	directories.push(directory);
	const root = pathToFileURL(directory + "/");
	const outDir = new URL("dist/", root);
	const server = new URL("function/", outDir);
	const client = new URL("client/", outDir);
	await mkdir(server, { recursive: true });
	await mkdir(client, { recursive: true });
	const index = `
const loadFoo = () => import('./foo.js');
const loadBar = () => import('./bar.js');
const pageMap = new Map([['page:foo', loadFoo], ['page:bar', loadBar]]);
const serverIslandMap = new Map([]);
function handler(event, context, previewUrl, policy) { return policy; }
export { handler };
`;
	await writeFile(new URL("index.js", server), index);
	// Astro emits an ESM server; keep runtime checks independent of TMPDIR's package scope.
	await writeFile(
		new URL("package.json", server),
		'{"type":"module"}',
	);
	await writeFile(
		new URL("foo.js", server),
		"export const asset = new URL('./asset.bin', import.meta.url);\n",
	);
	await writeFile(
		new URL("bar.js", server),
		"export const bar = true;\n",
	);
	await writeFile(
		new URL("asset.bin", server),
		Buffer.from([0, 1, 127, 255]),
	);
	await writeFile(
		new URL("404.html", client),
		"<h1>Missing</h1>",
	);
	const build: FunctionArtifact.FunctionArtifactBuild = {
		config: {
			root,
			outDir,
			base: "/",
			build: { server, client },
		},
	};
	const routes: RoutePlan["routes"] = ["foo", "bar"].map(
		(name, priority) => ({
			kind: "on-demand" as const,
			routeKind: "page" as const,
			pattern: `/${name}`,
			priority,
			patternRegex: `^\\/${name}\\/?$`,
			origin: "project",
			artifactId: "function:shared" as Extract<
				RoutePlan["routes"][number],
				{ kind: "on-demand" }
			>["artifactId"],
		}),
	);
	routes.push({
		kind: "prerendered",
		routeKind: "page",
		pattern: "/404",
		priority: 2,
		patternRegex: "^\\/404\\/?$",
		paths: [
			{
				url: "/404",
				objectKey: "404.html",
				artifactId: "client:primary" as Extract<
					RoutePlan["routes"][number],
					{ kind: "prerendered" }
				>["paths"][number]["artifactId"],
			},
		],
	});
	const routePlan: RoutePlan = {
		base: "/",
		trailingSlash: "ignore",
		routes,
	};
	return {
		directory,
		root,
		server,
		client,
		build,
		routePlan,
		index,
	};
}

const settings = {
	dependencyStrategy: "bundle",
	recursive404: true,
} as const;

describe("Function Artifact mutation plans", () => {
	it("writes the version of the farther package that the server requires", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "yandex-prepare-binding-")),
		);
		try {
			// require passes app's dep, which has no entry, for the one above it.
			for (const [folder, manifest] of [
				[
					"app",
					{ name: "app", dependencies: { dep: "^2.0.0" } },
				],
				["app/node_modules/dep", { name: "dep" }],
				["node_modules/dep", { name: "dep", version: "2.0.0" }],
			] as const) {
				await mkdir(join(root, folder), { recursive: true });
				await writeFile(
					join(root, folder, "package.json"),
					JSON.stringify(manifest),
				);
			}
			await writeFile(
				join(root, "node_modules/dep/index.js"),
				"",
			);
			const files = await planPackageFiles(
				[
					{
						path: "index.mjs",
						contents:
							"import { createRequire } from 'node:module'; const load = createRequire(import.meta.url); load('dep');",
					},
				],
				"install",
				pathToFileURL(`${root}/app/`),
				{
					resolve: (name, version) =>
						Promise.resolve({ name, version }),
				},
				pathToFileURL(`${root}/app/dist/`),
			);
			const manifest = files.find(
				({ path }) => path === "package.json",
			);
			expect(JSON.parse(manifest!.contents!)).toMatchObject({
				dependencies: { dep: "2.0.0" },
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{
			resolved: "https://registry.example.test/child.tgz",
			owned: false,
		},
		{ resolved: "file:node_modules/other.tgz", owned: false },
		{ resolved: "file:node_modules/fork.tgz", owned: true },
		{ resolved: undefined, owned: false },
		{
			resolved: "file:node_modules/fork.tgz",
			owned: true,
			nested: true,
		},
		{
			resolved: "file:node_modules/other.tgz",
			owned: false,
			nested: true,
		},
		{
			resolved: "file:node_modules/fork.tgz",
			owned: false,
			nested: true,
			lockVersion: "2.0.0",
		},
		{
			resolved: "file:fork.tgz",
			owned: true,
			replacement: true,
		},
		{
			resolved: "file:node_modules/fork.tgz",
			owned: false,
			replacement: true,
		},
		{
			resolved: "file:fork.tgz",
			owned: true,
			wildcardOverride: true,
		},
		{
			resolved: "file:node_modules/helper/fork.tgz",
			owned: false,
			wildcardOverride: true,
		},
		{
			resolved: "file:fork.tgz",
			owned: false,
			registryRange: true,
			includeLocal: false,
		},
		{
			resolved: "file:fork.tgz",
			owned: true,
			registryRange: true,
		},
		{
			resolved: "file:fork.tgz",
			owned: false,
			registryRange: true,
			missing: true,
		},
		{
			resolved:
				"git+ssh://git@github.com/example/child.git#0123456789abcdef0123456789abcdef01234567",
			owned: false,
			registryRange: true,
			includeLocal: false,
		},
		{
			resolved:
				"git+ssh://git@github.com/example/child.git#0123456789abcdef0123456789abcdef01234567",
			owned: true,
			registryRange: true,
		},
		// npm matches a Git request by repository, not by its requested ref.
		{
			resolved:
				"git+ssh://git@github.com/example/child.git#0123456789abcdef0123456789abcdef01234567",
			owned: true,
			git: "github:example/child#v1",
		},
		{
			resolved:
				"git+ssh://git@github.com/example/child.git#0123456789abcdef0123456789abcdef01234567",
			owned: true,
			git: "git+https://github.com/example/child.git",
		},
		{
			resolved:
				"git+ssh://git@github.com/example/child.git#0123456789abcdef0123456789abcdef01234567",
			owned: true,
			git: "github:example/child#semver:^1",
		},
		{
			resolved:
				"git+ssh://git@github.com/example/child.git#0123456789abcdef0123456789abcdef01234567",
			owned: false,
			git: "github:example/child#semver:^2",
		},
		{
			resolved:
				"git+ssh://git@github.com/example/child.git#0123456789abcdef0123456789abcdef01234567",
			owned: false,
			git: "github:example/other#v1",
		},
		{
			resolved:
				"git+ssh://git@github.com/example/child.git#0123456789abcdef0123456789abcdef01234567",
			owned: false,
			git: "github:example/child#fedcba9876543210fedcba9876543210fedcba98",
		},
	])(
		"packs local tarballs only with matching installed source evidence: %j",
		async ({
			resolved,
			owned,
			nested,
			replacement,
			wildcardOverride,
			lockVersion = "1.0.0",
			registryRange,
			includeLocal = true,
			missing,
			git,
		}) => {
			const f = await fixture();
			const plugin = {
				name: "plugin",
				version: "1.0.0",
				optionalDependencies: { helper: "^1" },
			};
			const helper = {
				name: "helper",
				version: "1.0.0",
				dependencies: {
					child:
						git ??
						(replacement || registryRange
							? "^1"
							: wildcardOverride
								? "file:./fork.tgz"
								: "file:../fork.tgz"),
				},
			};
			const pluginPath = new URL("node_modules/plugin/", f.root);
			const childSlot = nested
				? "node_modules/helper/node_modules/child"
				: "node_modules/child";
			const childPath = new URL(childSlot + "/", f.root);
			if (replacement || wildcardOverride)
				await writeFile(
					new URL("package.json", f.root),
					JSON.stringify({
						overrides: {
							child: wildcardOverride ? "*" : "file:./fork.tgz",
						},
					}),
				);
			await mkdir(pluginPath, { recursive: true });
			await writeFile(
				new URL("package.json", pluginPath),
				JSON.stringify(plugin),
			);
			if (!missing) {
				await mkdir(childPath, { recursive: true });
				await writeFile(
					new URL("package.json", childPath),
					JSON.stringify({ name: "child", version: "1.0.0" }),
				);
				await writeFile(
					new URL("index.js", childPath),
					'module.exports = "installed child";',
				);
			}
			await writeFile(
				new URL("package-lock.json", f.root),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/plugin": plugin,
						"node_modules/helper": helper,
						...(resolved
							? {
									[childSlot]: {
										version: lockVersion,
										resolved,
									},
								}
							: {}),
					},
				}),
			);
			await writeFile(
				new URL("index.js", f.server),
				`import "plugin";${f.index}`,
			);
			const before = await snapshot(f.directory);
			const resolve = vi.fn(() =>
				Promise.reject(new Error("Unexpected registry lookup")),
			);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{
							...settings,
							dependencyStrategy: "install",
							includeLocal,
						},
						{ resolve },
					),
				),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			expect(resolve).not.toHaveBeenCalled();
			expect(result._tag).toBe(owned ? "Right" : "Left");
			if (result._tag === "Left") return;
			const lock = result.right.mutations.find(
				(mutation) =>
					mutation.kind === "writeFile" &&
					mutation.path.pathname.endsWith("package-lock.json"),
			);
			if (lock?.kind !== "writeFile")
				throw new Error("Expected lockfile");
			expect(lock.contents).toContain(".yandex/dependencies/");
			expect(lock.contents).not.toContain(resolved);
		},
	);

	it.each([
		"workspace",
		"standalone",
		"local reference",
		"restored workspace",
	] as const)(
		"uses the verified npm workspace root's overrides and the member's requirements: %s",
		async (mode) => {
			const workspace = await mkdtemp(
				join(tmpdir(), "yandex-npm-workspace-"),
			);
			directories.push(workspace);
			const f = await fixture(workspace);
			const member = relative(workspace, f.directory).replaceAll(
				"\\",
				"/",
			);
			const rootManifest = {
				name: "workspace-root",
				workspaces:
					mode === "restored workspace"
						? [
								"astro-function-plan-*",
								`!{restored,${member}}`,
								"restored",
							]
						: [
								mode === "standalone"
									? "some-other-directory/*"
									: "astro-function-plan-*",
							],
				dependencies: {
					carrier: "^2",
					replacement:
						mode === "local reference"
							? "file:../leaf.tgz"
							: "2.0.0",
				},
				overrides: { "carrier@^1": { leaf: "$replacement" } },
			};
			const application = {
				name: "workspace-member",
				dependencies: { carrier: "^1", replacement: "1.0.0" },
				overrides: { "carrier@^1": { leaf: "$replacement" } },
			};
			const carrier = {
				name: "carrier",
				version: "1.0.0",
				dependencies: { leaf: "^1" },
			};
			const leaf = {
				name: "leaf",
				version:
					mode === "workspace" || mode === "restored workspace"
						? "2.0.0"
						: "1.0.0",
			};
			await writeFile(
				join(workspace, "package.json"),
				JSON.stringify(rootManifest),
			);
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify(application),
			);
			await mkdir(new URL("node_modules/carrier/", f.root), {
				recursive: true,
			});
			await mkdir(new URL("node_modules/leaf/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("node_modules/carrier/package.json", f.root),
				JSON.stringify(carrier),
			);
			await writeFile(
				new URL("node_modules/leaf/package.json", f.root),
				JSON.stringify(leaf),
			);
			await writeFile(
				join(workspace, "package-lock.json"),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": rootManifest,
						[member]: application,
						"node_modules/workspace-member": {
							link: true,
							resolved: member,
						},
						[`${member}/node_modules/carrier`]: carrier,
						[`${member}/node_modules/leaf`]: leaf,
					},
				}),
			);
			await writeFile(
				new URL("index.js", f.server),
				`import "carrier";${f.index}`,
			);
			const before = await snapshot(workspace);
			const resolve = vi.fn(() =>
				Promise.reject(new Error("Unexpected registry lookup")),
			);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{
							...settings,
							dependencyStrategy: "install",
						},
						{ resolve },
					),
				),
			);
			expect(await snapshot(workspace)).toEqual(before);
			expect(resolve).not.toHaveBeenCalled();
			if (mode === "local reference") {
				expect(result._tag).toBe("Left");
				if (result._tag === "Left")
					expect(result.left.message).toContain("includeLocal");
				return;
			}
			if (result._tag === "Left") throw result.left;
			const lock = result.right.mutations.find(
				(mutation) =>
					mutation.kind === "writeFile" &&
					mutation.path.pathname.endsWith("package-lock.json"),
			);
			if (lock?.kind !== "writeFile")
				throw new Error("Expected lockfile");
			expect(JSON.parse(lock.contents)).toMatchObject({
				packages: {
					"node_modules/leaf": { version: leaf.version },
				},
			});
		},
	);

	it.each(
		["file:../local-child", "link:../local-child"].flatMap(
			(spec) =>
				[false, true].flatMap((installed) =>
					[false, true].map((includeLocal) => ({
						spec,
						installed,
						includeLocal,
					})),
				),
		),
	)(
		"preserves installed local contents below a lock-only optional parent: %j",
		async ({ spec, installed, includeLocal }) => {
			const f = await fixture();
			const plugin = {
				name: "plugin",
				version: "1.0.0",
				optionalDependencies: { helper: "^1" },
			};
			const helper = {
				name: "helper",
				version: "1.0.0",
				dependencies: { child: spec },
			};
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({ dependencies: { plugin: "1.0.0" } }),
			);
			const parent = new URL("node_modules/plugin/", f.root);
			await mkdir(parent, { recursive: true });
			await writeFile(
				new URL("package.json", parent),
				JSON.stringify(plugin),
			);
			await writeFile(
				new URL("index.js", parent),
				"module.exports=require('helper');",
			);
			const helperSource = new URL("registry-helper/", f.root);
			await mkdir(helperSource, { recursive: true });
			await writeFile(
				new URL("package.json", helperSource),
				JSON.stringify(helper),
			);
			await writeFile(
				new URL("index.js", helperSource),
				"module.exports=require('child');",
			);
			const serveTarball = await serveFixtureTarballs();
			const metadata: Record<
				string,
				{ version: string; resolved: string; integrity: string }
			> = {};
			for (const [name, directory] of [
				["plugin", parent],
				["helper", helperSource],
			] as const) {
				await npmCli(
					[
						"pack",
						"--ignore-scripts",
						"--pack-destination",
						f.directory,
					],
					{ cwd: directory },
				);
				const filename = `${name}-1.0.0.tgz`;
				const bytes = await readFile(
					join(f.directory, filename),
				);
				metadata[name] = {
					version: "1.0.0",
					...serveTarball(filename, bytes),
				};
			}
			if (installed) {
				const child = new URL(
					"node_modules/helper/node_modules/child/",
					f.root,
				);
				await mkdir(child, { recursive: true });
				await writeFile(
					new URL("package.json", child),
					JSON.stringify({ name: "child", version: "1.0.0" }),
				);
				await writeFile(
					new URL("index.js", child),
					"module.exports='exact-local-child';",
				);
			}
			await writeFile(
				new URL("package-lock.json", f.root),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"": { dependencies: { plugin: "1.0.0" } },
						"node_modules/plugin": {
							...plugin,
							...metadata.plugin,
						},
						"node_modules/helper": {
							...helper,
							...metadata.helper,
							optional: true,
						},
						"node_modules/helper/node_modules/child": {
							name: "child",
							version: "1.0.0",
							resolved: "file:node_modules/local-child",
						},
					},
				}),
			);
			await writeFile(
				new URL("index.js", f.server),
				`import 'plugin';${f.index}`,
			);
			const resolve = vi.fn(() =>
				Promise.reject(
					new Error("No registry replacement allowed"),
				),
			);
			const before = await snapshot(f.directory);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{
							...settings,
							dependencyStrategy: "install",
							includeLocal,
						},
						{ resolve },
					),
				),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			expect(resolve).not.toHaveBeenCalled();
			if (!installed || !includeLocal) {
				expect(result._tag).toBe("Left");
				if (result._tag === "Left")
					expect(result.left.message).toContain("local");
				return;
			}
			expect(result._tag).toBe("Right");
			if (result._tag !== "Right") return;
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(result.right),
			);
			const lock = await readFile(
				new URL("package-lock.json", f.server),
				"utf8",
			);
			expect(lock).toContain(".yandex/dependencies/");
			expect(lock).not.toContain(
				"file:node_modules/local-child",
			);
			const cache = await seedFixtureTarballCache(
				f.directory,
				Object.values(metadata),
			);
			await npmCli(
				[
					"ci",
					"--include=optional",
					"--offline",
					"--no-audit",
					"--no-fund",
					"--registry=http://127.0.0.1:1",
					"--cache",
					cache,
				],
				{ cwd: f.server },
			);
			const run = await promisify(execFile)(
				process.execPath,
				["-e", "console.log(require('plugin'))"],
				{ cwd: f.server },
			);
			expect(run.stdout.trim()).toBe("exact-local-child");
		},
	);

	it.each(
		["./optional%zz.mjs", "./optional%2Fmodule.mjs"].flatMap(
			(specifier) =>
				(["bundle", "install"] as const).map(
					(dependencyStrategy) => ({
						specifier,
						dependencyStrategy,
					}),
				),
		),
	)(
		"leaves undecodable optional local imports unresolved: %j",
		async ({ specifier, dependencyStrategy }) => {
			const f = await fixture();
			await writeFile(
				new URL("index.js", f.server),
				`async function loadOptional() {
				try {
					const optional = await import(${JSON.stringify(specifier)});
					return optional.runtime;
				} catch {
					return undefined;
				}
			}
			export const optional = loadOptional();
			${f.index}`,
			);
			const before = await snapshot(f.directory);
			const resolve = vi.fn(() =>
				Promise.reject(new Error("Unexpected registry lookup")),
			);
			await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy },
					{ resolve },
				),
			);
			expect(resolve).not.toHaveBeenCalled();
			expect(await snapshot(f.directory)).toEqual(before);
		},
	);

	it.each([
		{ version: "1.0.0", shared: false },
		{ version: "2.1.0", shared: false },
		{ version: "2.1.0", shared: true },
	])(
		"uses only compatible workspace children of a lock-only optional parent: %j",
		async ({ version, shared }) => {
			const f = await fixture();
			await mkdir(new URL("node_modules/plugin/", f.root), {
				recursive: true,
			});
			await mkdir(
				new URL("node_modules/helper/node_modules/", f.root),
				{ recursive: true },
			);
			const plugin = {
				name: "plugin",
				version: "1.0.0",
				optionalDependencies: { helper: "^1" },
			};
			await writeFile(
				new URL("node_modules/plugin/package.json", f.root),
				JSON.stringify(plugin),
			);
			const childRoot = new URL("packages/child/", f.root);
			await mkdir(childRoot, { recursive: true });
			const childSlot = shared
				? "node_modules/child"
				: "node_modules/helper/node_modules/child";
			await symlink(
				childRoot,
				new URL(childSlot, f.root),
				"dir",
			);
			await writeFile(
				new URL("package.json", childRoot),
				JSON.stringify({ name: "child", version }),
			);
			await writeFile(
				new URL("index.js", childRoot),
				"module.exports='local contents';",
			);
			await writeFile(
				new URL("package-lock.json", f.root),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/plugin": plugin,
						"node_modules/helper": {
							name: "helper",
							version: "1.0.0",
							optional: true,
							dependencies: {
								child: shared ? "^2" : "workspace:^2",
							},
						},
						[childSlot]: {
							link: true,
							resolved: "packages/child",
						},
						"packages/child": { name: "child", version },
					},
				}),
			);
			await writeFile(
				new URL("index.js", f.server),
				"import 'plugin';" +
					(shared ? "import 'child';" : "") +
					f.index,
			);
			const before = await snapshot(f.directory);
			const resolve = vi.fn(() =>
				Promise.resolve({
					version: "2.1.0",
					resolved: "https://example.test/child.tgz",
				}),
			);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{
							...settings,
							dependencyStrategy: "install",
							includeLocal: true,
						},
						{ resolve },
					),
				),
			);
			expect(resolve).not.toHaveBeenCalled();
			expect(await snapshot(f.directory)).toEqual(before);
			if (version === "1.0.0") {
				expect(result._tag).toBe("Left");
				return;
			}
			if (result._tag === "Left") throw result.left;
			const lock = result.right.mutations.find(
				(m) =>
					m.kind === "writeFile" &&
					m.path.pathname.endsWith("package-lock.json"),
			);
			if (lock?.kind !== "writeFile")
				throw new Error("Expected lockfile");
			expect(lock.contents).toContain(".yandex/dependencies");
			expect(lock.contents).not.toContain(
				"https://example.test/child.tgz",
			);
			if (shared) {
				expect(
					JSON.parse(lock.contents) as unknown,
				).toMatchObject({
					packages: { "node_modules/child": { version } },
				});
				expect(lock.contents).not.toContain(
					"node_modules/helper/node_modules/child",
				);
			}
		},
	);

	it.each(
		(["bundle", "install"] as const).flatMap(
			(dependencyStrategy) =>
				(
					[
						"import",
						"dynamic import",
						"query import",
						"fragment import",
					] as const
				).map((loader) => ({ dependencyStrategy, loader })),
		),
	)(
		"accounts for extensionless emitted ES modules ($loader, $dependencyStrategy)",
		async ({ dependencyStrategy, loader }) => {
			const f = await fixture();
			await writeFile(
				new URL("runtime-helper", f.server),
				"import 'example';export const ready=true;",
			);
			await writeFile(
				new URL("opaque-asset", f.server),
				Buffer.from([0, 255, 1, 0]),
			);
			await writeFile(
				new URL("index.js", f.server),
				{
					import: "import './runtime-helper';",
					"dynamic import": "await import('./runtime-helper');",
					// Node opens the file without the URL query or fragment.
					"query import": "import './runtime-helper?mode=one';",
					"fragment import": "import './runtime-helper#one';",
				}[loader] + f.index,
			);
			await mkdir(new URL("node_modules/example/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("node_modules/example/package.json", f.root),
				'{"name":"example","version":"1.2.3"}',
			);
			const before = await snapshot(f.directory);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{ ...settings, dependencyStrategy },
						{
							resolve: () =>
								Promise.resolve({ version: "1.2.3" }),
						},
					),
				),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			expect(result._tag).toBe(
				dependencyStrategy === "bundle" ? "Left" : "Right",
			);
			if (result._tag === "Left")
				expect(result.left.message).toContain("example");
			else {
				const lock = result.right.mutations.find(
					(m) =>
						m.kind === "writeFile" &&
						m.path.pathname.endsWith("package-lock.json"),
				);
				expect(
					lock?.kind === "writeFile" &&
						JSON.parse(lock.contents),
				).toMatchObject({
					packages: {
						"node_modules/example": { version: "1.2.3" },
					},
				});
			}
		},
	);

	it("bundles a server output whose package scope is the application's package.json", async () => {
		const f = await fixture();
		// Astro emits no package.json into the server output; nft traces the
		// application's one above it for the module type.
		await rm(new URL("package.json", f.server));
		await writeFile(
			new URL("package.json", f.build.config.root),
			'{"name":"app","type":"module"}',
		);
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
					{
						resolve: () => Promise.reject(new Error("unused")),
					},
				),
			),
		).resolves.toBeDefined();
	});

	it("rejects a server file that reads the application's package.json above the server output", async () => {
		const f = await fixture();
		await rm(new URL("package.json", f.server));
		await writeFile(
			new URL("package.json", f.build.config.root),
			'{"name":"app","type":"module"}',
		);
		await writeFile(
			new URL("index.js", f.server),
			`import { readFileSync } from "node:fs"; export const app = readFileSync(new URL("../../package.json", import.meta.url), "utf8");${f.index}`,
		);
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
					{
						resolve: () => Promise.reject(new Error("unused")),
					},
				),
			),
		).rejects.toThrow(
			/package\.json from outside the server output/,
		);
	});

	it.skipIf(process.platform === "win32")(
		"keeps an extensionless file longer than a string as an asset",
		async () => {
			const f = await fixture();
			// A sparse file: its size exceeds what a string holds without using the disk.
			const large = fileURLToPath(new URL("blob", f.server));
			await writeFile(large, "");
			await truncate(large, constants.MAX_STRING_LENGTH + 1);
			await expect(
				Effect.runPromise(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						settings,
						{
							resolve: () => Promise.reject(new Error("unused")),
						},
					),
				),
			).resolves.toBeDefined();
		},
	);

	it("accepts an install artifact whose node_modules is a link the install replaces", async () => {
		const f = await fixture();
		// A moved application can link node_modules to the original one; nft
		// lists the link it passes through.
		const original = await mkdtemp(
			join(tmpdir(), "astro-linked-modules-"),
		);
		directories.push(original);
		const store = join(original, "node_modules");
		await mkdir(join(store, "helper"), { recursive: true });
		const pkg = { name: "helper", version: "1.0.0" };
		await writeFile(
			join(store, "helper", "package.json"),
			JSON.stringify(pkg),
		);
		await writeFile(
			join(store, "helper", "index.js"),
			"export default 1;",
		);
		await symlink(
			store,
			fileURLToPath(new URL("node_modules", f.root)),
			"dir",
		);
		await writeFile(
			new URL("package-lock.json", f.root),
			JSON.stringify({
				lockfileVersion: 3,
				packages: {
					"node_modules/helper": {
						...pkg,
						resolved: "https://registry.example/helper.tgz",
						integrity: "sha512-helper",
					},
				},
			}),
		);
		await writeFile(
			new URL("index.js", f.server),
			"import 'helper';" + f.index,
		);
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{ resolve: () => Promise.resolve({}) },
				),
			),
		).resolves.toBeDefined();
	});

	it.each([
		{
			declaration: "export var handler = () => 'ready';",
			early: "undefined",
		},
		{
			declaration:
				"export function handler() { return 'ready'; }",
			early: "function",
		},
		{
			declaration:
				"var h = () => 'ready'; export { h as handler };",
			early: "undefined",
		},
	])(
		"keeps the handler's initialization timing for a cyclic importer: $declaration",
		async ({ declaration, early }) => {
			const directory = await mkdtemp(
				join(tmpdir(), "astro-handler-cycle-"),
			);
			directories.push(directory);
			await writeFile(
				join(directory, "entry.mjs"),
				wrapFunctionPolicy(
					`import "./reader.mjs"; ${declaration}`,
					{} as never,
				),
			);
			// The importer runs before entry.mjs's body, as in an import cycle.
			await writeFile(
				join(directory, "reader.mjs"),
				'import { handler } from "./entry.mjs"; globalThis.early = typeof handler;',
			);
			const { stdout } = await promisify(execFile)(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`const { handler } = await import(${JSON.stringify(pathToFileURL(join(directory, "entry.mjs")).href)}); console.log(globalThis.early, typeof handler);`,
				],
			);
			expect(stdout.trim()).toBe(`${early} function`);
		},
	);

	it("initializes a lexical handler's wrapper before later statements run", async () => {
		const directory = await mkdtemp(
			join(tmpdir(), "astro-handler-probe-"),
		);
		directories.push(directory);
		// probe() reads the exported handler through the cycle once it is initialized.
		await writeFile(
			join(directory, "entry.mjs"),
			wrapFunctionPolicy(
				`import { probe } from "./reader.mjs"; export const handler = () => "ready"; probe();`,
				{} as never,
			),
		);
		await writeFile(
			join(directory, "reader.mjs"),
			'import { handler } from "./entry.mjs"; export function probe() { globalThis.probed = handler(); }',
		);
		const { stdout } = await promisify(execFile)(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`await import(${JSON.stringify(pathToFileURL(join(directory, "entry.mjs")).href)}); console.log(globalThis.probed);`,
			],
		);
		expect(stdout.trim()).toBe("ready");
	});

	it("rejects an installed package that loads server output by a relative path", async () => {
		const f = await fixture();
		const pkg = { name: "example", version: "1.0.0" };
		await mkdir(new URL("node_modules/example/", f.root), {
			recursive: true,
		});
		await writeFile(
			new URL("node_modules/example/package.json", f.root),
			JSON.stringify({
				...pkg,
				type: "module",
				main: "index.mjs",
			}),
		);
		// From node_modules/example, ../../dist/function reaches the build's server output.
		await writeFile(
			new URL("node_modules/example/index.mjs", f.root),
			'import "../../dist/function/data.mjs";',
		);
		await writeFile(
			new URL("data.mjs", f.server),
			"export default 1;",
		);
		await writeFile(
			new URL("package-lock.json", f.root),
			JSON.stringify({
				lockfileVersion: 3,
				packages: {
					"node_modules/example": {
						...pkg,
						resolved: "https://registry.example/example.tgz",
						integrity: "sha512-example",
					},
				},
			}),
		);
		await writeFile(
			new URL("index.js", f.server),
			`import "example";${f.index}`,
		);
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{ resolve: () => Promise.resolve({}) },
				),
			),
		).rejects.toThrow(
			/data\.mjs by a relative path into the server output/,
		);
	});

	it("rejects a regular file configured as a static-only build's server output", async () => {
		const f = await fixture();
		const outDir = f.build.config.outDir;
		await writeFile(new URL("keep.txt", outDir), "keep");
		const build = {
			...f.build,
			config: {
				...f.build.config,
				build: {
					...f.build.config.build,
					server: new URL("keep.txt", outDir),
				},
			},
		};
		const routePlan = {
			...f.routePlan,
			routes: f.routePlan.routes.filter(
				(route) => route.kind === "prerendered",
			),
		};
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					build,
					routePlan,
					settings,
				),
			),
		).rejects.toThrow(/is not a directory/);
		expect(
			await readFile(new URL("keep.txt", outDir), "utf8"),
		).toBe("keep");
	});

	it("keeps relative loads between server modules in a server output below node_modules", async () => {
		const workspace = await mkdtemp(
			join(tmpdir(), "astro-workspace-"),
		);
		directories.push(workspace);
		await mkdir(join(workspace, "node_modules"));
		const f = await fixture(join(workspace, "node_modules"));
		await writeFile(
			new URL("data.mjs", f.server),
			"export default 1;",
		);
		await writeFile(
			new URL("index.js", f.server),
			`import "./data.mjs";${f.index}`,
		);
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{ resolve: () => Promise.resolve({}) },
				),
			),
		).resolves.toBeDefined();
	});

	it("completes a prerendered build whose leftover server output holds only an island manifest", async () => {
		const directory = await mkdtemp(
			join(tmpdir(), "astro-leftover-islands-"),
		);
		directories.push(directory);
		const root = pathToFileURL(directory + "/");
		const outDir = new URL("dist/", root);
		const server = new URL("server/", outDir);
		const client = new URL("client/", outDir);
		await mkdir(new URL("chunks/", server), { recursive: true });
		await mkdir(client, { recursive: true });
		// An earlier build left the island manifest; this build emitted no entrypoint.
		await writeFile(
			new URL(
				"chunks/_virtual_astro_server-island-manifest-x.js",
				server,
			),
			"var e=new Map([['Card',()=>import('../card.js')]]);export {e as serverIslandMap};",
		);
		const islandRoute = {
			type: "page",
			origin: "internal",
			params: ["name"],
			segments: [],
			pattern: "/_server-islands/[name]",
			patternRegex: /^\/_server-islands\/([^/]+?)\/?$/,
			entrypoint: "astro/runtime/server-islands",
			isPrerendered: false,
			fallbackRoutes: [],
			generate: () => "/_server-islands/name",
		};
		const manifest = await Effect.runPromise(
			completeBuild(
				{
					config: {
						root,
						outDir,
						base: "/",
						trailingSlash: "ignore",
						build: { server, client, format: "directory" },
						image: { endpoint: { route: "/_image" } },
					},
					resolvedRoutes: [islandRoute],
					routeComponents: new Map(),
					pages: [],
					emittedAssets: new Map(),
				} as never,
				{
					target: Options.Targets.ObjectStorageTarget,
					apiGateway: false,
					recursive404: false,
					prepareArtifacts: (_build, routePlan) =>
						Effect.succeed({ routePlan, functions: [] }),
				},
			),
		);
		expect(manifest.routes.onDemand).toEqual([]);
	});

	it("plans nothing to remove when a static-only build has no server output", async () => {
		const f = await fixture();
		const outDir = f.build.config.outDir;
		// A client link to a shared folder that would hold the absent server output.
		await mkdir(new URL("shared/", outDir));
		await symlink(
			"../shared",
			fileURLToPath(new URL("client/assets", outDir)),
			"dir",
		);
		const build = {
			...f.build,
			config: {
				...f.build.config,
				build: {
					...f.build.config.build,
					server: new URL("shared/function/", outDir),
				},
			},
		};
		const routePlan = {
			...f.routePlan,
			routes: f.routePlan.routes.filter(
				(route) => route.kind === "prerendered",
			),
		};
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				build,
				routePlan,
				settings,
			),
		);
		expect(plan.mutations).toEqual([]);
	});

	it("rejects an install artifact that reaches an installed package's file by a path", async () => {
		const f = await fixture();
		const pkg = { name: "example", version: "1.0.0" };
		await mkdir(new URL("node_modules/example/", f.root), {
			recursive: true,
		});
		await writeFile(
			new URL("node_modules/example/package.json", f.root),
			JSON.stringify(pkg),
		);
		await writeFile(
			new URL("node_modules/example/index.js", f.root),
			"export default 1;",
		);
		await writeFile(
			new URL("node_modules/example/data.mjs", f.root),
			"export default 2;",
		);
		await writeFile(
			new URL("package-lock.json", f.root),
			JSON.stringify({
				lockfileVersion: 3,
				packages: {
					"node_modules/example": {
						...pkg,
						resolved: "https://registry.example/example.tgz",
						integrity: "sha512-example",
					},
				},
			}),
		);
		// After a clean install, ../../node_modules leaves the artifact.
		await writeFile(
			new URL("index.js", f.server),
			`import "example"; import "../../node_modules/example/data.mjs";${f.index}`,
		);
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{ resolve: () => Promise.resolve({}) },
				),
			),
		).rejects.toThrow(
			/data\.mjs from outside the server output/,
		);
	});

	it.skipIf(process.platform === "win32")(
		"removes a static-only server output whose POSIX name is backslashes",
		async () => {
			const f = await fixture();
			const outDir = f.build.config.outDir;
			const server = new URL("%5C%5C/", outDir);
			await mkdir(server);
			const build = {
				...f.build,
				config: {
					...f.build.config,
					build: { ...f.build.config.build, server },
				},
			};
			const routePlan = {
				...f.routePlan,
				routes: f.routePlan.routes.filter(
					(route) => route.kind === "prerendered",
				),
			};
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					build,
					routePlan,
					settings,
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			await expect(lstat(server)).rejects.toMatchObject({
				code: "ENOENT",
			});
		},
	);

	it("rejects an install artifact that reads an application file outside the server output", async () => {
		const f = await fixture();
		await writeFile(
			new URL("data.json", new URL("../", f.server)),
			"{}",
		);
		await writeFile(
			new URL("index.js", f.server),
			`import { readFileSync } from "node:fs"; export const data = readFileSync(new URL("../data.json", import.meta.url), "utf8");${f.index}`,
		);
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{ resolve: () => Promise.reject(new Error("unused")) },
				),
			),
		).rejects.toThrow(
			/data\.json from outside the server output/,
		);
	});

	it("rejects a module-relative read of a file outside the application", async () => {
		// A workspace file beside the application, read relative to the module.
		const workspace = await mkdtemp(
			join(tmpdir(), "astro-function-workspace-"),
		);
		directories.push(workspace);
		const f = await fixture(workspace);
		await writeFile(join(workspace, "shared.json"), "{}");
		await writeFile(
			new URL("index.js", f.server),
			`import { readFileSync } from "node:fs"; export const shared = readFileSync(new URL("../../../shared.json", import.meta.url), "utf8");${f.index}`,
		);
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
					{
						resolve: () => Promise.reject(new Error("unused")),
					},
				),
			),
		).rejects.toThrow(
			/shared\.json from outside the server output/,
		);
	});

	it("bundles a server output that reads a runtime environment file outside the application", async () => {
		const f = await fixture();
		// A bundled libc probe reads system files such as /usr/bin/ldd.
		const environment = await mkdtemp(
			join(tmpdir(), "astro-function-env-"),
		);
		directories.push(environment);
		const probe = join(environment, "ldd");
		await writeFile(probe, "#!/bin/sh\n");
		await writeFile(
			new URL("index.js", f.server),
			`import { readFileSync } from "node:fs"; export const libc = () => readFileSync(${JSON.stringify(probe)}, "utf8");${f.index}`,
		);
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
					{
						resolve: () => Promise.reject(new Error("unused")),
					},
				),
			),
		).resolves.toBeDefined();
	});

	it("rejects a server file that reads server output by its absolute build path", async () => {
		const f = await fixture();
		const data = new URL("data.json", f.server);
		await writeFile(data, "{}");
		await writeFile(
			new URL("index.js", f.server),
			`import { readFileSync } from "node:fs"; export const data = readFileSync(${JSON.stringify(fileURLToPath(data))}, "utf8");${f.index}`,
		);
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
					{
						resolve: () => Promise.reject(new Error("unused")),
					},
				),
			),
		).rejects.toThrow(
			/data\.json by its absolute build path.*import\.meta\.url or __filename/s,
		);
	});

	it("accepts a server file that reads server output relative to the module", async () => {
		const f = await fixture();
		await writeFile(new URL("data.json", f.server), "{}");
		await writeFile(
			new URL("index.js", f.server),
			`import { readFileSync } from "node:fs"; export const data = readFileSync(new URL("./data.json", import.meta.url), "utf8");${f.index}`,
		);
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
					{
						resolve: () => Promise.reject(new Error("unused")),
					},
				),
			),
		).resolves.toBeDefined();
	});

	it.each([
		{
			loader: "a traced native addon",
			source:
				"const load = createRequire(import.meta.url); load('../addon.node');",
			accepted: false,
		},
		{
			loader: "a data file read at runtime",
			source:
				"import { readFileSync } from 'node:fs'; export const data = readFileSync(new URL('../data.json', import.meta.url), 'utf8');",
			accepted: false,
			message:
				/data\.json from outside the server output.*Emit the file into the server output\.$/s,
		},
		{
			loader: "only builtins",
			source:
				"const load = createRequire(import.meta.url); load('node:fs');",
			accepted: true,
		},
	])(
		"checks bundle loads outside the server output ($loader)",
		async ({ source, accepted, message }) => {
			const f = await fixture();
			// The addon sits beside the server output, which the artifact does not ship.
			await writeFile(
				new URL("addon.node", new URL("../", f.server)),
				Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
			);
			await writeFile(
				new URL("data.json", new URL("../", f.server)),
				"{}",
			);
			await writeFile(
				new URL("index.js", f.server),
				`import { createRequire } from "node:module"; ${source}${f.index}`,
			);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						settings,
						{
							resolve: () => Promise.reject(new Error("unused")),
						},
					),
				),
			);
			expect(result._tag).toBe(accepted ? "Right" : "Left");
			if (result._tag === "Left")
				expect(result.left.message).toMatch(
					message ??
						/native runtime module.*addon\.node.*dependencyStrategy: "install"/s,
				);
		},
	);

	it.each([
		"new URL",
		"import.meta.resolve",
		"require.resolve",
	] as const)(
		"keeps a parseable extensionless text asset through %s",
		async (operation) => {
			const f = await fixture();
			const contents = "require(theme)";
			await writeFile(new URL("template", f.server), contents);
			const preamble =
				'import { readFileSync } from "node:fs"; import { createRequire } from "node:module";';
			const target =
				operation === "new URL"
					? 'new URL("./template", import.meta.url)'
					: operation === "import.meta.resolve"
						? 'new URL(import.meta.resolve("./template"))'
						: 'createRequire(import.meta.url).resolve("./template")';
			await writeFile(
				new URL("index.js", f.server),
				`${preamble} export const text = readFileSync(${target}, "utf8");\n${f.index}`,
			);
			const check = async (cwd: string) => {
				const result = await promisify(execFile)(
					process.execPath,
					[
						"--input-type=module",
						"-e",
						'import { text } from "./index.js"; console.log(text);',
					],
					{ cwd },
				);
				expect(result.stdout.trim()).toBe(contents);
			};
			await check(fileURLToPath(f.server));
			const before = await snapshot(f.directory);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(f.build, f.routePlan, {
					...settings,
					dependencyStrategy: "install",
				}),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const isolated = await mkdtemp(
				join(tmpdir(), "extensionless-text-"),
			);
			directories.push(isolated);
			await cp(f.server, isolated, { recursive: true });
			await check(isolated);
		},
	);

	it.each([
		{ file: "optional" },
		{
			file: "nested/esm/optional",
		},
		{
			file: "nested/optional",
			source: "module.exports = ;",
		},
		{
			file: "nested/optional",
			source: "export const ready = true;",
			manifest: "{",
		},
	])(
		"preserves an optional extensionless import fallback ($file, manifest: $manifest)",
		async ({
			file,
			source: contents = "export const broken = ;",
			manifest = '{"type":"commonjs"}',
		}) => {
			const f = await fixture();
			if (file.startsWith("nested/")) {
				await mkdir(new URL("nested/esm/", f.server), {
					recursive: true,
				});
				await writeFile(
					new URL("nested/package.json", f.server),
					manifest,
				);
				await writeFile(
					new URL("nested/esm/package.json", f.server),
					'{"type":"module"}',
				);
			}
			await writeFile(new URL(file, f.server), contents);
			const request = JSON.stringify("./" + file);
			const source = `export async function observe() { try { const loaded = await import(${request}); return loaded.default; } catch (error) { if (!(error instanceof SyntaxError) && error?.code !== "ERR_INVALID_PACKAGE_CONFIG") throw error; return "fallback"; } }`;
			await writeFile(
				new URL("index.js", f.server),
				source + f.index,
			);
			const check = async (cwd: string) => {
				const { stdout } = await promisify(execFile)(
					process.execPath,
					[
						"--input-type=module",
						"-e",
						'import { observe } from "./index.js"; console.log(await observe());',
					],
					{ cwd },
				);
				expect(stdout.trim()).toBe("fallback");
			};
			await check(fileURLToPath(f.server));
			const before = await snapshot(f.directory);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(f.build, f.routePlan, {
					...settings,
					dependencyStrategy: "install",
				}),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const isolated = await mkdtemp(
				join(tmpdir(), "optional-extensionless-"),
			);
			directories.push(isolated);
			await cp(f.server, isolated, { recursive: true });
			await check(isolated);
		},
	);

	it.each([false, true])(
		"preserves a nested helper's absent optional peer across a hoist barrier (conflict: %s)",
		async (conflict) => {
			const f = await fixture();
			const manifests = {
				"node_modules/alpha": {
					name: "alpha",
					version: "1.0.0",
					dependencies: { helper: "1.0.0", shared: "1.0.0" },
				},
				"node_modules/alpha/node_modules/helper": {
					name: "helper",
					version: "1.0.0",
					peerDependencies: { shared: "^1", host: "^1" },
					peerDependenciesMeta: { host: { optional: true } },
				},
				"node_modules/alpha/node_modules/shared": {
					name: "shared",
					version: "1.0.0",
				},
				"node_modules/shared": {
					name: "shared",
					version: "2.0.0",
				},
				"node_modules/beta": {
					name: "beta",
					version: "1.0.0",
					...(conflict
						? { dependencies: { host: "2.0.0" } }
						: {}),
				},
				...(conflict
					? {
							"node_modules/beta/node_modules/host": {
								name: "host",
								version: "2.0.0",
							},
						}
					: {}),
			};
			for (const [path, manifest] of Object.entries(manifests)) {
				const directory = new URL(path + "/", f.root);
				await mkdir(directory, { recursive: true });
				await writeFile(
					new URL("package.json", directory),
					JSON.stringify(manifest),
				);
			}
			await writeFile(
				new URL("index.js", f.server),
				`import 'alpha';import 'beta';import 'shared';${f.index}`,
			);
			const before = await snapshot(f.directory);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{
						resolve: (_name, version) =>
							Promise.resolve({ version }),
					},
				),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			const lock = plan.mutations.find(
				(mutation) =>
					mutation.kind === "writeFile" &&
					mutation.path.pathname.endsWith("package-lock.json"),
			);
			if (lock?.kind !== "writeFile")
				throw new Error("Expected lockfile");
			const { packages } = JSON.parse(lock.contents) as {
				packages: Record<string, unknown>;
			};
			expect(
				packages["node_modules/alpha/node_modules/helper"],
			).toMatchObject({
				peerDependencies: { host: "^1", shared: "1.0.0" },
			});
			expect(packages).not.toHaveProperty("node_modules/host");
			expect(packages).not.toHaveProperty(
				"node_modules/alpha/node_modules/host",
			);
			if (conflict)
				expect(
					packages["node_modules/beta/node_modules/host"],
				).toMatchObject({ version: "2.0.0" });
		},
	);

	it.each([
		"absent-compatible",
		"absent-incompatible",
		"unreserved",
		"inherited",
	])(
		"preserves explicit optional peer absence when an optional helper needs a peer (%s)",
		async (mode) => {
			const f = await fixture();
			const reserved = mode.startsWith("absent-");
			const plugin = {
				name: "plugin",
				version: "1.0.0",
				optionalDependencies: { helper: "^1" },
				...(reserved
					? {
							peerDependencies: {
								host: mode === "absent-compatible" ? "^1" : "^2",
							},
							peerDependenciesMeta: { host: { optional: true } },
						}
					: {}),
			};
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					dependencies: {
						plugin: "1.0.0",
						...(mode === "inherited" ? { host: "2.0.0" } : {}),
					},
				}),
			);
			const directory = new URL("node_modules/plugin/", f.root);
			await mkdir(directory, { recursive: true });
			await writeFile(
				new URL("package.json", directory),
				JSON.stringify(plugin),
			);
			if (mode === "inherited") {
				const host = new URL("node_modules/host/", f.root);
				await mkdir(host, { recursive: true });
				await writeFile(
					new URL("package.json", host),
					JSON.stringify({ name: "host", version: "2.0.0" }),
				);
			}
			await writeFile(
				new URL("index.js", f.server),
				`${mode === "inherited" ? "import 'host';" : ""}import 'plugin';${f.index}`,
			);
			const before = await snapshot(f.directory);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{ ...settings, dependencyStrategy: "install" },
						{
							resolve: (name, range) =>
								Promise.resolve(
									name === "plugin"
										? plugin
										: name === "helper"
											? {
													version: "1.0.0",
													peerDependencies: { host: "^1" },
												}
											: {
													version:
														range === "2.0.0"
															? "2.0.0"
															: "1.0.0",
												},
								),
						},
					),
				),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			if (reserved) {
				expect(result).toMatchObject({
					_tag: "Left",
					left: { _tag: "UnresolvedDependency" },
				});
				if (result._tag === "Left")
					expect(result.left.message).toContain("host");
				return;
			}
			expect(result._tag).toBe("Right");
			if (result._tag !== "Right") return;
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(result.right),
			);
			const lock = JSON.parse(
				await readFile(
					new URL("package-lock.json", f.server),
					"utf8",
				),
			) as { packages: Record<string, { version?: string }> };
			expect(
				lock.packages[
					mode === "inherited"
						? "node_modules/plugin/node_modules/host"
						: "node_modules/host"
				]?.version,
			).toBe("1.0.0");
			if (mode === "inherited")
				expect(lock.packages["node_modules/host"]?.version).toBe(
					"2.0.0",
				);
		},
	);

	it.each(
		["parent", "alias-first"].flatMap((importMode) =>
			[false, true].flatMap((registryOverride) =>
				[false, true].map((includeLocal) => ({
					importMode,
					registryOverride,
					includeLocal,
				})),
			),
		),
	)(
		"uses the nested binding owner's override context independently of visit order: %j",
		async ({ importMode, registryOverride, includeLocal }) => {
			const f = await fixture();
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					dependencies:
						importMode === "parent"
							? { parent: "1.0.0" }
							: { a: "npm:child@1.0.0", z: "npm:parent@1.0.0" },
					...(registryOverride
						? {
								overrides: {
									[importMode === "parent" ? "parent" : "z"]: {
										leaf: "1.0.0",
									},
								},
							}
						: {}),
				}),
			);
			for (const [path, name, deps] of [
				[
					"parent",
					"parent",
					{ child: "1.0.0", leaf: "github:owner/leaf#main" },
				],
				["parent/node_modules/child", "child", { leaf: "^1" }],
				["parent/node_modules/leaf", "leaf", {}],
			] as const) {
				const dir = new URL(`node_modules/${path}/`, f.root);
				await mkdir(dir, { recursive: true });
				await writeFile(
					new URL("package.json", dir),
					JSON.stringify({
						name,
						version: "1.0.0",
						dependencies: deps,
					}),
				);
				await writeFile(
					new URL("index.js", dir),
					name === "leaf"
						? "module.exports={value:'selected-local'};"
						: name === "child"
							? "module.exports=require('leaf');"
							: "const leaf=require('leaf');module.exports=leaf.value+':'+(leaf===require('child'));",
				);
			}
			if (importMode === "alias-first") {
				await symlink(
					new URL(
						"node_modules/parent/node_modules/child/",
						f.root,
					),
					new URL("node_modules/a", f.root),
					"dir",
				);
				await symlink(
					new URL("node_modules/parent/", f.root),
					new URL("node_modules/z", f.root),
					"dir",
				);
			}
			await writeFile(
				new URL("index.js", f.server),
				`import '${importMode === "parent" ? "parent" : "a"}';${f.index}`,
			);

			const metadata: Record<
				string,
				{
					version: string;
					resolved?: string;
					integrity?: string;
				}
			> = {};
			if (includeLocal && !registryOverride) {
				for (const name of ["parent", "child"]) {
					const dir = join(
						f.directory,
						"node_modules/parent",
						name === "child" ? "node_modules/child" : "",
					);
					await npmCli(
						[
							"pack",
							"--ignore-scripts",
							"--pack-destination",
							f.directory,
						],
						{ cwd: dir },
					);
					const tarball = join(f.directory, `${name}-1.0.0.tgz`);
					metadata[name] = {
						version: "1.0.0",
						resolved: pathToFileURL(tarball).href,
						integrity:
							"sha512-" +
							createHash("sha512")
								.update(await readFile(tarball))
								.digest("base64"),
					};
				}
			}
			const resolve = vi.fn((name: string, version: string) =>
				Promise.resolve({ ...metadata[name], version }),
			);
			const before = await snapshot(f.directory);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{
							...settings,
							dependencyStrategy: "install",
							includeLocal,
						},
						{ resolve },
					),
				),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			if (!registryOverride && !includeLocal) {
				expect(result._tag).toBe("Left");
				if (result._tag === "Left")
					expect(result.left.message).toContain("includeLocal");
				return;
			}
			expect(result._tag).toBe("Right");
			if (result._tag !== "Right") return;
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(result.right),
			);
			const lock = await readFile(
				new URL("package-lock.json", f.server),
				"utf8",
			);
			if (registryOverride)
				expect(lock).not.toContain(".yandex/dependencies/");
			else expect(lock).toContain(".yandex/dependencies/");
			if (!registryOverride) {
				// Run outside the fixture so module resolution cannot fall back to source packages.
				const isolated = await mkdtemp(
					join(tmpdir(), "artifact-install-"),
				);
				directories.push(isolated);
				await cp(f.server, isolated, { recursive: true });
				await npmCli(
					[
						"ci",
						"--offline",
						"--no-audit",
						"--no-fund",
						"--registry=http://127.0.0.1:1",
					],
					{ cwd: isolated },
				);
				const expression =
					importMode === "parent"
						? "console.log(require('parent'))"
						: "console.log(require('a').value)";
				const run = await promisify(execFile)(
					process.execPath,
					["-e", expression],
					{ cwd: isolated },
				);
				expect(run.stdout.trim()).toBe(
					importMode === "parent"
						? "selected-local:true"
						: "selected-local",
				);
			}
		},
	);

	it.each(["parent", "leaf"])(
		"uses a registry override for a root Git binding reached through %s",
		async (imported) => {
			const f = await fixture();
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					dependencies: {
						parent: "1.0.0",
						leaf: "github:owner/leaf#main",
					},
					overrides: { leaf: "1.0.0" },
				}),
			);
			for (const name of ["parent", "leaf"]) {
				const dir = new URL(`node_modules/${name}/`, f.root);
				await mkdir(dir, { recursive: true });
				await writeFile(
					new URL("package.json", dir),
					JSON.stringify({
						name,
						version: "1.0.0",
						...(name === "parent"
							? { dependencies: { leaf: "^1" } }
							: {}),
					}),
				);
			}
			await writeFile(
				new URL("index.js", f.server),
				`import '${imported}';${f.index}`,
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{
						resolve: (_name: string, version: string) =>
							Promise.resolve({ version }),
					},
				),
			);
			expect(plan.plannedOutput.functions).toHaveLength(1);
		},
	);

	it.each(
		[
			"hoisted",
			"hoisted-alias",
			"override",
			"app-bundle-list",
			"app-bundle-all",
		].flatMap((mode) =>
			(mode.startsWith("app-bundle")
				? ["github:owner/leaf#main"]
				: [
						"github:owner/leaf#main",
						"https://example.test/leaf.tgz",
						"file:../leaf",
						"workspace:*",
					]
			).flatMap((spec) =>
				[false, true].map((includeLocal) => ({
					mode,
					spec,
					includeLocal,
				})),
			),
		),
	)(
		"preserves installed binding provenance across runtime edges: %j",
		async ({ mode, spec, includeLocal }) => {
			const f = await fixture();
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					dependencies: {
						parent: "1.0.0",
						...(mode === "hoisted" ||
						mode.startsWith("app-bundle")
							? { leaf: spec }
							: mode === "hoisted-alias"
								? { "local-leaf": spec }
								: {}),
					},
					...(mode === "app-bundle-list"
						? { bundleDependencies: ["leaf"] }
						: mode === "app-bundle-all"
							? { bundleDependencies: true }
							: {}),
					...(mode === "override"
						? { overrides: { leaf: spec } }
						: {}),
				}),
			);
			for (const [name, manifest] of Object.entries({
				parent: {
					version: "1.0.0",
					dependencies: { leaf: "^1" },
				},
				leaf: { version: "1.0.0" },
			})) {
				const dir = new URL(`node_modules/${name}/`, f.root);
				await mkdir(dir, { recursive: true });
				await writeFile(
					new URL("package.json", dir),
					JSON.stringify({ name, ...manifest }),
				);
				await writeFile(
					new URL("index.js", dir),
					name === "parent"
						? "module.exports=require('leaf');"
						: "module.exports='exact-local';",
				);
			}
			if (mode === "hoisted-alias")
				await symlink(
					new URL("node_modules/leaf/", f.root),
					new URL("node_modules/local-leaf", f.root),
					"dir",
				);
			await writeFile(
				new URL("index.js", f.server),
				`import 'parent';${f.index}`,
			);
			const leafRegistry = vi.fn(() =>
				Promise.reject(
					new Error(
						"Registry substitution for selected local leaf",
					),
				),
			);

			let parentMetadata: {
				version: string;
				resolved?: string;
				integrity?: string;
			} = { version: "1.0.0" };
			if (includeLocal) {
				await npmCli(
					[
						"pack",
						"--ignore-scripts",
						"--pack-destination",
						f.directory,
					],
					{ cwd: join(f.directory, "node_modules/parent") },
				);
				const tarball = join(f.directory, "parent-1.0.0.tgz");
				parentMetadata = {
					version: "1.0.0",
					resolved: pathToFileURL(tarball).href,
					integrity:
						"sha512-" +
						createHash("sha512")
							.update(await readFile(tarball))
							.digest("base64"),
				};
			}
			const before = await snapshot(f.directory);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{
							...settings,
							dependencyStrategy: "install",
							includeLocal,
						},
						{
							resolve: (name: string, version: string) =>
								name === "leaf"
									? leafRegistry()
									: Promise.resolve({
											...parentMetadata,
											version,
										}),
						},
					),
				),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			if (!includeLocal) {
				expect(result._tag).toBe("Left");
				if (result._tag === "Left")
					expect(result.left.message).toContain("includeLocal");
				return;
			}
			expect(result._tag).toBe("Right");
			expect(leafRegistry).not.toHaveBeenCalled();
			if (result._tag !== "Right") return;
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(result.right),
			);
			const lock = await readFile(
				new URL("package-lock.json", f.server),
				"utf8",
			);
			expect(lock).toContain(".yandex/dependencies/");
			// Run outside the fixture so module resolution cannot fall back to source packages.
			const isolated = await mkdtemp(
				join(tmpdir(), "artifact-install-"),
			);
			directories.push(isolated);
			await cp(f.server, isolated, { recursive: true });
			await npmCli(
				[
					"ci",
					"--offline",
					"--no-audit",
					"--no-fund",
					"--registry=http://127.0.0.1:1",
				],
				{ cwd: isolated },
			);
			const executed = await promisify(execFile)(
				process.execPath,
				["-e", "console.log(require('parent'))"],
				{ cwd: isolated },
			);
			expect(executed.stdout.trim()).toBe("exact-local");
		},
	);

	it.each([
		{
			spec: "github:owner/parent#main",
			key: "parent@^1",
			leaf: "1.0.0",
		},
		{
			spec: "git+https://example.test/parent.git#abcdef",
			key: "parent@^1",
			leaf: "1.0.0",
		},
		{
			spec: "owner/parent#v1.0.0",
			key: "parent@^1",
			leaf: "1.0.0",
		},
		{
			spec: "git+ssh://git@example.test/parent.git#main",
			key: "parent@^1",
			leaf: "1.0.0",
		},
		{
			spec: "https://github.com/owner/parent#main",
			key: "parent@^1",
			leaf: "1.0.0",
		},
		{
			spec: "github:owner/parent#semver:^3",
			key: "parent@^1",
			leaf: "1.0.0",
		},
		{
			spec: "github:owner/parent#semver:^1",
			key: "parent@^1",
			leaf: "2.0.0",
		},
		{
			spec: "github:owner/parent#main",
			key: "parent",
			leaf: "2.0.0",
		},
		// npm reads an empty qualifier as "*".
		{
			spec: "github:owner/parent#main",
			key: "parent@",
			leaf: "2.0.0",
		},
		{
			spec: "github:owner/parent#main",
			key: "parent@^1",
			field: "devDependencies",
			leaf: "1.0.0",
		},
		{
			spec: "github:owner/parent#main",
			key: "parent@^1",
			field: "peerDependencies",
			leaf: "1.0.0",
		},
		{ spec: "next", key: "parent@^1", leaf: "2.0.0" },
		{ spec: "file:../parent", key: "parent@^1", leaf: "2.0.0" },
	])(
		"matches Git override qualifiers without widening commit/tag requirements: %j",
		async ({ spec, key, leaf, field = "dependencies" }) => {
			const f = await fixture();
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					[field]: { parent: spec },
					overrides: { [key]: { leaf: "2.0.0" } },
				}),
			);
			for (const [name, manifest] of Object.entries({
				parent: {
					version: "1.0.0",
					dependencies: { leaf: "^1" },
				},
				leaf: { version: leaf },
			})) {
				const dir = new URL(`node_modules/${name}/`, f.root);
				await mkdir(dir, { recursive: true });
				await writeFile(
					new URL("package.json", dir),
					JSON.stringify({ name, ...manifest }),
				);
			}
			await writeFile(
				new URL("index.js", f.server),
				`import 'parent';${f.index}`,
			);
			const resolve = vi.fn((_name: string, version: string) =>
				Promise.resolve({ version }),
			);
			const before = await snapshot(f.directory);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{
						...settings,
						dependencyStrategy: "install",
						includeLocal: true,
					},
					{ resolve },
				),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const lock = JSON.parse(
				await readFile(
					new URL("package-lock.json", f.server),
					"utf8",
				),
			) as {
				packages: Record<
					string,
					{
						version?: string;
						dependencies?: Record<string, string>;
					}
				>;
			};
			const entries = Object.entries(lock.packages).filter(
				([path]) => path.endsWith("node_modules/leaf"),
			);
			expect(entries).toHaveLength(1);
			expect(entries[0]?.[1].version).toBe(leaf);
		},
	);

	it.each([
		{
			rule: { leaf: "2.0.0" },
			key: "parent@^1",
			accepted: true,
		},
		{
			rule: { ".": "~1.2.0", leaf: "2.0.0" },
			key: "parent@^1",
			accepted: false,
		},
		{
			rule: { leaf: "2.0.0" },
			key: "parent@*",
			accepted: false,
		},
	])(
		"applies the matched override range without a replacement value: $key $rule",
		async ({ rule, key, accepted }) => {
			const f = await fixture();
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					dependencies: { carrier: "1.0.0" },
					overrides: { [key]: rule },
				}),
			);
			for (const [name, manifest] of Object.entries({
				carrier: {
					version: "1.0.0",
					dependencies: { parent: "~1.2.0" },
				},
				parent: { version: "1.9.0" },
			})) {
				const dir = new URL(`node_modules/${name}/`, f.root);
				await mkdir(dir, { recursive: true });
				await writeFile(
					new URL("package.json", dir),
					JSON.stringify({ name, ...manifest }),
				);
			}
			await writeFile(
				new URL("index.js", f.server),
				`import 'carrier';${f.index}`,
			);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{ ...settings, dependencyStrategy: "install" },
						{
							resolve: (_name: string, version: string) =>
								Promise.resolve({ version }),
						},
					),
				),
			);
			if (!accepted) {
				expect(result._tag).toBe("Left");
				return;
			}
			if (result._tag === "Left") throw result.left;
			const lock = result.right.mutations.find(
				(m) =>
					m.kind === "writeFile" &&
					m.path.pathname.endsWith("package-lock.json"),
			);
			expect(
				lock?.kind === "writeFile" && JSON.parse(lock.contents),
			).toMatchObject({
				packages: {
					"node_modules/parent": { version: "1.9.0" },
				},
			});
		},
	);

	it.each([
		"file:../host",
		"link:../host",
		"workspace:*",
		"github:owner/host#main",
		"https://example.test/host.tgz",
	])(
		"classifies installed runtime peers before plugin dev requirements: %s",
		async (dev) => {
			const f = await fixture();
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					dependencies: { plugin: "1.0.0", host: "^1" },
				}),
			);
			for (const [name, manifest] of Object.entries({
				plugin: {
					version: "1.0.0",
					peerDependencies: { host: "^1" },
					devDependencies: { host: dev },
				},
				host: { version: "1.0.0" },
			})) {
				const dir = new URL(`node_modules/${name}/`, f.root);
				await mkdir(dir, { recursive: true });
				await writeFile(
					new URL("package.json", dir),
					JSON.stringify({ name, ...manifest }),
				);
			}
			await writeFile(
				new URL("package-lock.json", f.root),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/plugin": {
							version: "1.0.0",
							peerDependencies: { host: "^1" },
						},
						"node_modules/host": {
							version: "1.0.0",
							resolved: "https://registry.example/host.tgz",
							integrity: "sha512-host",
						},
					},
				}),
			);
			await writeFile(
				new URL("index.js", f.server),
				`import 'plugin';${f.index}`,
			);
			const resolve = vi.fn(() =>
				Promise.reject(new Error("Unexpected registry lookup")),
			);
			const before = await snapshot(f.directory);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{ resolve },
				),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			expect(resolve).not.toHaveBeenCalled();
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const lock = await readFile(
				new URL("package-lock.json", f.server),
				"utf8",
			);
			expect(JSON.parse(lock) as unknown).toMatchObject({
				packages: {
					"node_modules/host": {
						version: "1.0.0",
						resolved: "https://registry.example/host.tgz",
						integrity: "sha512-host",
					},
				},
			});
			expect(lock).not.toContain(".yandex/dependencies");
		},
	);

	it.each(
		["file:../host", "workspace:*"].flatMap((dev) =>
			[false, true].map((peer) => ({ dev, peer })),
		),
	)(
		"retains the application's dev-local runtime source boundary: %j",
		async ({ dev, peer }) => {
			const f = await fixture();
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					devDependencies: { host: dev },
					...(peer ? { peerDependencies: { host: "^1" } } : {}),
				}),
			);
			await mkdir(new URL("node_modules/host/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("node_modules/host/package.json", f.root),
				JSON.stringify({ name: "host", version: "1.0.0" }),
			);
			await writeFile(
				new URL("index.js", f.server),
				`import 'host';${f.index}`,
			);
			const before = await snapshot(f.directory);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{ ...settings, dependencyStrategy: "install" },
						{
							resolve: () =>
								Promise.reject(
									new Error("Unexpected registry lookup"),
								),
						},
					),
				),
			);
			expect(result._tag).toBe("Left");
			if (result._tag === "Left")
				expect(result.left.message).toContain("includeLocal");
			expect(await snapshot(f.directory)).toEqual(before);
		},
	);

	it.each([
		{ includeLocal: false, ancestorPnpm: false },
		{ includeLocal: true, ancestorPnpm: false },
		{ includeLocal: true, ancestorPnpm: true },
	])(
		"honors the root dev tarball over the production range: %j",
		async ({ includeLocal, ancestorPnpm }) => {
			let ancestor: string | undefined;
			if (ancestorPnpm) {
				ancestor = await mkdtemp(
					join(tmpdir(), "unrelated-pnpm-"),
				);
				directories.push(ancestor);
				await mkdir(join(ancestor, "node_modules"));
				await writeFile(
					join(ancestor, "node_modules", ".modules.yaml"),
					"layoutVersion: 5\n",
				);
			}
			const f = await fixture(ancestor);
			const parent = new URL("node_modules/parent/", f.root);
			const resolved = "file:../parent-2.0.0.tgz";
			await mkdir(parent, { recursive: true });
			await writeFile(
				new URL("package.json", parent),
				JSON.stringify({
					name: "parent",
					version: "2.0.0",
					main: "index.cjs",
				}),
			);
			await writeFile(
				new URL("index.cjs", parent),
				'module.exports = "local parent";',
			);
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					dependencies: { parent: "^1" },
					devDependencies: { parent: resolved },
				}),
			);
			await writeFile(
				new URL("package-lock.json", f.root),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/parent": {
							version: "2.0.0",
							resolved,
						},
					},
				}),
			);
			await writeFile(
				new URL("index.js", f.server),
				`import "parent";${f.index}`,
			);
			const before = await snapshot(f.directory);
			const resolve = vi.fn(() =>
				Promise.reject(new Error("Unexpected registry lookup")),
			);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{
							...settings,
							dependencyStrategy: "install",
							includeLocal,
						},
						{ resolve },
					),
				),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			expect(resolve).not.toHaveBeenCalled();
			if (!includeLocal) {
				expect(result._tag).toBe("Left");
				if (result._tag === "Left")
					expect(result.left.message).toContain("includeLocal");
				return;
			}
			if (result._tag === "Left") throw result.left;
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(result.right),
			);
			const lock = await readFile(
				new URL("package-lock.json", f.server),
				"utf8",
			);
			expect(lock).toContain(".yandex/dependencies");
			expect(lock).not.toContain(resolved);
			// Run outside the fixture so module resolution cannot fall back to source packages.
			const isolated = await mkdtemp(
				join(tmpdir(), "artifact-install-"),
			);
			directories.push(isolated);
			await cp(f.server, isolated, { recursive: true });
			await npmCli(
				[
					"ci",
					"--offline",
					"--ignore-scripts",
					"--no-audit",
					"--no-fund",
				],
				{ cwd: isolated },
			);
			const { stdout } = await promisify(execFile)(
				process.execPath,
				["-e", 'process.stdout.write(require("parent"))'],
				{ cwd: isolated },
			);
			expect(stdout).toBe("local parent");
		},
	);

	it.each([
		{
			requirement: "file:../child.tgz",
			version: "1.0.0-beta.1",
			accepted: true,
		},
		{
			requirement: "file:../child.tgz",
			version: "1.0.0",
			accepted: true,
		},
		{
			requirement: "workspace:^1",
			version: "1.0.0-beta.1",
			accepted: false,
		},
	])(
		"pins exact local versions under the declared constraint: %j",
		async ({ requirement, version, accepted }) => {
			const f = await fixture();
			const parent = new URL("node_modules/parent/", f.root);
			const child = new URL("node_modules/child/", parent);
			await mkdir(child, { recursive: true });
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					dependencies: { parent: "file:../parent.tgz" },
				}),
			);
			await writeFile(
				new URL("package.json", parent),
				JSON.stringify({
					name: "parent",
					version: "1.0.0",
					dependencies: { child: requirement },
				}),
			);
			await writeFile(
				new URL("package.json", child),
				JSON.stringify({ name: "child", version }),
			);
			await writeFile(
				new URL("index.js", child),
				'module.exports = "local";',
			);
			await writeFile(
				new URL("index.js", f.server),
				`import "parent";${f.index}`,
			);
			const before = await snapshot(f.directory);
			const resolve = vi.fn(() =>
				Promise.reject(new Error("Unexpected registry lookup")),
			);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{
							...settings,
							dependencyStrategy: "install",
							includeLocal: true,
						},
						{ resolve },
					),
				),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			expect(resolve).not.toHaveBeenCalled();
			expect(result._tag).toBe(accepted ? "Right" : "Left");
			if (!accepted || result._tag === "Left") return;
			const lock = result.right.mutations.find(
				(mutation) =>
					mutation.kind === "writeFile" &&
					mutation.path.pathname.endsWith("package-lock.json"),
			);
			if (lock?.kind !== "writeFile")
				throw new Error("Expected lockfile");
			const { packages } = JSON.parse(lock.contents) as {
				packages: Record<
					string,
					{ version: string; resolved?: string }
				>;
			};
			const local = Object.entries(packages).find(([path]) =>
				path.endsWith("node_modules/child"),
			);
			expect(local?.[1].version).toBe(version);
			expect(local?.[1].resolved).toContain(
				".yandex/dependencies/",
			);
		},
	);

	it.each(
		[
			'import "data:text/javascript,export default 1";',
			'import " data:text/javascript,export default 1";',
			'import "data:text/javascript,export default 10 % 3#fragment";',
			'import.meta.resolve("data:text/javascript,export * from %27node:module%27");',
			'await import("data:text/javascript,export default 1");',
			'export {default as inlineValue} from "data:text/javascript,export default 1";',
			`import "data:text/javascript;base64,${Buffer.from("export default 1").toString("base64")}";`,
			'import "data:text/javascript,import%20%27node:path%27;export%20default%201";',
		].flatMap((source) =>
			["bundle", "install"].map((dependencyStrategy) => ({
				source,
				dependencyStrategy: dependencyStrategy as
					"bundle" | "install",
			})),
		),
	)(
		"keeps inline data modules outside npm package planning: %j",
		async ({ source, dependencyStrategy }) => {
			const f = await fixture();
			await writeFile(
				new URL("index.js", f.server),
				`${source}${f.index}`,
			);
			const resolve = vi.fn(() =>
				Promise.reject(new Error("Unexpected registry lookup")),
			);
			const before = await snapshot(f.directory);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy },
					{ resolve },
				),
			);
			expect(resolve).not.toHaveBeenCalled();
			expect(await snapshot(f.directory)).toEqual(before);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const pkg = JSON.parse(
				await readFile(
					new URL("package.json", f.server),
					"utf8",
				),
			) as { dependencies?: Record<string, string> };
			expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
			expect(
				await readFile(new URL("index.js", f.server), "utf8"),
			).toContain("data:text/javascript");
		},
	);

	it.each([200, 401])(
		"uses project scoped registry and credentials without public fallback (HTTP %s)",
		async (status) => {
			const f = await fixture();
			const requests: Array<{
				url: string;
				authorized: boolean;
			}> = [];
			const registry = createServer((req, res) => {
				requests.push({
					url: req.url ?? "",
					authorized:
						req.headers.authorization ===
						"Bearer fixture-private-token",
				});
				if (
					status !== 200 ||
					req.headers.authorization !==
						"Bearer fixture-private-token"
				) {
					res.writeHead(401);
					res.end("{}");
					return;
				}
				res.setHeader("content-type", "application/json");
				res.end(
					JSON.stringify({
						name: "@corp/example",
						"dist-tags": { latest: "1.0.0" },
						versions: {
							"1.0.0": {
								name: "@corp/example",
								version: "1.0.0",
								dist: {
									tarball: registryUrl + "/example.tgz",
									integrity: "sha512-private",
								},
							},
						},
					}),
				);
			});
			await new Promise<void>((resolve) =>
				registry.listen(0, "127.0.0.1", resolve),
			);
			const address = registry.address();
			if (!address || typeof address === "string")
				throw new Error("Expected registry port");
			const registryUrl = `http://127.0.0.1:${address.port}`;
			const defaultRequests: string[] = [];
			const defaultRegistry = createServer((req, res) => {
				defaultRequests.push(req.url ?? "");
				res.writeHead(404);
				res.end("{}");
			});
			await new Promise<void>((resolve) =>
				defaultRegistry.listen(0, "127.0.0.1", resolve),
			);
			try {
				const defaultAddress = defaultRegistry.address();
				if (
					!defaultAddress ||
					typeof defaultAddress === "string"
				)
					throw new Error("Expected default registry port");
				const defaultUrl = `http://127.0.0.1:${defaultAddress.port}/`;
				vi.stubEnv("npm_config_registry", defaultUrl);
				vi.stubEnv("NPM_CONFIG_REGISTRY", defaultUrl);
				vi.stubEnv("npm_config_offline", "false");
				vi.stubEnv("NPM_CONFIG_OFFLINE", "false");
				const npmrc = `registry=${defaultUrl}\n@corp:registry=${registryUrl}/\n//127.0.0.1:${address.port}/:_authToken=fixture-private-token\n`;
				await mkdir(
					new URL("node_modules/@corp/example/", f.root),
					{ recursive: true },
				);
				await writeFile(new URL(".npmrc", f.root), npmrc);
				await writeFile(
					new URL("package.json", f.root),
					JSON.stringify({
						name: "app",
						dependencies: { "@corp/example": "1.0.0" },
					}),
				);
				await writeFile(
					new URL(
						"node_modules/@corp/example/package.json",
						f.root,
					),
					JSON.stringify({
						name: "@corp/example",
						version: "1.0.0",
					}),
				);
				await writeFile(
					new URL("index.js", f.server),
					`import '@corp/example';${f.index}`,
				);
				const before = await snapshot(f.directory);
				const result = await Effect.runPromise(
					Effect.either(
						FunctionArtifact.planPreparation(
							f.build,
							f.routePlan,
							{ ...settings, dependencyStrategy: "install" },
						),
					),
				);
				expect(defaultRequests).toEqual([]);
				expect(requests.length).toBeGreaterThan(0);
				expect(requests.every((x) => x.authorized)).toBe(true);
				expect(await snapshot(f.directory)).toEqual(before);
				if (status !== 200) {
					expect(result._tag).toBe("Left");
					if (result._tag === "Left")
						expect(result.left.message).not.toContain(
							"fixture-private-token",
						);
					return;
				}
				expect(result._tag).toBe("Right");
				if (result._tag !== "Right") throw result.left;
				await Effect.runPromise(
					FunctionArtifact.applyPreparation(result.right),
				);
				const lock = await readFile(
					new URL("package-lock.json", f.server),
					"utf8",
				);
				expect(lock).not.toContain("fixture-private-token");
				expect(JSON.parse(lock) as unknown).toMatchObject({
					packages: {
						"node_modules/@corp/example": {
							version: "1.0.0",
							resolved: registryUrl + "/example.tgz",
							integrity: "sha512-private",
						},
					},
				});
				expect(
					await readFile(new URL(".npmrc", f.root), "utf8"),
				).toBe(npmrc);
			} finally {
				await Promise.all(
					[registry, defaultRegistry].map(
						(server) =>
							new Promise<void>((resolve, reject) =>
								server.close((error) =>
									error ? reject(error) : resolve(),
								),
							),
					),
				);
			}
		},
	);

	// npm (arborist OverrideSet) gives a rule without "." its key range; "*" keeps the requested range.
	it.each([
		{ key: "helper@^1", dot: false, range: "^1" },
		{ key: "helper@^1", dot: true, range: "^1" },
		{ key: "helper@*", dot: false, range: "~1.2.0" },
	])(
		"applies npm's edge range when an optional parent's override selects children ($key, dot rule: $dot)",
		async ({ key, dot, range }) => {
			const f = await fixture();
			await mkdir(new URL("node_modules/root-parent/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					overrides: {
						[key]: {
							...(dot ? { ".": "^1" } : {}),
							leaf: "2.0.0",
						},
					},
				}),
			);
			await writeFile(
				new URL("node_modules/root-parent/package.json", f.root),
				JSON.stringify({
					name: "root-parent",
					version: "1.0.0",
					optionalDependencies: { helper: "~1.2.0" },
				}),
			);
			await writeFile(
				new URL("index.js", f.server),
				`import 'root-parent';${f.index}`,
			);
			const resolve = vi.fn((name: string, range: string) =>
				Promise.resolve(
					name === "helper"
						? {
								version: range === "~1.2.0" ? "1.2.5" : "1.9.0",
								dependencies: { leaf: "^1" },
							}
						: {
								version:
									name === "root-parent" ? "1.0.0" : "2.0.0",
							},
				),
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{ resolve },
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const lock = JSON.parse(
				await readFile(
					new URL("package-lock.json", f.server),
					"utf8",
				),
			) as { packages: Record<string, unknown> };
			expect(lock.packages["node_modules/helper"]).toMatchObject(
				{
					version: range === "~1.2.0" ? "1.2.5" : "1.9.0",
					dependencies: { leaf: "2.0.0" },
				},
			);
			// npm would install this uninstalled child fresh.
			expect(resolve).toHaveBeenCalledWith(
				"helper",
				range,
				expect.any(URL),
				true,
			);
		},
	);

	it.each(
		[
			"github:owner/example#main",
			"git+https://example.test/example.git",
			"https://example.test/example.tgz",
			"owner/example#main",
			"./example.tgz",
		].flatMap((requirement) =>
			[false, true].map((includeLocal) => ({
				requirement,
				includeLocal,
			})),
		),
	)(
		"keeps non-registry installed sources behind includeLocal: %j",
		async ({ requirement, includeLocal }) => {
			const f = await fixture();
			await mkdir(new URL("node_modules/example/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					dependencies: { example: requirement },
				}),
			);
			await writeFile(
				new URL("node_modules/example/package.json", f.root),
				JSON.stringify({
					name: "example",
					version: "1.0.0",
					type: "module",
					files: ["index.js"],
				}),
			);
			await writeFile(
				new URL("node_modules/example/index.js", f.root),
				"export default 'installed-private-code';",
			);
			await writeFile(
				new URL("index.js", f.server),
				`import 'example';${f.index}`,
			);
			const before = await snapshot(f.directory);
			const resolve = vi.fn(() =>
				Promise.resolve({
					version: "1.0.0",
					resolved: "https://registry.example/wrong.tgz",
				}),
			);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{
							...settings,
							dependencyStrategy: "install",
							includeLocal,
						},
						{ resolve },
					),
				),
			);
			expect(resolve).not.toHaveBeenCalled();
			expect(await snapshot(f.directory)).toEqual(before);
			if (!includeLocal) {
				expect(result._tag).toBe("Left");
				if (result._tag !== "Left")
					throw new Error(
						"Expected non-registry source rejection",
					);
				expect(result.left.message).toContain("includeLocal");
				return;
			}
			expect(result._tag).toBe("Right");
			if (result._tag !== "Right") throw result.left;
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(result.right),
			);
			const lock = JSON.parse(
				await readFile(
					new URL("package-lock.json", f.server),
					"utf8",
				),
			) as {
				packages: Record<
					string,
					{ resolved: string; integrity: string }
				>;
			};
			expect(
				lock.packages["node_modules/example"]?.resolved,
			).toMatch(/^file:\.yandex\/dependencies\/.*\.tgz$/);
			expect(
				lock.packages["node_modules/example"]?.integrity,
			).toMatch(/^sha512-/);
		},
	);

	it.each([
		{
			label: "shrinkwrap only",
			appPath: "",
			locks: [["npm-shrinkwrap.json", "2.1.0"]],
		},
		{
			label: "shrinkwrap before package lock",
			appPath: "",
			locks: [
				["npm-shrinkwrap.json", "2.1.0"],
				["package-lock.json", "2.2.0"],
			],
		},
		{
			label: "package lock fallback",
			appPath: "",
			locks: [["package-lock.json", "2.1.0"]],
		},
		{
			label: "ancestor shrinkwrap",
			appPath: "workspace/",
			locks: [["npm-shrinkwrap.json", "2.1.0"]],
		},
		{
			label: "nearest package lock before ancestor shrinkwrap",
			appPath: "workspace/",
			locks: [
				["workspace/package-lock.json", "2.1.0"],
				["npm-shrinkwrap.json", "2.2.0"],
			],
		},
		{
			label: "nearest shrinkwrap before ancestor package lock",
			appPath: "workspace/",
			locks: [
				["workspace/npm-shrinkwrap.json", "2.1.0"],
				["package-lock.json", "2.2.0"],
			],
		},
	] as const)(
		"retains optional pins using npm lock precedence: $label",
		async ({ appPath, locks }) => {
			const f = await fixture();
			const appRoot = new URL(appPath, f.root);
			const build = {
				...f.build,
				config: { ...f.build.config, root: appRoot },
			};
			await mkdir(new URL("node_modules/example/", appRoot), {
				recursive: true,
			});
			await writeFile(
				new URL("package.json", appRoot),
				JSON.stringify({ name: "app" }),
			);
			await writeFile(
				new URL("node_modules/example/package.json", appRoot),
				JSON.stringify({
					name: "example",
					version: "1.2.3",
					optionalDependencies: { child: "^2" },
				}),
			);
			await writeFile(
				new URL("index.js", f.server),
				`import 'example';\n${f.index}`,
			);
			for (const [path, version] of locks) {
				const file = new URL(path, f.root);
				const prefix = relative(
					fileURLToPath(new URL(".", file)),
					fileURLToPath(appRoot),
				);
				const location = (name: string) =>
					join(prefix, "node_modules", name)
						.split("\\")
						.join("/");
				await writeFile(
					file,
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							[location("example")]: {
								version: "1.2.3",
								optionalDependencies: { child: "^2" },
							},
							[location("child")]: {
								version,
								resolved: `https://registry.example/child-${version}.tgz`,
								integrity: `sha512-child-${version}`,
								os: ["darwin"],
							},
						},
					}),
				);
			}
			const before = await snapshot(f.directory);
			const resolve = vi.fn((name: string, version: string) =>
				Promise.resolve({
					name,
					version: name === "child" ? "2.2.0" : version,
				}),
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{ resolve },
				),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const lock = JSON.parse(
				await readFile(
					new URL("package-lock.json", f.server),
					"utf8",
				),
			) as { packages: Record<string, unknown> };
			expect(lock.packages["node_modules/child"]).toMatchObject({
				version: "2.1.0",
				optional: true,
				resolved: "https://registry.example/child-2.1.0.tgz",
				integrity: "sha512-child-2.1.0",
				os: ["darwin"],
			});
			expect(
				lock.packages["node_modules/example"],
			).toMatchObject({
				optionalDependencies: { child: "2.1.0" },
			});
			expect(resolve).not.toHaveBeenCalled();
			for (const [path] of locks)
				expect(
					(await readFile(new URL(path, f.root))).toString(
						"base64",
					),
				).toBe(before[path]);
		},
	);

	it("rejects a server shrinkwrap that npm would read instead of the generated lockfile", async () => {
		const f = await fixture();
		await mkdir(new URL("node_modules/example/", f.root), {
			recursive: true,
		});
		await writeFile(
			new URL("package.json", f.root),
			JSON.stringify({ name: "app" }),
		);
		await writeFile(
			new URL("node_modules/example/package.json", f.root),
			JSON.stringify({ name: "example", version: "1.2.3" }),
		);
		await writeFile(
			new URL("index.js", f.server),
			`import 'example';\n${f.index}`,
		);
		// npm ci reads this before package-lock.json and finds example missing.
		await writeFile(
			new URL("npm-shrinkwrap.json", f.server),
			JSON.stringify({
				lockfileVersion: 3,
				requires: true,
				packages: { "": {} },
			}),
		);
		const before = await snapshot(f.directory);
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{
						resolve: (name, version) =>
							Promise.resolve({ name, version }),
					},
				),
			),
		).rejects.toThrow(/npm-shrinkwrap\.json/);
		expect(await snapshot(f.directory)).toEqual(before);
	});

	it.each([
		{
			label: "inactive dependency scope",
			dependencies: "^1",
			optional: "^2",
			parentVersion: "2.0.0",
			leafVersion: "1.0.0",
			scope: "parent@^1",
			allowed: true,
		},
		{
			label: "active optional scope",
			dependencies: "^1",
			optional: "^2",
			parentVersion: "2.0.0",
			leafVersion: "2.0.0",
			scope: "parent@^2",
			allowed: true,
		},
		{
			label: "conflicting active optional scope",
			dependencies: "^1",
			optional: "^2",
			parentVersion: "2.0.0",
			leafVersion: "1.0.0",
			scope: "parent@^2",
			allowed: false,
		},
		{
			label: "dependency fallback",
			dependencies: "^1",
			optional: undefined,
			parentVersion: "1.0.0",
			leafVersion: "1.0.0",
			scope: "parent@^2",
			allowed: true,
		},
		{
			label: "optional fallback",
			dependencies: undefined,
			optional: "^2",
			parentVersion: "2.0.0",
			leafVersion: "1.0.0",
			scope: "parent@^1",
			allowed: true,
		},
		{
			label: "active dev scope over production",
			dependencies: "^1",
			dev: "^2",
			parentVersion: "2.0.0",
			leafVersion: "2.0.0",
			scope: "parent@^2",
			allowed: true,
		},
		{
			label: "active dev scope over optional",
			optional: "^1",
			dev: "^2",
			parentVersion: "2.0.0",
			leafVersion: "2.0.0",
			scope: "parent@^2",
			allowed: true,
		},
		{
			label: "pnpm production scope over dev",
			dependencies: "^1",
			dev: "file:../parent-2.0.0.tgz",
			pnpm: true,
			parentVersion: "1.0.0",
			leafVersion: "2.0.0",
			scope: "parent@^1",
			allowed: true,
		},
		{
			label: "installed version fallback",
			dependencies: undefined,
			optional: undefined,
			parentVersion: "2.0.0",
			leafVersion: "1.0.0",
			scope: "parent@^1",
			allowed: true,
		},
	])(
		"selects root overrides from the effective requirement: $label",
		async ({
			dependencies,
			optional,
			dev,
			pnpm,
			parentVersion,
			leafVersion,
			scope,
			allowed,
		}) => {
			const f = await fixture();
			await mkdir(
				new URL(
					"node_modules/parent/node_modules/leaf/",
					f.root,
				),
				{ recursive: true },
			);
			if (pnpm) {
				await writeFile(
					new URL("node_modules/.modules.yaml", f.root),
					"layoutVersion: 5\n",
				);
				// pnpm ignores npm's overrides and records its own rules, whose
				// parent selector matches the installed parent's version.
				await mkdir(new URL("node_modules/.pnpm/", f.root));
				await writeFile(
					new URL("node_modules/.pnpm/lock.yaml", f.root),
					JSON.stringify({
						lockfileVersion: "9.0",
						overrides: { [`${scope}>leaf`]: "2.0.0" },
					}),
				);
			}
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					...(dependencies
						? { dependencies: { parent: dependencies } }
						: {}),
					...(optional
						? { optionalDependencies: { parent: optional } }
						: {}),
					...(dev ? { devDependencies: { parent: dev } } : {}),
					overrides: { [scope]: { leaf: "2.0.0" } },
				}),
			);
			await writeFile(
				new URL("node_modules/parent/package.json", f.root),
				JSON.stringify({
					name: "parent",
					version: parentVersion,
					dependencies: { leaf: "^1" },
				}),
			);
			await writeFile(
				new URL(
					"node_modules/parent/node_modules/leaf/package.json",
					f.root,
				),
				JSON.stringify({ name: "leaf", version: leafVersion }),
			);
			await writeFile(
				new URL("index.js", f.server),
				`import 'parent';${f.index}`,
			);
			const before = await snapshot(fileURLToPath(f.server));
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{ ...settings, dependencyStrategy: "install" },
						{
							resolve: (name, version) =>
								Promise.resolve({ name, version }),
						},
					),
				),
			);
			if (!allowed) {
				expect(result._tag).toBe("Left");
				if (result._tag !== "Left")
					throw new Error(
						"Expected effective optional override conflict",
					);
				expect(result.left.message).toContain("leaf");
				expect(await snapshot(fileURLToPath(f.server))).toEqual(
					before,
				);
				return;
			}
			expect(result._tag).toBe("Right");
			if (result._tag !== "Right") throw result.left;
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(result.right),
			);
			expect(
				JSON.parse(
					await readFile(
						new URL("package-lock.json", f.server),
						"utf8",
					),
				),
			).toMatchObject({
				packages: {
					"node_modules/parent": {
						version: parentVersion,
						dependencies: { leaf: leafVersion },
					},
					"node_modules/leaf": { version: leafVersion },
				},
			});
		},
	);

	it.each(
		[false, true].flatMap((localParent) =>
			[false, true].flatMap((hoisted) =>
				[false, true].map((overridden) => ({
					localParent,
					hoisted,
					overridden,
				})),
			),
		),
	)(
		"keeps bundled descendants and external peers in their original ownership: %j",
		async ({ localParent, hoisted, overridden }) => {
			const f = await fixture();
			if (overridden)
				await writeFile(
					new URL("package.json", f.root),
					JSON.stringify({
						name: "app",
						overrides: {
							"internal-child": "2.0.0",
							"internal-grand": "2.0.0",
							shared: "2.0.0",
						},
					}),
				);
			const parent = new URL(
				localParent
					? "packages/parent/"
					: "node_modules/parent/",
				f.root,
			);
			const child = new URL(
				"node_modules/internal-child/",
				parent,
			);
			await mkdir(child, { recursive: true });
			await writeFile(
				new URL("package.json", parent),
				JSON.stringify({
					name: "parent",
					version: "1.0.0",
					type: "module",
					main: "index.js",
					dependencies: { "internal-child": "1.0.0" },
					bundleDependencies: ["internal-child"],
				}),
			);
			await writeFile(
				new URL("index.js", parent),
				'import child from "internal-child";export default child;',
			);
			await writeFile(
				new URL("package.json", child),
				JSON.stringify({
					name: "internal-child",
					version: "1.0.0",
					type: "module",
					main: "index.js",
					dependencies: { "internal-grand": "1.0.0" },
					peerDependencies: { shared: "^1" },
				}),
			);
			await writeFile(
				new URL("index.js", child),
				'import grand from "internal-grand";import shared from "shared";export default grand+shared;',
			);
			const grand = new URL(
				"node_modules/internal-grand/",
				hoisted ? parent : child,
			);
			await mkdir(grand, { recursive: true });
			await writeFile(
				new URL("package.json", grand),
				JSON.stringify({
					name: "internal-grand",
					version: "1.0.0",
					type: "module",
					main: "index.js",
				}),
			);
			await writeFile(
				new URL("index.js", grand),
				'export default "unpublished bundled content";',
			);
			if (localParent) {
				await mkdir(new URL("node_modules/", f.root), {
					recursive: true,
				});
				await symlink(
					parent,
					new URL("node_modules/parent", f.root),
					"dir",
				);
			}
			const archives = new URL("archives/", f.root);
			await mkdir(archives, { recursive: true });
			await npmCli(
				[
					"pack",
					"--ignore-scripts",
					"--pack-destination",
					fileURLToPath(archives),
					"--json",
				],
				{ cwd: parent },
			);
			await writeFile(
				new URL("index.js", f.server),
				`import value from 'parent';${f.index.replace("return policy;", "return value;")}`,
			);
			const shared = new URL("node_modules/shared/", f.root);
			await mkdir(shared, { recursive: true });
			await writeFile(
				new URL("package.json", shared),
				JSON.stringify({
					name: "shared",
					version: overridden ? "2.0.0" : "1.0.0",
					type: "module",
					main: "index.js",
				}),
			);
			await writeFile(
				new URL("index.js", shared),
				'export default " with external peer";',
			);
			await npmCli(
				[
					"pack",
					"--ignore-scripts",
					"--pack-destination",
					fileURLToPath(archives),
					"--json",
				],
				{ cwd: shared },
			);
			const resolve = vi.fn((name: string) =>
				name === "shared"
					? Promise.resolve({
							version: overridden ? "2.0.0" : "1.0.0",
							resolved: new URL(
								`shared-${overridden ? "2.0.0" : "1.0.0"}.tgz`,
								archives,
							).href,
						})
					: name === "parent"
						? Promise.resolve({
								version: "1.0.0",
								resolved: new URL("parent-1.0.0.tgz", archives)
									.href,
							})
						: Promise.reject(
								new Error(
									`Bundled ${name} is unpublished; never fetch registry code`,
								),
							),
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{
						...settings,
						dependencyStrategy: "install",
						includeLocal: localParent,
					},
					{ resolve },
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const isolated = await mkdtemp(
				join(tmpdir(), "runtime-bundled-child-"),
			);
			directories.push(isolated);
			await cp(f.server, isolated, { recursive: true });
			const lock = await readFile(
				join(isolated, "package-lock.json"),
				"utf8",
			);
			await npmCli(
				["ci", "--offline", "--no-audit", "--no-fund"],
				{ cwd: isolated },
			);
			const { stdout } = await promisify(execFile)(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					"import {handler} from './index.js';process.stdout.write(await handler());",
				],
				{ cwd: isolated },
			);
			expect(stdout).toBe(
				"unpublished bundled content with external peer",
			);
			expect(
				await readFile(
					join(isolated, "package-lock.json"),
					"utf8",
				),
			).toBe(lock);
			expect(JSON.parse(lock) as unknown).toMatchObject({
				packages: {
					"node_modules/parent": {
						bundleDependencies: ["internal-child"],
					},
					"node_modules/parent/node_modules/internal-child": {
						version: "1.0.0",
						inBundle: true,
					},
				},
			});
			expect(
				(
					JSON.parse(lock) as {
						packages: Record<string, unknown>;
					}
				).packages,
			).not.toHaveProperty("node_modules/internal-child");
			expect(
				resolve.mock.calls.map(([name]) => name),
			).not.toContain("internal-child");
			expect(
				resolve.mock.calls.map(([name]) => name),
			).not.toContain("internal-grand");
			expect(
				(
					JSON.parse(lock) as {
						packages: Record<string, unknown>;
					}
				).packages[
					hoisted
						? "node_modules/parent/node_modules/internal-grand"
						: "node_modules/parent/node_modules/internal-child/node_modules/internal-grand"
				],
			).toMatchObject({ version: "1.0.0", inBundle: true });
		},
	);

	it("executes the explicitly overridden installed version after a clean offline install", async () => {
		const f = await fixture();
		const archives = new URL("archives/", f.root);
		await mkdir(archives, { recursive: true });
		const metadata = new Map<string, object>();
		for (const manifest of [
			{
				name: "parent",
				version: "1.0.0",
				dependencies: { leaf: "^1" },
			},
			{ name: "leaf", version: "2.0.0" },
		]) {
			const source = new URL(
				`node_modules/${manifest.name}/`,
				f.root,
			);
			await mkdir(source, { recursive: true });
			await writeFile(
				new URL("package.json", source),
				JSON.stringify({
					...manifest,
					type: "module",
					main: "index.js",
				}),
			);
			await writeFile(
				new URL("index.js", source),
				manifest.name === "parent"
					? 'export {default} from "leaf";'
					: 'export default "overridden version executed";',
			);
			await npmCli(
				[
					"pack",
					"--ignore-scripts",
					"--pack-destination",
					fileURLToPath(archives),
					"--json",
				],
				{ cwd: source },
			);
			metadata.set(manifest.name, {
				...manifest,
				resolved: new URL(
					`${manifest.name}-${manifest.version}.tgz`,
					archives,
				).href,
			});
		}
		await writeFile(
			new URL("package.json", f.root),
			JSON.stringify({
				name: "app",
				dependencies: { parent: "1.0.0", replacement: "2.0.0" },
				overrides: { parent: { leaf: "$replacement" } },
			}),
		);
		await writeFile(
			new URL("index.js", f.server),
			`import value from 'parent';${f.index.replace("return policy;", "return value;")}`,
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{
					resolve: (name) =>
						Promise.resolve(metadata.get(name)!),
				},
			),
		);
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		const isolated = await mkdtemp(
			join(tmpdir(), "runtime-overridden-install-"),
		);
		directories.push(isolated);
		await cp(f.server, isolated, { recursive: true });
		const lock = await readFile(
			join(isolated, "package-lock.json"),
			"utf8",
		);
		await npmCli(
			["ci", "--offline", "--no-audit", "--no-fund"],
			{ cwd: isolated },
		);
		const { stdout } = await promisify(execFile)(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				"import {handler} from './index.js';process.stdout.write(await handler());",
			],
			{ cwd: isolated },
		);
		expect(stdout).toBe("overridden version executed");
		expect(
			await readFile(
				join(isolated, "package-lock.json"),
				"utf8",
			),
		).toBe(lock);
	});

	it("rejects conflicting effective overrides even when npm aliases share one installed directory", async () => {
		const f = await fixture();
		const parent = new URL(
			"node_modules/.pnpm/parent@1/node_modules/parent/",
			f.root,
		);
		await mkdir(new URL("node_modules/leaf/", parent), {
			recursive: true,
		});
		await writeFile(
			new URL("package.json", parent),
			JSON.stringify({
				name: "parent",
				version: "1.0.0",
				dependencies: { leaf: "^1" },
			}),
		);
		await writeFile(
			new URL("node_modules/leaf/package.json", parent),
			JSON.stringify({ name: "leaf", version: "2.0.0" }),
		);
		await symlink(
			parent,
			new URL("node_modules/a", f.root),
			"dir",
		);
		await symlink(
			parent,
			new URL("node_modules/b", f.root),
			"dir",
		);
		await writeFile(
			new URL("package.json", f.root),
			JSON.stringify({
				name: "app",
				dependencies: { a: "npm:parent@1", b: "npm:parent@1" },
				overrides: {
					a: { leaf: "2.0.0" },
					b: { leaf: "3.0.0" },
				},
			}),
		);
		await writeFile(
			new URL("index.js", f.server),
			`import 'a';import 'b';${f.index}`,
		);
		const result = await Effect.runPromise(
			Effect.either(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{
						resolve: (_name, version) =>
							Promise.resolve({ version }),
					},
				),
			),
		);
		expect(result._tag).toBe("Left");
		if (result._tag !== "Left")
			throw new Error(
				"Expected conflicting effective override rejection",
			);
		expect(result.left.message).toContain("leaf");
	});

	it.each([
		...[false, true].flatMap((withChild) =>
			[false, true].map((contextual) => ({
				withChild,
				contextual,
				conflicting: false,
			})),
		),
		{ withChild: true, contextual: true, conflicting: true },
	])(
		"reconciles a locked helper reference to an installed direct root: %j",
		async ({ withChild, contextual, conflicting }) => {
			const f = await fixture();
			const archives = new URL("archives/", f.root);
			await mkdir(archives, { recursive: true });
			const manifests = [
				{
					name: "carrier",
					version: "1.0.0",
					optionalDependencies: { helper: "1.0.0" },
				},
				{
					name: "helper",
					version: "1.0.0",
					dependencies: { leaf: "1.0.0" },
				},
				{
					name: "leaf",
					version: "1.0.0",
					...(withChild
						? { dependencies: { child: "1.0.0" } }
						: {}),
				},
				...(withChild
					? [{ name: "child", version: "1.0.0" }]
					: []),
			];
			const serveTarball = await serveFixtureTarballs();
			const packages: Record<
				string,
				{ resolved: string; integrity: string }
			> = {};
			for (const manifest of manifests) {
				const location =
					manifest.name === "child"
						? "node_modules/leaf/node_modules/child"
						: `node_modules/${manifest.name}`;
				const source = new URL(
					manifest.name === "helper"
						? "archive-sources/helper/"
						: location + "/",
					f.root,
				);
				await mkdir(source, { recursive: true });
				await writeFile(
					new URL("package.json", source),
					JSON.stringify({
						...manifest,
						type: "module",
						main: "index.js",
					}),
				);
				await writeFile(
					new URL("index.js", source),
					manifest.name === "carrier"
						? 'export {default} from "helper";'
						: manifest.name === "helper"
							? 'export {default} from "leaf";'
							: manifest.name === "child"
								? 'export default "installed child";'
								: withChild
									? 'import child from "child";export default {value:child};'
									: 'export default {value:"installed leaf"};',
				);
				await npmCli(
					[
						"pack",
						"--ignore-scripts",
						"--pack-destination",
						fileURLToPath(archives),
						"--json",
					],
					{ cwd: source },
				);
				const filename = `${manifest.name}-${manifest.version}.tgz`;
				packages[location] = {
					...manifest,
					...serveTarball(
						filename,
						await readFile(new URL(filename, archives)),
					),
					...(manifest.name === "leaf" && withChild
						? { dependencies: { child: "2.0.0" } }
						: {}),
				};
			}
			await writeFile(
				new URL("package-lock.json", f.root),
				JSON.stringify({ lockfileVersion: 3, packages }),
			);
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					dependencies: { carrier: "1.0.0", leaf: "1.0.0" },
					...(contextual
						? {
								overrides: {
									carrier: {
										helper: {
											leaf: conflicting
												? { child: "2.0.0" }
												: { unused: "2.0.0" },
										},
									},
								},
							}
						: {}),
				}),
			);
			await writeFile(
				new URL("index.js", f.server),
				`import carrier from 'carrier';import leaf from 'leaf';${f.index.replace("return policy;", "return String(carrier===leaf)+':'+leaf.value;")}`,
			);
			const resolve = vi.fn(() =>
				Promise.reject(
					new Error("All sources must retain their lock pins"),
				),
			);
			const before = await snapshot(fileURLToPath(f.server));
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{ ...settings, dependencyStrategy: "install" },
						{ resolve },
					),
				),
			);
			if (conflicting) {
				expect(result._tag).toBe("Left");
				if (result._tag !== "Left")
					throw new Error(
						"Expected conflicting installed child rejection",
					);
				expect(result.left.message).toContain("child");
				expect(await snapshot(fileURLToPath(f.server))).toEqual(
					before,
				);
				expect(resolve).not.toHaveBeenCalled();
				return;
			}
			expect(result._tag).toBe("Right");
			if (result._tag !== "Right") throw result.left;
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(result.right),
			);
			const isolated = await mkdtemp(
				join(tmpdir(), "runtime-reconciled-install-"),
			);
			directories.push(isolated);
			await cp(f.server, isolated, { recursive: true });
			const lock = await readFile(
				join(isolated, "package-lock.json"),
				"utf8",
			);
			const cache = await seedFixtureTarballCache(
				f.directory,
				Object.values(packages),
			);
			await npmCli(
				[
					"ci",
					"--offline",
					"--no-audit",
					"--no-fund",
					// carrier loads its optional helper without a fallback.
					"--include=optional",
					"--cache",
					cache,
				],
				{ cwd: isolated },
			);
			const { stdout } = await promisify(execFile)(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					"import {handler} from './index.js';process.stdout.write(await handler());",
				],
				{ cwd: isolated },
			);
			expect(stdout).toBe(
				withChild
					? "true:installed child"
					: "true:installed leaf",
			);
			expect(
				await readFile(
					join(isolated, "package-lock.json"),
					"utf8",
				),
			).toBe(lock);
			expect(resolve).not.toHaveBeenCalled();
		},
	);

	it("places one shared leaf when a lock-only helper reaches it before its installed user", async () => {
		const f = await fixture();
		const archives = new URL("archives/", f.root);
		await mkdir(archives, { recursive: true });
		// Breadth-first discovery reaches leaf from the absent helper before mid.
		const manifests = [
			{
				name: "carrier",
				version: "1.0.0",
				optionalDependencies: { helper: "1.0.0" },
			},
			{
				name: "helper",
				version: "1.0.0",
				dependencies: { leaf: "1.0.0" },
			},
			{
				name: "user",
				version: "1.0.0",
				dependencies: { mid: "1.0.0" },
			},
			{
				name: "mid",
				version: "1.0.0",
				dependencies: { leaf: "1.0.0" },
			},
			{ name: "leaf", version: "1.0.0" },
		];
		const serveTarball = await serveFixtureTarballs();
		const packages: Record<
			string,
			{ resolved: string; integrity: string }
		> = {};
		for (const manifest of manifests) {
			const location = `node_modules/${manifest.name}`;
			const source = new URL(
				manifest.name === "helper"
					? "archive-sources/helper/"
					: location + "/",
				f.root,
			);
			await mkdir(source, { recursive: true });
			await writeFile(
				new URL("package.json", source),
				JSON.stringify({
					...manifest,
					type: "module",
					main: "index.js",
				}),
			);
			const dependency = Object.keys({
				...manifest.dependencies,
				...manifest.optionalDependencies,
			})[0];
			await writeFile(
				new URL("index.js", source),
				dependency
					? `export {default} from ${JSON.stringify(dependency)};`
					: 'export default {value:"installed leaf"};',
			);
			await npmCli(
				[
					"pack",
					"--ignore-scripts",
					"--pack-destination",
					fileURLToPath(archives),
					"--json",
				],
				{ cwd: source },
			);
			const filename = `${manifest.name}-${manifest.version}.tgz`;
			packages[location] = {
				...manifest,
				...serveTarball(
					filename,
					await readFile(new URL(filename, archives)),
				),
			};
		}
		await writeFile(
			new URL("package-lock.json", f.root),
			JSON.stringify({ lockfileVersion: 3, packages }),
		);
		await writeFile(
			new URL("package.json", f.root),
			JSON.stringify({
				name: "app",
				dependencies: { carrier: "1.0.0", user: "1.0.0" },
			}),
		);
		await writeFile(
			new URL("index.js", f.server),
			`import carrier from 'carrier';import user from 'user';${f.index.replace("return policy;", "return String(carrier===user)+':'+user.value;")}`,
		);
		const resolve = vi.fn(() =>
			Promise.reject(
				new Error("All sources must retain their lock pins"),
			),
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{ resolve },
			),
		);
		expect(resolve).not.toHaveBeenCalled();
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		const isolated = await mkdtemp(
			join(tmpdir(), "runtime-lock-first-install-"),
		);
		directories.push(isolated);
		await cp(f.server, isolated, { recursive: true });
		const lock = await readFile(
			join(isolated, "package-lock.json"),
			"utf8",
		);
		expect(
			Object.keys(
				(
					JSON.parse(lock) as {
						packages: Record<string, unknown>;
					}
				).packages,
			).filter((path) => path.endsWith("node_modules/leaf")),
		).toEqual(["node_modules/leaf"]);
		const cache = await seedFixtureTarballCache(
			f.directory,
			Object.values(packages),
		);
		await npmCli(
			[
				"ci",
				"--include=optional",
				"--offline",
				"--no-audit",
				"--no-fund",
				"--cache",
				cache,
			],
			{ cwd: isolated },
		);
		const { stdout } = await promisify(execFile)(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				"import {handler} from './index.js';process.stdout.write(await handler());",
			],
			{ cwd: isolated },
		);
		expect(stdout).toBe("true:installed leaf");
		expect(
			await readFile(
				join(isolated, "package-lock.json"),
				"utf8",
			),
		).toBe(lock);
	});

	it.each(["hoistable", "blocked", "distinct"])(
		"preserves installed module identity or rejects sibling splitting (%s)",
		async (layout) => {
			const f = await fixture();
			const archives = new URL("archives/", f.root);
			await mkdir(archives, { recursive: true });
			const common = new URL(
				"node_modules/.pnpm/shared@1/node_modules/shared/",
				f.root,
			);
			const rootVersion =
				layout === "hoistable" ? "1.0.0" : "2.0.0";
			const manifests = [
				{
					name: "a",
					version: "1.0.0",
					dependencies: { shared: "1.0.0" },
				},
				{
					name: "b",
					version: "1.0.0",
					dependencies: { shared: "1.0.0" },
				},
				{ name: "shared", version: "1.0.0" },
				...(layout === "hoistable"
					? []
					: [{ name: "shared", version: "2.0.0" }]),
			];
			const metadata = new Map<string, object>();
			for (const manifest of manifests) {
				const directory =
					manifest.name === "shared" &&
					manifest.version === "1.0.0"
						? common
						: new URL(`node_modules/${manifest.name}/`, f.root);
				await mkdir(directory, { recursive: true });
				await writeFile(
					new URL("package.json", directory),
					JSON.stringify({
						...manifest,
						type: "module",
						main: "index.js",
					}),
				);
				await writeFile(
					new URL("index.js", directory),
					manifest.name === "shared"
						? `export default {version:${JSON.stringify(manifest.version)}};`
						: 'export {default} from "shared";',
				);
				await npmCli(
					[
						"pack",
						"--ignore-scripts",
						"--pack-destination",
						fileURLToPath(archives),
						"--json",
					],
					{ cwd: directory },
				);
				metadata.set(manifest.name + "@" + manifest.version, {
					...manifest,
					resolved: new URL(
						`${manifest.name}-${manifest.version}.tgz`,
						archives,
					).href,
				});
			}
			if (layout === "hoistable")
				await symlink(
					common,
					new URL("node_modules/shared", f.root),
					"dir",
				);
			for (const name of ["a", "b"]) {
				const parent = new URL(`node_modules/${name}/`, f.root);
				await mkdir(new URL("node_modules/", parent), {
					recursive: true,
				});
				if (layout === "distinct")
					await cp(
						common,
						new URL("node_modules/shared/", parent),
						{ recursive: true },
					);
				else
					await symlink(
						common,
						new URL("node_modules/shared", parent),
						"dir",
					);
			}
			const observe =
				'import a from "a";import b from "b";import root from "shared";process.stdout.write(`${a===b}:${root.version}`);';
			const original = await promisify(execFile)(
				process.execPath,
				["--input-type=module", "--eval", observe],
				{ cwd: f.root },
			);
			expect(original.stdout).toBe(
				`${layout !== "distinct"}:${rootVersion}`,
			);
			await writeFile(
				new URL("index.js", f.server),
				`import a from 'a';import b from 'b';import root from 'shared';${f.index.replace("return policy;", "return String(a===b)+':'+root.version;")}`,
			);
			const before = await snapshot(fileURLToPath(f.server));
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{ ...settings, dependencyStrategy: "install" },
						{
							resolve: (name, version) =>
								Promise.resolve(
									metadata.get(name + "@" + version)!,
								),
						},
					),
				),
			);
			if (result._tag === "Left") {
				expect(layout).toBe("blocked");
				expect(result.left.message).toContain("shared");
				expect(await snapshot(fileURLToPath(f.server))).toEqual(
					before,
				);
				return;
			}
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(result.right),
			);
			const isolated = await mkdtemp(
				join(tmpdir(), "runtime-singleton-install-"),
			);
			directories.push(isolated);
			await cp(f.server, isolated, { recursive: true });
			const lock = await readFile(
				join(isolated, "package-lock.json"),
				"utf8",
			);
			await npmCli(
				["ci", "--offline", "--no-audit", "--no-fund"],
				{ cwd: isolated },
			);
			const installed = await promisify(execFile)(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					"import {handler} from './index.js';process.stdout.write(await handler());",
				],
				{ cwd: isolated },
			);
			expect(installed.stdout).toBe(original.stdout);
			expect(
				await readFile(
					join(isolated, "package-lock.json"),
					"utf8",
				),
			).toBe(lock);
		},
	);

	it.each(
		["conflicting", "equivalent", "unrelated"].flatMap(
			(policy) =>
				[false, true].flatMap((deep) =>
					[false, true].map((cyclic) => ({
						policy,
						deep,
						cyclic,
					})),
				),
		),
	)(
		"checks effective descendants before reusing one installed package: %j",
		async ({ policy, deep, cyclic }) => {
			const f = await fixture();
			const shared = new URL(
				"node_modules/.pnpm/shared@1/node_modules/shared/",
				f.root,
			);
			await mkdir(new URL("node_modules/", shared), {
				recursive: true,
			});
			await writeFile(
				new URL("package.json", shared),
				JSON.stringify({
					name: "shared",
					version: "1.0.0",
					dependencies: {
						...(deep ? { bridge: "1.0.0" } : {}),
						...(cyclic ? { shared: "1.0.0" } : {}),
					},
					...(!deep
						? { optionalDependencies: { leaf: "^1" } }
						: {}),
				}),
			);
			if (deep) {
				const bridge = new URL("node_modules/bridge/", shared);
				await mkdir(bridge, { recursive: true });
				await writeFile(
					new URL("package.json", bridge),
					JSON.stringify({
						name: "bridge",
						version: "1.0.0",
						optionalDependencies: { leaf: "^1" },
					}),
				);
			}
			if (cyclic)
				await symlink(
					shared,
					new URL("node_modules/shared", shared),
					"dir",
				);
			for (const name of ["a", "b"]) {
				const parent = new URL(`node_modules/${name}/`, f.root);
				await mkdir(new URL("node_modules/", parent), {
					recursive: true,
				});
				await writeFile(
					new URL("package.json", parent),
					JSON.stringify({
						name,
						version: "1.0.0",
						dependencies: { shared: "1.0.0" },
					}),
				);
				await symlink(
					shared,
					new URL("node_modules/shared", parent),
					"dir",
				);
			}
			const leafRules = (version: string) =>
				deep ? { bridge: { leaf: version } } : { leaf: version };
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					dependencies: { a: "1.0.0", b: "1.0.0" },
					overrides:
						policy === "unrelated"
							? {
									leaf: "2.0.0",
									a: { unrelated: "3.0.0" },
									b: { unused: "4.0.0" },
								}
							: {
									a: { shared: leafRules("2.0.0") },
									b: {
										shared: leafRules(
											policy === "conflicting"
												? "3.0.0"
												: "2.0.0",
										),
									},
								},
				}),
			);
			await writeFile(
				new URL("index.js", f.server),
				`import 'a';import 'b';${f.index}`,
			);
			const before = await snapshot(fileURLToPath(f.server));
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{ ...settings, dependencyStrategy: "install" },
						{
							resolve: (_name, version) =>
								Promise.resolve({ version }),
						},
					),
				),
			);
			if (policy === "conflicting") {
				expect(result._tag).toBe("Left");
				if (result._tag !== "Left")
					throw new Error(
						"Expected conflicting shared dependency rejection",
					);
				expect(result.left.message).toContain("shared");
				expect(await snapshot(fileURLToPath(f.server))).toEqual(
					before,
				);
				return;
			}
			expect(result._tag).toBe("Right");
			if (result._tag !== "Right")
				throw new Error(
					"Expected equivalent installed context reuse",
				);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(result.right),
			);
			const lock = JSON.parse(
				await readFile(
					new URL("package-lock.json", f.server),
					"utf8",
				),
			) as { packages: Record<string, { version?: string }> };
			expect(
				Object.keys(lock.packages).filter((path) =>
					path.endsWith("node_modules/shared"),
				),
			).toEqual(["node_modules/shared"]);
			expect(
				Object.entries(lock.packages)
					.filter(([path]) => path.endsWith("node_modules/leaf"))
					.map(([, entry]) => entry.version),
			).toEqual(["2.0.0"]);
		},
	);

	it.each([
		{ overrides: { leaf: { ".": "2.0.0" } }, allowed: true },
		{ overrides: { leaf: "$selected" }, allowed: true },
		// npm skips an empty reference value and reads the next field.
		{
			overrides: { leaf: "$selected" },
			references: {
				devDependencies: { selected: "" },
				dependencies: { carrier: "1.0.0", selected: "^3" },
			},
			allowed: false,
		},
		{
			overrides: { "parent@^1": { leaf: "2.0.0" } },
			allowed: true,
		},
		{
			overrides: { carrier: { parent: { leaf: "2.0.0" } } },
			allowed: true,
		},
		{ overrides: { "leaf@^1": "2.0.0" }, allowed: true },
		{
			overrides: { "parent@^3": { leaf: "2.0.0" } },
			allowed: false,
		},
		{ overrides: { "leaf@^3": "2.0.0" }, allowed: false },
		{
			overrides: { unrelated: { leaf: "2.0.0" } },
			allowed: false,
		},
	])(
		"applies only matching root override rules in the dependency ancestry: %j",
		async ({ overrides, references, allowed }) => {
			const f = await fixture();
			for (const [name, manifest] of Object.entries({
				carrier: {
					version: "1.0.0",
					dependencies: { parent: "^1" },
				},
				parent: {
					version: "1.0.0",
					dependencies: { leaf: "^1" },
					overrides: { leaf: "2.0.0" },
				},
				leaf: { version: "2.0.0" },
			})) {
				const source = new URL(`node_modules/${name}/`, f.root);
				await mkdir(source, { recursive: true });
				await writeFile(
					new URL("package.json", source),
					JSON.stringify({ name, ...manifest }),
				);
			}
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					dependencies: { carrier: "1.0.0", selected: "2.0.0" },
					...references,
					overrides,
				}),
			);
			await writeFile(
				new URL("index.js", f.server),
				`import 'carrier';${f.index}`,
			);
			const plan = FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{
					resolve: (_name, version) =>
						Promise.resolve({ version }),
				},
			);
			const result = await Effect.runPromise(
				Effect.either(plan),
			);
			if (!allowed) {
				expect(result._tag).toBe("Left");
				if (result._tag !== "Left")
					throw new Error(
						"Expected incompatible installed package rejection",
					);
				expect(result.left.message).toContain("leaf");
				return;
			}
			expect(result._tag).toBe("Right");
			if (result._tag !== "Right")
				throw new Error("expected override plan");
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(result.right),
			);
			expect(
				JSON.parse(
					await readFile(
						new URL("package-lock.json", f.server),
						"utf8",
					),
				),
			).toMatchObject({
				packages: { "node_modules/leaf": { version: "2.0.0" } },
			});
		},
	);

	it.each([false, true])(
		"honors an explicit application override without accepting an unoverridden mismatch (%s)",
		async (overridden) => {
			const f = await fixture();
			await mkdir(
				new URL(
					"node_modules/parent/node_modules/leaf/",
					f.root,
				),
				{ recursive: true },
			);
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					...(overridden
						? { overrides: { leaf: "2.0.0" } }
						: {}),
				}),
			);
			await writeFile(
				new URL("node_modules/parent/package.json", f.root),
				JSON.stringify({
					name: "parent",
					version: "1.0.0",
					dependencies: { leaf: "^1" },
				}),
			);
			await writeFile(
				new URL(
					"node_modules/parent/node_modules/leaf/package.json",
					f.root,
				),
				JSON.stringify({ name: "leaf", version: "2.0.0" }),
			);
			await writeFile(
				new URL("index.js", f.server),
				`import 'parent';${f.index}`,
			);
			const plan = FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{
					resolve: (name, version) =>
						Promise.resolve({
							version,
							...(name === "parent"
								? { dependencies: { leaf: "^1" } }
								: {}),
						}),
				},
			);
			if (!overridden) {
				const result = await Effect.runPromise(
					Effect.either(plan),
				);
				expect(result._tag).toBe("Left");
				if (result._tag !== "Left")
					throw new Error(
						"Expected incompatible installed package rejection",
					);
				expect(result.left.message).toContain("leaf");
				return;
			}
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(
					await Effect.runPromise(plan),
				),
			);
			expect(
				JSON.parse(
					await readFile(
						new URL("package-lock.json", f.server),
						"utf8",
					),
				),
			).toMatchObject({
				packages: {
					"node_modules/parent": {
						dependencies: { leaf: "2.0.0" },
					},
					"node_modules/leaf": { version: "2.0.0" },
				},
			});
		},
	);

	it.each([
		"unbundled",
		"bundled",
		"bundled BOM",
		"undeclared bundled peer",
		"bundled peer on its owner",
	] as const)(
		"validates the required peers of an absent optional package (%s)",
		async (mode) => {
			const bundledHelper = mode !== "unbundled";
			const bundlePeerOnly = mode === "undeclared bundled peer";
			// Node resolves this peer to the enclosing owner installed as helper.
			const ownerPeer = mode === "bundled peer on its owner";
			const f = await fixture();
			const archives = new URL("archives/", f.root);
			await mkdir(archives, { recursive: true });
			const manifests = [
				{
					name: "example",
					version: "1.0.0",
					type: "module",
					main: "index.js",
					optionalDependencies: { helper: "^2" },
				},
				{
					name: "helper",
					version: "2.0.0",
					type: "module",
					main: "index.js",
					...(bundlePeerOnly
						? {}
						: { peerDependencies: { absent: "^3" } }),
					...(bundledHelper
						? {
								dependencies: { "bundled-child": "1.0.0" },
								optionalDependencies: {
									"bundled-child": "1.0.0",
								},
								bundleDependencies: ["bundled-child"],
							}
						: {}),
				},
				{
					name: "absent",
					version: "3.0.0",
					type: "module",
					main: "index.js",
				},
			];
			const metadata = new Map<string, object>();
			for (const manifest of manifests) {
				const source = new URL(
					manifest.name === "example"
						? "node_modules/example/"
						: `packages/${manifest.name}/`,
					f.root,
				);
				await mkdir(source, { recursive: true });
				await writeFile(
					new URL("package.json", source),
					JSON.stringify(manifest),
				);
				await writeFile(
					new URL("index.js", source),
					manifest.name === "example"
						? 'export {value} from "helper";'
						: manifest.name === "helper"
							? bundledHelper
								? 'import peer from "absent";import child from "bundled-child";export const value=peer+child;'
								: 'import value from "absent";export {value};'
							: 'export default "required peer delivered";',
				);
				if (manifest.name === "helper" && bundledHelper) {
					const child = new URL(
						"node_modules/bundled-child/",
						source,
					);
					await mkdir(child, { recursive: true });
					await writeFile(
						new URL("package.json", child),
						(mode === "bundled BOM" ? "\uFEFF" : "") +
							JSON.stringify({
								name: "bundled-child",
								version: "1.0.0",
								type: "module",
								main: "index.js",
								...(bundlePeerOnly
									? { peerDependencies: { absent: "^3" } }
									: ownerPeer
										? { peerDependencies: { helper: "^2" } }
										: {}),
							}),
					);
					await writeFile(
						new URL("index.js", child),
						bundlePeerOnly
							? 'export {default} from "absent";'
							: 'export default " bundled";',
					);
				}
				await npmCli(
					[
						"pack",
						"--ignore-scripts",
						"--pack-destination",
						fileURLToPath(archives),
						"--json",
					],
					{ cwd: source },
				);
				metadata.set(manifest.name, {
					...manifest,
					resolved: new URL(
						`${manifest.name}-${manifest.version}.tgz`,
						archives,
					).href,
				});
			}
			await writeFile(
				new URL("index.js", f.server),
				`import {value} from 'example';${f.index.replace("return policy;", "return value;")}`,
			);
			const resolve = vi.fn((name: string) => {
				const selected = metadata.get(name);
				if (!selected)
					throw new Error(`Bundled ${name} must not be fetched`);
				return Promise.resolve(selected);
			});
			const planning = FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{ resolve },
			);
			if (bundlePeerOnly) {
				const before = await snapshot(f.directory);
				await expect(
					Effect.runPromise(planning),
				).rejects.toThrow(/bundled.*needs external peer absent/);
				expect(await snapshot(f.directory)).toEqual(before);
				expect(
					resolve.mock.calls.map(([name]) => name),
				).not.toContain("bundled-child");
				return;
			}
			const plan = await Effect.runPromise(planning);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const isolated = await mkdtemp(
				join(tmpdir(), "runtime-required-peer-"),
			);
			directories.push(isolated);
			await cp(f.server, isolated, { recursive: true });
			const lock = await readFile(
				join(isolated, "package-lock.json"),
				"utf8",
			);
			await npmCli(
				[
					"ci",
					"--include=optional",
					"--offline",
					"--no-audit",
					"--no-fund",
				],
				{ cwd: isolated },
			);
			const { stdout } = await promisify(execFile)(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					"import {handler} from './index.js';process.stdout.write(await handler());",
				],
				{ cwd: isolated },
			);
			expect(stdout).toBe(
				bundledHelper
					? "required peer delivered bundled"
					: "required peer delivered",
			);
			expect(
				await readFile(
					join(isolated, "package-lock.json"),
					"utf8",
				),
			).toBe(lock);
			expect(JSON.parse(lock)).toMatchObject({
				packages: {
					"node_modules/absent": { version: "3.0.0" },
					"node_modules/helper": {
						peerDependencies: { absent: "3.0.0" },
					},
				},
			});
			if (bundledHelper) {
				const helper = (
					JSON.parse(lock) as {
						packages: Record<
							string,
							{
								dependencies?: object;
								optionalDependencies?: object;
							}
						>;
					}
				).packages["node_modules/helper"];
				expect(helper?.optionalDependencies).toMatchObject({
					"bundled-child": "1.0.0",
				});
				expect(helper?.dependencies ?? {}).not.toHaveProperty(
					"bundled-child",
				);
			}
		},
	);

	it.each([false, true])(
		"shares compatible registry-only peer contexts and rejects incompatible sibling requirements (%s)",
		async (conflicting) => {
			const f = await fixture();
			const archives = new URL("archives/", f.root);
			await mkdir(archives, { recursive: true });
			const entries = new Map<string, object>();
			for (const [path, manifest, code] of [
				[
					"node_modules/absent/",
					{ name: "absent", version: "1.0.0" },
					'export default {version:"root"};',
				],
				[
					"node_modules/example/",
					{
						name: "example",
						version: "1.0.0",
						optionalDependencies: { helper: "^2", other: "^2" },
					},
					'import a from "helper";import b from "other";export default a===b;',
				],
				[
					"packages/helper/",
					{
						name: "helper",
						version: "2.0.0",
						peerDependencies: { absent: "^3" },
					},
					'export {default} from "absent";',
				],
				[
					"packages/other/",
					{
						name: "other",
						version: "2.0.0",
						peerDependencies: {
							absent: conflicting ? "^4" : "^3",
						},
					},
					'export {default} from "absent";',
				],
				[
					"packages/peer/",
					{ name: "absent", version: "3.0.0" },
					"export default {};",
				],
				[
					"packages/peer-four/",
					{ name: "absent", version: "4.0.0" },
					"export default {};",
				],
			] as const) {
				const dir = new URL(path, f.root);
				await mkdir(dir, { recursive: true });
				await writeFile(
					new URL("package.json", dir),
					JSON.stringify({
						...manifest,
						type: "module",
						main: "index.js",
					}),
				);
				await writeFile(new URL("index.js", dir), code);
				await npmCli(
					[
						"pack",
						"--ignore-scripts",
						"--pack-destination",
						fileURLToPath(archives),
						"--json",
					],
					{ cwd: dir },
				);
				entries.set(`${manifest.name}@${manifest.version}`, {
					...manifest,
					resolved: new URL(
						`${manifest.name}-${manifest.version}.tgz`,
						archives,
					).href,
				});
			}
			await writeFile(
				new URL("index.js", f.server),
				`import value from 'example';import root from 'absent';${f.index.replace("return policy;", 'return String(value)+":"+root.version;')}`,
			);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{ ...settings, dependencyStrategy: "install" },
						{
							resolve: (name, range) =>
								Promise.resolve(
									entries.get(
										`${name}@${range.startsWith("^") ? range.slice(1) + ".0.0" : range}`,
									)!,
								),
						},
					),
				),
			);
			if (conflicting) {
				expect(result._tag).toBe("Left");
				if (result._tag !== "Left")
					throw new Error(
						"Expected incompatible peer rejection",
					);
				expect(result.left.message).toContain("absent");
				return;
			}
			expect(result._tag).toBe("Right");
			if (result._tag !== "Right")
				throw new Error("Expected compatible peer plan");
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(result.right),
			);
			const isolated = await mkdtemp(
				join(tmpdir(), "runtime-registry-peer-singleton-"),
			);
			directories.push(isolated);
			await cp(f.server, isolated, { recursive: true });
			const lock = await readFile(
				join(isolated, "package-lock.json"),
				"utf8",
			);
			await npmCli(
				[
					"ci",
					"--include=optional",
					"--offline",
					"--no-audit",
					"--no-fund",
				],
				{ cwd: isolated },
			);
			const { stdout } = await promisify(execFile)(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					"import {handler} from './index.js';process.stdout.write(await handler());",
				],
				{ cwd: isolated },
			);
			expect(stdout).toBe("true:root");
			expect(
				await readFile(
					join(isolated, "package-lock.json"),
					"utf8",
				),
			).toBe(lock);
		},
	);

	it("does not require an unrelated local dev version for a registry-only parent", async () => {
		const f = await fixture();
		const local = new URL("packages/leaf-dev/", f.root);
		await mkdir(local, { recursive: true });
		await writeFile(
			new URL("package.json", local),
			JSON.stringify({ name: "leaf" }),
		);
		await mkdir(new URL("node_modules/carrier/", f.root), {
			recursive: true,
		});
		await symlink(
			local,
			new URL("node_modules/leaf", f.root),
			"dir",
		);
		await writeFile(
			new URL("node_modules/carrier/package.json", f.root),
			JSON.stringify({
				name: "carrier",
				version: "1.0.0",
				optionalDependencies: { helper: "^1" },
			}),
		);
		await writeFile(
			new URL("package.json", f.root),
			JSON.stringify({
				name: "app",
				devDependencies: { leaf: "workspace:*" },
			}),
		);
		await writeFile(
			new URL("index.js", f.server),
			`import 'carrier';${f.index}`,
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{
					resolve: (name, range) =>
						Promise.resolve(
							name === "carrier"
								? {
										version: "1.0.0",
										optionalDependencies: { helper: "^1" },
									}
								: name === "helper"
									? {
											version: "1.0.0",
											dependencies: { leaf: "^2" },
										}
									: {
											version:
												range === "^2" ? "2.0.0" : "1.0.0",
										},
						),
				},
			),
		);
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		const lock = JSON.parse(
			await readFile(
				new URL("package-lock.json", f.server),
				"utf8",
			),
		) as { packages: Record<string, unknown> };
		expect(
			lock.packages["node_modules/helper/node_modules/leaf"],
		).toMatchObject({ version: "2.0.0" });
		expect(lock.packages).not.toHaveProperty(
			"node_modules/leaf",
		);
	});

	it.each([false, true])(
		"links a dependency executable before its parent's postinstall (string bin: %s)",
		async (stringBin) => {
			const f = await fixture();
			const parent = new URL("packages/parent/", f.root);
			const tool = new URL("packages/generator/", f.root);
			await mkdir(parent, { recursive: true });
			await mkdir(tool, { recursive: true });
			await mkdir(new URL("node_modules/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("package.json", parent),
				JSON.stringify({
					name: "parent",
					version: "1.0.0",
					type: "module",
					main: "index.js",
					files: ["index.js"],
					dependencies: { "tool-alias": "workspace:*" },
					scripts: {
						postinstall: stringBin ? "generator" : "generate",
					},
				}),
			);
			await writeFile(
				new URL("index.js", parent),
				'export {default} from "./generated.cjs";',
			);
			await writeFile(
				new URL("package.json", tool),
				JSON.stringify({
					name: "@scope/generator",
					version: "1.0.0",
					files: ["cli.cjs"],
					bin: stringBin ? "cli.cjs" : { generate: "cli.cjs" },
				}),
			);
			await writeFile(
				new URL("cli.cjs", tool),
				`#!/usr/bin/env node
require('node:fs').writeFileSync('generated.cjs', 'module.exports = "generated by dependency executable";');
`,
			);
			await symlink(
				parent,
				new URL("node_modules/parent", f.root),
				"dir",
			);
			await symlink(
				tool,
				new URL("node_modules/tool-alias", f.root),
				"dir",
			);
			await writeFile(
				new URL("index.js", f.server),
				`import local from 'parent';${f.index.replace("return policy;", "return local;")}`,
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{
						...settings,
						dependencyStrategy: "install",
						includeLocal: true,
					},
					{
						resolve: () =>
							Promise.reject(
								new Error(
									"Do not substitute local runtime sources",
								),
							),
					},
				),
			);
			await expect(
				access(new URL("generated.cjs", parent)),
			).rejects.toMatchObject({ code: "ENOENT" });
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const isolated = await mkdtemp(
				join(tmpdir(), "runtime-dependency-bin-"),
			);
			directories.push(isolated);
			await cp(f.server, isolated, { recursive: true });
			const lock = await readFile(
				join(isolated, "package-lock.json"),
				"utf8",
			);
			await npmCli(
				[
					"ci",
					"--ignore-scripts=false",
					"--bin-links=true",
					"--offline",
					"--no-audit",
					"--no-fund",
				],
				{ cwd: isolated },
			);
			const { stdout } = await promisify(execFile)(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					"import {handler} from './index.js';process.stdout.write(await handler());",
				],
				{ cwd: isolated },
			);
			expect(stdout).toBe("generated by dependency executable");
			expect(
				await readFile(
					join(isolated, "package-lock.json"),
					"utf8",
				),
			).toBe(lock);
			await expect(
				access(new URL("generated.cjs", parent)),
			).rejects.toMatchObject({ code: "ENOENT" });
		},
	);

	it.each([false, true])(
		"does not select an unrelated local dev binding during placement (versioned: %s)",
		async (versioned) => {
			const f = await fixture();
			const local = new URL("packages/leaf-dev/", f.root);
			await mkdir(local, { recursive: true });
			await writeFile(
				new URL("package.json", local),
				JSON.stringify({
					name: "leaf",
					...(versioned ? { version: "1.0.0" } : {}),
				}),
			);
			await writeFile(
				new URL("index.js", local),
				"throw new Error('Do not execute unrelated dev code');",
			);
			await mkdir(
				new URL(
					"node_modules/parent/node_modules/leaf/",
					f.root,
				),
				{ recursive: true },
			);
			await symlink(
				local,
				new URL("node_modules/leaf", f.root),
				"dir",
			);
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					dependencies: { parent: "1.0.0" },
					devDependencies: { leaf: "workspace:*" },
				}),
			);
			await writeFile(
				new URL("node_modules/parent/package.json", f.root),
				JSON.stringify({
					name: "parent",
					version: "1.0.0",
					dependencies: { leaf: "^2" },
				}),
			);
			await writeFile(
				new URL(
					"node_modules/parent/node_modules/leaf/package.json",
					f.root,
				),
				JSON.stringify({ name: "leaf", version: "2.0.0" }),
			);
			await writeFile(
				new URL("index.js", f.server),
				`import 'parent';${f.index}`,
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{
						resolve: (name, version) =>
							Promise.resolve({
								version,
								...(name === "parent"
									? { dependencies: { leaf: "^2" } }
									: {}),
							}),
					},
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const lock = JSON.parse(
				await readFile(
					new URL("package-lock.json", f.server),
					"utf8",
				),
			) as { packages: Record<string, unknown> };
			expect(
				lock.packages["node_modules/parent/node_modules/leaf"],
			).toMatchObject({ version: "2.0.0" });
			expect(lock.packages).not.toHaveProperty(
				"node_modules/leaf",
			);
			expect(
				await readFile(new URL("package.json", local), "utf8"),
			).toBe(
				JSON.stringify({
					name: "leaf",
					...(versioned ? { version: "1.0.0" } : {}),
				}),
			);
		},
	);

	it.each(
		[false, true].flatMap((installed) =>
			[false, true].map((locked) => ({ installed, locked })),
		),
	)(
		"keeps incompatible transitive bindings separate only for uninstalled parents: %j",
		async ({ installed, locked }) => {
			const f = await fixture();
			await writeFile(
				new URL("index.js", f.server),
				`import 'carrier';import 'leaf';${f.index}`,
			);
			const entries = {
				carrier: {
					version: "1.0.0",
					optionalDependencies: { helper: "^1" },
				},
				leaf: { version: "1.0.0" },
				helper: {
					version: "1.0.0",
					dependencies: { leaf: "^2" },
				},
			};
			for (const name of [
				"carrier",
				"leaf",
				...(installed ? ["helper"] : []),
			]) {
				await mkdir(new URL(`node_modules/${name}/`, f.root), {
					recursive: true,
				});
				await writeFile(
					new URL(`node_modules/${name}/package.json`, f.root),
					JSON.stringify({
						name,
						...entries[name as keyof typeof entries],
					}),
				);
			}
			if (locked)
				await writeFile(
					new URL("package-lock.json", f.root),
					JSON.stringify({
						lockfileVersion: 3,
						packages: Object.fromEntries(
							Object.entries(entries)
								.filter(
									([name]) => name !== "helper" || installed,
								)
								.map(([name, entry]) => [
									`node_modules/${name}`,
									entry,
								]),
						),
					}),
				);
			const registry = {
				resolve: vi.fn((name: string, range: string) =>
					Promise.resolve(
						name === "leaf"
							? { version: range === "^2" ? "2.0.0" : "1.0.0" }
							: entries[name as "carrier" | "helper"],
					),
				),
			};
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{ ...settings, dependencyStrategy: "install" },
						registry,
					),
				),
			);
			expect(result._tag).toBe(installed ? "Left" : "Right");
			if (result._tag === "Left") {
				expect(result.left.message).toMatch(/leaf/);
				return;
			}
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(result.right),
			);
			expect(
				JSON.parse(
					await readFile(
						new URL("package-lock.json", f.server),
						"utf8",
					),
				),
			).toMatchObject({
				packages: {
					"node_modules/leaf": { version: "1.0.0" },
					"node_modules/helper/node_modules/leaf": {
						version: "2.0.0",
					},
					"node_modules/helper": {
						dependencies: { leaf: "2.0.0" },
					},
				},
			});
			expect(registry.resolve).toHaveBeenCalledWith(
				"leaf",
				"^2",
				expect.any(URL),
				true,
			);
		},
	);

	it.each(["locked", "registry"])(
		"preserves executable declarations from %s metadata",
		async (from) => {
			const f = await fixture();
			await writeFile(
				new URL("index.js", f.server),
				`import 'example';${f.index}`,
			);
			await mkdir(new URL("node_modules/example/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("node_modules/example/package.json", f.root),
				JSON.stringify({ name: "example", version: "1.0.0" }),
			);
			const entry = {
				version: "1.0.0",
				bin: { generate: "bin/cli.js" },
			};
			if (from === "locked")
				await writeFile(
					new URL("package-lock.json", f.root),
					JSON.stringify({
						lockfileVersion: 3,
						packages: { "node_modules/example": entry },
					}),
				);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{
						resolve: () =>
							from === "locked"
								? Promise.reject(
										new Error(
											"Unexpected registry lookup with a lock entry",
										),
									)
								: Promise.resolve(entry),
					},
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			expect(
				JSON.parse(
					await readFile(
						new URL("package-lock.json", f.server),
						"utf8",
					),
				),
			).toMatchObject({
				packages: {
					"node_modules/example": {
						bin: { generate: "bin/cli.js" },
					},
				},
			});
		},
	);

	it.each(["locked", "registry"])(
		"preserves the install-script flag from %s metadata",
		async (from) => {
			const f = await fixture();
			await writeFile(
				new URL("index.js", f.server),
				`import 'example';${f.index}`,
			);
			await mkdir(new URL("node_modules/example/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("node_modules/example/package.json", f.root),
				JSON.stringify({ name: "example", version: "1.0.0" }),
			);
			const entry = { version: "1.0.0", hasInstallScript: true };
			if (from === "locked")
				await writeFile(
					new URL("package-lock.json", f.root),
					JSON.stringify({
						lockfileVersion: 3,
						packages: { "node_modules/example": entry },
					}),
				);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{
						resolve: () =>
							from === "locked"
								? Promise.reject(
										new Error(
											"Unexpected registry lookup with a lock entry",
										),
									)
								: Promise.resolve(entry),
					},
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			expect(
				JSON.parse(
					await readFile(
						new URL("package-lock.json", f.server),
						"utf8",
					),
				),
			).toMatchObject({
				packages: {
					"node_modules/example": { hasInstallScript: true },
				},
			});
		},
	);

	it("runs a local package postinstall only during clean artifact installation", async () => {
		const f = await fixture();
		const source = new URL("packages/example/", f.root);
		await mkdir(source, { recursive: true });
		await mkdir(new URL("node_modules/", f.root), {
			recursive: true,
		});
		await writeFile(
			new URL("package.json", source),
			JSON.stringify({
				name: "example",
				version: "1.0.0",
				type: "module",
				main: "index.js",
				files: ["index.js", "install.cjs"],
				scripts: {
					prepack: "node -e 'process.exit(91)'",
					prepare: "node -e 'process.exit(92)'",
					postinstall: "node install.cjs",
				},
			}),
		);
		await writeFile(
			new URL("index.js", source),
			'export {default} from "./generated.js";',
		);
		await writeFile(
			new URL("install.cjs", source),
			`require('node:fs').writeFileSync('generated.js', 'export default "generated on install";');`,
		);
		await symlink(
			source,
			new URL("node_modules/example", f.root),
			"dir",
		);
		await writeFile(
			new URL("index.js", f.server),
			`import local from 'example';${f.index.replace("return policy;", "return local;")}`,
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{
					...settings,
					dependencyStrategy: "install",
					includeLocal: true,
				},
				{
					resolve: () =>
						Promise.reject(
							new Error("Local source must not query registry"),
						),
				},
			),
		);
		await expect(
			access(new URL("generated.js", source)),
		).rejects.toMatchObject({ code: "ENOENT" });
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		const isolated = await mkdtemp(
			join(tmpdir(), "local-install-script-"),
		);
		directories.push(isolated);
		await cp(f.server, isolated, { recursive: true });
		const lock = await readFile(
			join(isolated, "package-lock.json"),
			"utf8",
		);
		await npmCli(
			[
				"ci",
				"--ignore-scripts=false",
				"--offline",
				"--no-audit",
				"--no-fund",
			],
			{ cwd: isolated },
		);
		const { stdout } = await promisify(execFile)(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				"import {handler} from './index.js';process.stdout.write(await handler());",
			],
			{ cwd: isolated },
		);
		expect(stdout).toBe("generated on install");
		expect(
			await readFile(
				join(isolated, "package-lock.json"),
				"utf8",
			),
		).toBe(lock);
		await expect(
			access(new URL("generated.js", source)),
		).rejects.toMatchObject({ code: "ENOENT" });
	});

	it.each([false, true])(
		"keeps an absent local workspace peer optional only when declared optional (%s)",
		async (optional) => {
			const f = await fixture();
			const source = new URL("packages/example/", f.root);
			await mkdir(source, { recursive: true });
			await mkdir(new URL("node_modules/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("package.json", source),
				JSON.stringify({
					name: "example",
					version: "1.0.0",
					type: "module",
					main: "index.js",
					peerDependencies: { peer: "workspace:*" },
					...(optional
						? {
								peerDependenciesMeta: {
									peer: { optional: true },
								},
							}
						: {}),
				}),
			);
			await writeFile(
				new URL("index.js", source),
				'export default "no optional peer needed";',
			);
			await symlink(
				source,
				new URL("node_modules/example", f.root),
				"dir",
			);
			await writeFile(
				new URL("index.js", f.server),
				`import local from 'example';${f.index.replace("return policy;", "return local;")}`,
			);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{
							...settings,
							dependencyStrategy: "install",
							includeLocal: true,
						},
						{
							resolve: () =>
								Promise.reject(
									new Error(
										"Do not resolve an absent optional peer from registry",
									),
								),
						},
					),
				),
			);
			expect(result._tag).toBe(optional ? "Right" : "Left");
			if (result._tag === "Left") {
				expect(result.left.message).toMatch(/peer/);
				return;
			}
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(result.right),
			);
			const isolated = await mkdtemp(
				join(tmpdir(), "optional-local-peer-"),
			);
			directories.push(isolated);
			await cp(f.server, isolated, { recursive: true });
			const lock = await readFile(
				join(isolated, "package-lock.json"),
				"utf8",
			);
			await npmCli(
				["ci", "--offline", "--no-audit", "--no-fund"],
				{ cwd: isolated },
			);
			const { stdout } = await promisify(execFile)(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					"import {handler} from './index.js';process.stdout.write(await handler());",
				],
				{ cwd: isolated },
			);
			expect(stdout).toBe("no optional peer needed");
			expect(
				await readFile(
					join(isolated, "package-lock.json"),
					"utf8",
				),
			).toBe(lock);
		},
	);

	it("does not reuse equal-version alias lock metadata with a different package identity", async () => {
		const f = await fixture();
		await writeFile(
			new URL("index.js", f.server),
			`import 'runtime-alias';${f.index}`,
		);
		await writeFile(
			new URL("package.json", f.root),
			JSON.stringify({
				name: "app",
				dependencies: { "runtime-alias": "npm:real-b@1.2.3" },
			}),
		);
		await mkdir(new URL("node_modules/runtime-alias/", f.root), {
			recursive: true,
		});
		await writeFile(
			new URL("node_modules/runtime-alias/package.json", f.root),
			JSON.stringify({ name: "real-b", version: "1.2.3" }),
		);
		await writeFile(
			new URL("package-lock.json", f.root),
			JSON.stringify({
				lockfileVersion: 3,
				packages: {
					"node_modules/runtime-alias": {
						name: "real-a",
						version: "1.2.3",
						resolved: "https://registry.example/real-a.tgz",
						integrity: "sha512-wrong",
					},
				},
			}),
		);
		const registry = {
			resolve: vi.fn((name: string, version: string) =>
				Promise.resolve({
					name,
					version,
					resolved: "https://registry.example/real-b.tgz",
					integrity: "sha512-correct",
				}),
			),
		};
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				registry,
			),
		);
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		expect(
			JSON.parse(
				await readFile(
					new URL("package-lock.json", f.server),
					"utf8",
				),
			),
		).toMatchObject({
			packages: {
				"node_modules/runtime-alias": {
					name: "real-b",
					version: "1.2.3",
					resolved: "https://registry.example/real-b.tgz",
					integrity: "sha512-correct",
				},
			},
		});
		expect(registry.resolve).toHaveBeenCalledWith(
			"real-b",
			"1.2.3",
			expect.any(URL),
		);
	});

	it("keeps distinct local contents with equal package names and versions", async () => {
		const f = await fixture();
		await mkdir(new URL("node_modules/", f.root), {
			recursive: true,
		});
		for (const name of ["alpha", "beta"]) {
			const parent = new URL(`packages/${name}/`, f.root);
			const leaf = new URL(`packages/${name}-leaf/`, f.root);
			await mkdir(new URL("node_modules/", parent), {
				recursive: true,
			});
			await mkdir(leaf, { recursive: true });
			await writeFile(
				new URL("package.json", parent),
				JSON.stringify({
					name,
					version: "1.0.0",
					type: "module",
					main: "index.js",
					dependencies: { leaf: "workspace:*" },
				}),
			);
			await writeFile(
				new URL("index.js", parent),
				'export {default} from "leaf";',
			);
			await writeFile(
				new URL("package.json", leaf),
				JSON.stringify({
					name: "leaf",
					version: "1.0.0",
					type: "module",
					main: "index.js",
				}),
			);
			await writeFile(
				new URL("index.js", leaf),
				`export default ${JSON.stringify(name)};`,
			);
			await symlink(
				leaf,
				new URL("node_modules/leaf", parent),
				"dir",
			);
			await symlink(
				parent,
				new URL(`node_modules/${name}`, f.root),
				"dir",
			);
		}
		await writeFile(
			new URL("index.js", f.server),
			`import alpha from 'alpha';import beta from 'beta';${f.index.replace("return policy;", "return alpha + ':' + beta;")}`,
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{
					...settings,
					dependencyStrategy: "install",
					includeLocal: true,
				},
				{
					resolve: () =>
						Promise.reject(
							new Error("Local sources must not query registry"),
						),
				},
			),
		);
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		const isolated = await mkdtemp(
			join(tmpdir(), "distinct-local-content-"),
		);
		directories.push(isolated);
		await cp(f.server, isolated, { recursive: true });
		const lock = await readFile(
			join(isolated, "package-lock.json"),
			"utf8",
		);
		await npmCli(
			["ci", "--offline", "--no-audit", "--no-fund"],
			{ cwd: isolated },
		);
		const { stdout } = await promisify(execFile)(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				"import {handler} from './index.js';process.stdout.write(await handler());",
			],
			{ cwd: isolated },
		);
		expect(stdout).toBe("alpha:beta");
		expect(
			await readFile(
				join(isolated, "package-lock.json"),
				"utf8",
			),
		).toBe(lock);
	});

	it.each([false, true])(
		"installs exact local contents outside the project when includeLocal is true (transitive=%s)",
		async (transitive) => {
			const f = await fixture();
			const source = new URL("packages/example/", f.root);
			await mkdir(source, { recursive: true });
			await mkdir(new URL("node_modules/", f.root), {
				recursive: true,
			});
			const manifest = JSON.stringify({
				name: "example",
				version: "1.0.0",
				type: "module",
				main: "index.js",
				files: ["index.js"],
				...(transitive
					? { dependencies: { "local-leaf": "workspace:*" } }
					: {}),
				scripts: {
					prepack: "node -e 'process.exit(91)'",
					prepare: "node -e 'process.exit(92)'",
				},
			});
			await writeFile(new URL("package.json", source), manifest);
			await writeFile(
				new URL("private.txt", source),
				"not published",
			);
			await writeFile(
				new URL("index.js", source),
				transitive
					? 'import leaf from "local-leaf";export default leaf;'
					: 'export default "exact local contents";',
			);
			if (transitive) {
				const leaf = new URL("packages/leaf/", f.root);
				await mkdir(leaf, { recursive: true });
				await writeFile(
					new URL("package.json", leaf),
					JSON.stringify({
						name: "local-leaf",
						version: "1.0.0",
						type: "module",
						main: "index.js",
					}),
				);
				await writeFile(
					new URL("index.js", leaf),
					'export default "exact local contents";',
				);
				await symlink(
					leaf,
					new URL("node_modules/local-leaf", f.root),
					"dir",
				);
			}
			await symlink(
				source,
				new URL("node_modules/example", f.root),
				"dir",
			);
			await writeFile(
				new URL("index.js", f.server),
				`import local from 'example';
${f.index.replace("return policy;", "return local;")}`,
			);
			const before = await snapshot(join(f.directory, "dist"));
			const registry = {
				resolve: vi.fn(() =>
					Promise.reject(
						new Error("Local content must not query registry"),
					),
				),
			};
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{
						...settings,
						dependencyStrategy: "install",
						includeLocal: true,
					},
					registry,
				),
			);
			expect(await snapshot(join(f.directory, "dist"))).toEqual(
				before,
			);
			expect(registry.resolve).not.toHaveBeenCalled();
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const isolated = await mkdtemp(
				join(tmpdir(), "local-artifact-install-"),
			);
			directories.push(isolated);
			await cp(f.server, isolated, { recursive: true });
			const lock = await readFile(
				join(isolated, "package-lock.json"),
				"utf8",
			);
			await npmCli(
				["ci", "--offline", "--no-audit", "--no-fund"],
				{ cwd: isolated },
			);
			const executed = await promisify(execFile)(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					"import {handler} from './index.js';process.stdout.write(await handler());",
				],
				{ cwd: isolated },
			);
			expect(executed.stdout).toBe("exact local contents");
			await expect(
				readFile(
					join(isolated, "node_modules/example/private.txt"),
				),
			).rejects.toMatchObject({ code: "ENOENT" });
			expect(
				await readFile(
					join(isolated, "package-lock.json"),
					"utf8",
				),
			).toBe(lock);
			expect(lock).not.toContain(f.directory);
			expect(
				await readFile(new URL("package.json", source), "utf8"),
			).toBe(manifest);
		},
	);

	it.each([
		"linked-root",
		"linked-child",
		"file-copy",
		"pnpm-store",
	])("keeps installed package identity for %s", async (kind) => {
		const f = await fixture();
		const parent = kind === "linked-child";
		await writeFile(
			new URL("index.js", f.server),
			`import '${parent ? "parent" : "example"}';
${f.index}`,
		);
		await writeFile(
			new URL("package.json", f.root),
			JSON.stringify({
				name: "app",
				...(kind === "file-copy"
					? {
							dependencies: { example: "file:packages/example" },
						}
					: {}),
			}),
		);
		const actual = new URL(
			kind === "pnpm-store"
				? "node_modules/.pnpm/example@1.0.0/node_modules/example/"
				: "packages/example/",
			f.root,
		);
		await mkdir(actual, { recursive: true });
		await mkdir(new URL("node_modules/", f.root), {
			recursive: true,
		});
		await writeFile(
			new URL("package.json", actual),
			'{"name":"example","version":"1.0.0"}',
		);
		if (kind === "file-copy")
			await cp(actual, new URL("node_modules/example", f.root), {
				recursive: true,
			});
		else
			await symlink(
				actual,
				new URL("node_modules/example", f.root),
				"dir",
			);
		if (parent) {
			await mkdir(new URL("node_modules/parent/", f.root));
			await writeFile(
				new URL("node_modules/parent/package.json", f.root),
				'{"name":"parent","version":"1.0.0"}',
			);
		}
		const registry = {
			resolve: vi.fn((name: string) =>
				Promise.resolve({
					version: "1.0.0",
					...(name === "parent"
						? { dependencies: { example: "1.0.0" } }
						: {}),
				}),
			),
		};
		const before = await snapshot(join(f.directory, "dist"));
		const result = await Effect.runPromise(
			Effect.either(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					registry,
				),
			),
		);
		if (kind === "pnpm-store") expect(result._tag).toBe("Right");
		else {
			expect(result._tag).toBe("Left");
			if (result._tag === "Left")
				expect(result.left.message).toMatch(
					/linked local runtime package.*example/,
				);
			expect(
				registry.resolve.mock.calls.map(([name]) => name),
			).not.toContain("example");
		}
		expect(await snapshot(join(f.directory, "dist"))).toEqual(
			before,
		);
	});

	it.each(
		["nested", "hoisted"].flatMap((placement) =>
			["optionalDependencies", "dependencies"].map(
				(leafKind) => ({ placement, leafKind }),
			),
		),
	)(
		"preserves absent optional pins from $placement with a $leafKind leaf",
		async ({ placement, leafKind }) => {
			const f = await fixture();
			await writeFile(
				new URL("index.js", f.server),
				`import 'parent';
${f.index}`,
			);
			await writeFile(
				new URL("package.json", f.root),
				'{"name":"app"}',
			);
			await mkdir(new URL("node_modules/parent/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("node_modules/parent/package.json", f.root),
				'{"name":"parent","version":"1.0.0"}',
			);
			const location =
				placement === "nested"
					? "node_modules/parent/node_modules/child"
					: "node_modules/child";
			await writeFile(
				new URL("package-lock.json", f.root),
				JSON.stringify({
					lockfileVersion: 3,
					packages: {
						"node_modules/parent": {
							version: "1.0.0",
							optionalDependencies: { child: "^2" },
						},
						"node_modules/child": {
							version: "2.2.0",
							optional: true,
						},
						[location]: {
							version: "2.1.0",
							optional: true,
							[leafKind]: { leaf: "^3" },
						},
						[`${location}/node_modules/leaf`]: {
							version: "3.1.0",
							optional: true,
							os: ["darwin"],
						},
						"node_modules/leaf": {
							version: "3.2.0",
							optional: true,
						},
					},
				}),
			);
			const registry = {
				resolve: vi.fn(() =>
					Promise.reject(
						new Error(
							"Do not reselect a locked optional version",
						),
					),
				),
			};
			const before = await snapshot(f.directory);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					registry,
				),
			);
			const file = plan.mutations.find(
				(m) =>
					m.kind === "writeFile" &&
					m.path.pathname.endsWith("package-lock.json"),
			);
			expect(file?.kind).toBe("writeFile");
			if (file?.kind !== "writeFile")
				throw new Error("Expected lockfile");
			const lock = JSON.parse(file.contents) as {
				packages: Record<
					string,
					{ version?: string; os?: string[] }
				>;
			};
			for (const [name, expected] of [
				["child", { version: "2.1.0" }],
				["leaf", { version: "3.1.0", os: ["darwin"] }],
			] as const) {
				const entries = Object.entries(lock.packages).filter(
					([path]) => path.endsWith(`node_modules/${name}`),
				);
				expect(entries).toHaveLength(1);
				expect(entries[0]![1]).toMatchObject(expected);
			}
			expect(registry.resolve).not.toHaveBeenCalled();
			expect(await snapshot(f.directory)).toEqual(before);
		},
	);

	it("accounts for every installed context of an identical package version", async () => {
		const f = await fixture();
		await writeFile(
			new URL("index.js", f.server),
			`import 'a'; import 'b';\n${f.index}`,
		);
		await writeFile(
			new URL("package.json", f.root),
			'{"name":"app"}',
		);
		for (const [path, name, version, dependencies] of [
			["a", "a", "1.0.0", { shared: "1.0.0" }],
			["b", "b", "1.0.0", { shared: "1.0.0" }],
			[
				"a/node_modules/shared",
				"shared",
				"1.0.0",
				{ leaf: "^1" },
			],
			[
				"b/node_modules/shared",
				"shared",
				"1.0.0",
				{ leaf: "^1" },
			],
			["a/node_modules/leaf", "leaf", "1.1.0", {}],
			["b/node_modules/leaf", "leaf", "1.2.0", {}],
		] as const) {
			await mkdir(new URL(`node_modules/${path}/`, f.root), {
				recursive: true,
			});
			await writeFile(
				new URL(`node_modules/${path}/package.json`, f.root),
				JSON.stringify({ name, version, dependencies }),
			);
		}
		const before = await snapshot(f.directory);
		const result = await Effect.runPromise(
			Effect.either(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{
						resolve: (name, version) => {
							const dependencies: Record<string, string> =
								name === "a" || name === "b"
									? { shared: "1.0.0" }
									: name === "shared"
										? { leaf: "^1" }
										: {};
							return Promise.resolve({ version, dependencies });
						},
					},
				),
			),
		);
		if (result._tag === "Left") throw result.left;
		const file = result.right.mutations.find(
			(mutation) =>
				mutation.kind === "writeFile" &&
				mutation.path.pathname.endsWith("package-lock.json"),
		);
		if (file?.kind !== "writeFile")
			throw new Error("Expected lockfile");
		const { packages } = JSON.parse(file.contents) as {
			packages: Record<
				string,
				{
					version?: string;
					dependencies?: Record<string, string>;
				}
			>;
		};
		const root = fileURLToPath(f.server);
		const lookup = (owner: string, name: string) => {
			const paths =
				createRequire(
					join(root, owner, "package.json"),
				).resolve.paths(name) ?? [];
			const location = paths
				.map((modules) =>
					relative(root, join(modules, name)).replaceAll(
						"\\",
						"/",
					),
				)
				.find((path) => Object.hasOwn(packages, path));
			if (!location)
				throw new Error(`Expected ${name} under ${owner}`);
			return location;
		};
		for (const owner of ["node_modules/a", "node_modules/b"])
			expect(packages[owner]?.dependencies?.shared).toBe(
				"1.0.0",
			);
		const sharedA = lookup("node_modules/a", "shared");
		const sharedB = lookup("node_modules/b", "shared");
		expect(sharedA).not.toBe(sharedB);
		for (const [shared, leafVersion] of [
			[sharedA, "1.1.0"],
			[sharedB, "1.2.0"],
		] as const) {
			expect(packages[shared]).toMatchObject({
				version: "1.0.0",
				dependencies: { leaf: leafVersion },
			});
			expect(packages[lookup(shared, "leaf")]).toMatchObject({
				version: leafVersion,
			});
		}
		expect(await snapshot(f.directory)).toEqual(before);
	});

	it.each([
		{
			name: "Astro wrapper",
			body: "export const image = images.renderImage({});",
			expected: true,
		},
		{
			name: "unrelated namespace",
			body: "export const image = images.renderImage({});",
			unrelated: true,
			expected: false,
		},
		{
			name: "shadowing parameter",
			body: "export const image = (images) => images.renderImage({});",
			expected: false,
		},
		{
			name: "destructured parameter",
			body: "export const image = ({images}) => images.renderImage({});",
			expected: false,
		},
		{
			name: "hoisted variable",
			body: "export function image() { return images.renderImage({}); var images; }",
			expected: false,
		},
		{
			name: "shadowing block",
			body: "export function image() { { const images = {}; return images.renderImage({}); } }",
			expected: false,
		},
		{
			name: "unshadowed nested call",
			body: "export function image() { { const images = {}; } return images.renderImage({}); }",
			expected: true,
		},
		{
			name: "parameter initializer",
			body: "export function image(value = images.renderImage({})) { var images; return value; }",
			expected: true,
		},
	])(
		"recognizes Astro image calls through the imported namespace binding: $name",
		async ({ body, unrelated, expected }) => {
			const f = await fixture();
			await writeFile(
				new URL("foo.js", f.server),
				`import * as images from './assets.mjs'; export {images}; ${body}`,
			);
			await writeFile(
				new URL("assets.mjs", f.server),
				unrelated
					? 'export function renderImage(){return "unrelated";}'
					: `${imageConfig} function getImage(config){return service.getURL(config)} export {getImage as renderImage};`,
			);
			expect(
				await hasRuntimeImageCalls(
					f.server,
					[
						{
							entrypoint: "page:foo",
							origin: "project",
							pattern: "/foo",
							isPrerendered: false,
						} as Parameters<
							typeof hasRuntimeImageCalls
						>[1][number],
					],
					new Map(),
				),
			).toBe(expected);
		},
	);

	it.each([
		{
			pathname: "/caf%c3%a9/missing",
			scope: "/caf%C3%A9",
			expected: "/caf%C3%A9",
		},
		{
			pathname: "/caf%C3%A9/missing",
			scope: "/caf%c3%a9",
			expected: "/caf%c3%a9",
		},
		// `%2F` is not a segment boundary, so it is not decoded.
		{ pathname: "/a%2Fb/missing", scope: "/a", expected: "/" },
		// `%61` is an escaped unreserved `a`.
		{
			pathname: "/%61pi/missing",
			scope: "/api",
			expected: "/api",
		},
	])(
		"selects the 404 scope $expected for $pathname",
		({ pathname, scope, expected }) => {
			expect(
				nearestNotFoundScope(pathname, [
					{ scope: "/" },
					{ scope },
				])?.scope,
			).toBe(expected);
		},
	);

	it.each([
		{
			source: "function render(render) { return render(); }",
			expected: "parameter",
		},
		{
			source:
				"const f = function render(render) { return render(); };",
			expected: "parameter",
		},
		{
			source:
				"const f = function render() { return render(); };",
			expected: "function",
		},
		{
			source:
				"const f = function render() { var render = 1; return render(); };",
			expected: "var",
		},
		{
			source:
				"function render() { var render = 1; return render(); }",
			expected: "var",
		},
		{
			source: "function render() { return render(); }",
			expected: "function",
		},
	])(
		"binds the call in $source to the $expected",
		({ source, expected }) => {
			const program = parseModule(source);
			const binding = readIdentifierBindings(program);
			let kind: string | undefined;
			visitSyntax(program, (node, ancestors) => {
				if (
					kind !== undefined ||
					node.type !== "CallExpression" ||
					!isSyntaxNode(node.callee)
				)
					return;
				const declaration = binding(node.callee);
				const fn = ancestors.findLast(
					(ancestor) =>
						ancestor.type === "FunctionDeclaration" ||
						ancestor.type === "FunctionExpression",
				);
				kind =
					Array.isArray(fn?.params) &&
					fn.params[0] === declaration
						? "parameter"
						: fn?.id === declaration
							? "function"
							: ancestors.some(
										(ancestor) =>
											ancestor.type === "FunctionExpression" ||
											ancestor.type === "FunctionDeclaration",
								  ) &&
								  declaration !== undefined &&
								  declaration !== fn?.id
								? "var"
								: "unknown";
			});
			expect(kind).toBe(expected);
		},
	);

	it.each([
		{
			name: "unexported wrapper called in its own module",
			body: 'const config={endpoint:{route:"/_image"}, service:{entrypoint:"astro/service"}}; async function getConfiguredImageService(){return globalThis.astroAsset.imageService} const service = await getConfiguredImageService(); function getImage(options){return service.getURL(options)} export const image = getImage({});',
			expected: true,
		},
		{
			name: "helper called only from an uncalled wrapper's body",
			body: 'const config={endpoint:{route:"/_image"}, service:{entrypoint:"astro/service"}}; async function getConfiguredImageService(){return globalThis.astroAsset.imageService} const service = await getConfiguredImageService(); function coreImage(options){return service.getURL(options)} const getImage = (options) => coreImage(options); export function other(){return 1}',
			expected: false,
		},
		{
			name: "wrapper chain called by runtime code",
			body: 'const config={endpoint:{route:"/_image"}, service:{entrypoint:"astro/service"}}; async function getConfiguredImageService(){return globalThis.astroAsset.imageService} const service = await getConfiguredImageService(); function coreImage(options){return service.getURL(options)} const getImage = (options) => coreImage(options); export const image = getImage({});',
			expected: true,
		},
		{
			name: "runtime call in a declaration that shadows a wrapper name",
			body: 'const config={endpoint:{route:"/_image"}, service:{entrypoint:"astro/service"}}; async function getConfiguredImageService(){return globalThis.astroAsset.imageService} const service = await getConfiguredImageService(); function coreImage(options){return service.getURL(options)} const getImage = (options) => coreImage(options); export async function page(){ const coreImage = await getImage({}); return coreImage; }',
			expected: true,
		},
		{
			name: "unexported wrapper that is never called",
			body: 'const config={endpoint:{route:"/_image"}, service:{entrypoint:"astro/service"}}; async function getConfiguredImageService(){return globalThis.astroAsset.imageService} const service = await getConfiguredImageService(); function getImage(options){return service.getURL(options)} function other(){return 1} export const value = other();',
			expected: false,
		},
		{
			name: "exported wrapper declaration called in its own module",
			body: 'const config={endpoint:{route:"/_image"}, service:{entrypoint:"astro/service"}}; async function getConfiguredImageService(){return globalThis.astroAsset.imageService} const service = await getConfiguredImageService(); export function getImage(options){return service.getURL(options)} export const image = getImage({});',
			expected: true,
		},
	])(
		"classifies same-module image wrapper calls: $name",
		async ({ body, expected }) => {
			const f = await fixture();
			await writeFile(new URL("foo.js", f.server), body);
			expect(
				await hasRuntimeImageCalls(
					f.server,
					[
						{
							entrypoint: "page:foo",
							origin: "project",
							pattern: "/foo",
							isPrerendered: false,
						} as Parameters<
							typeof hasRuntimeImageCalls
						>[1][number],
					],
					new Map(),
				),
			).toBe(expected);
		},
	);

	it.each([
		{
			name: "named import alias",
			body: "import { renderImage as renderAsset } from './assets.mjs'; export function run() { return renderAsset({}); }",
			expected: true,
		},
		{
			name: "parameter shadowing a named import",
			body: "import { renderImage as renderAsset } from './assets.mjs'; export function run(renderAsset) { return renderAsset({}); }",
			expected: false,
		},
		{
			name: "static bracket access on a namespace",
			body: "import * as images from './assets.mjs'; export const image = images['renderImage']({});",
			expected: true,
		},
		{
			name: "dynamic bracket access on a namespace",
			body: "import * as images from './assets.mjs'; const key = 'renderImage'; export const image = images[key]({});",
			expected: false,
		},
		{
			name: "module read only as an asset",
			body: "export const template = new URL('./template.mjs', import.meta.url);",
			expected: false,
		},
		{
			name: "module that is imported",
			body: "import './template.mjs';",
			expected: true,
		},
		{
			name: "getImage from an unrelated package",
			body: "import { getImage } from 'cms-sdk'; export const image = getImage({});",
			expected: false,
		},
		{
			name: "getImage from an unrelated local module",
			body: "import { getImage } from './cms.mjs'; export const image = getImage({});",
			expected: false,
		},
		{
			name: "getImage from astro:assets",
			body: "import { getImage } from 'astro:assets'; export const image = getImage({});",
			expected: true,
		},
		{
			name: "minified getImage alias of the wrapper",
			body: "import { renderImage as getImage$1 } from './assets.mjs'; export const image = getImage$1({});",
			expected: true,
		},
		{
			name: "re-export that shares a local wrapper's name",
			body: "import { lookup } from './assets.mjs'; export const image = lookup({});",
			expected: false,
		},
		{
			name: "named import with a query",
			body: "import { renderImage } from './assets.mjs?variant=ssr'; export const image = renderImage({});",
			expected: true,
		},
		{
			name: "module import with a query and fragment",
			body: "import './template.mjs#top';",
			expected: true,
		},
	])(
		"classifies runtime image calls by binding: $name",
		async ({ body, expected }) => {
			const f = await fixture();
			await writeFile(new URL("foo.js", f.server), body);
			await writeFile(
				new URL("template.mjs", f.server),
				"import { renderImage } from './assets.mjs'; export const image = renderImage({});",
			);
			await writeFile(
				new URL("cms.mjs", f.server),
				"export function getImage(options) { return options; }",
			);
			await writeFile(
				new URL("assets.mjs", f.server),
				`${imageConfig} function getImage(config){return service.getURL(config)} export {getImage as renderImage}; export {getImage as lookup} from "./cms.mjs";`,
			);
			expect(
				await hasRuntimeImageCalls(
					f.server,
					[
						{
							entrypoint: "page:foo",
							origin: "project",
							pattern: "/foo",
							isPrerendered: false,
						} as Parameters<
							typeof hasRuntimeImageCalls
						>[1][number],
					],
					new Map(),
				),
			).toBe(expected);
		},
	);

	it.each<{ name: string; files: Record<string, string> }>([
		{
			name: "a CommonJS file under a commonjs package scope",
			files: {
				"support/package.json": '{"type":"commonjs"}',
				"support/tool.js":
					"if (require.main !== module) return; module.exports = 1;",
			},
		},
		{
			name: "an unreachable file that is not valid ESM",
			files: {
				"support/tool.js": "return; module.exports = 1;",
			},
		},
	])(
		"ignores $name during runtime image discovery",
		async ({ files }) => {
			const f = await fixture();
			for (const [file, contents] of Object.entries(files)) {
				await mkdir(new URL(".", new URL(file, f.server)), {
					recursive: true,
				});
				await writeFile(new URL(file, f.server), contents);
			}
			await writeFile(
				new URL("foo.js", f.server),
				"import * as images from './assets.mjs'; export const image = images.renderImage({});",
			);
			await writeFile(
				new URL("assets.mjs", f.server),
				`${imageConfig} function getImage(config){return service.getURL(config)} export {getImage as renderImage};`,
			);
			await expect(
				hasRuntimeImageCalls(
					f.server,
					[
						{
							entrypoint: "page:foo",
							origin: "project",
							pattern: "/foo",
							isPrerendered: false,
						} as Parameters<
							typeof hasRuntimeImageCalls
						>[1][number],
					],
					new Map(),
				),
			).resolves.toBe(true);
		},
	);

	it("reports the bytes of an artifact whose path holds #", async () => {
		const directory = await mkdtemp(
			join(tmpdir(), "astro-size-report-"),
		);
		directories.push(directory);
		await mkdir(join(directory, "static"));
		await writeFile(join(directory, "static", "a.txt"), "x");
		await mkdir(join(directory, "static#v2"));
		await writeFile(
			join(directory, "static#v2", "b.txt"),
			"yyyy",
		);
		const info = vi.fn();
		await reportArtifactSizes(
			pathToFileURL(`${directory}/`),
			{
				artifacts: {
					client: { id: "client:primary", path: "static#v2" },
					functions: [],
				},
			} as never,
			{ info, warn: () => {} } as never,
		);
		expect(info).toHaveBeenCalledWith(
			expect.stringContaining(
				"static#v2: 4 local bytes in 1 files",
			),
		);
	});

	it("removes the temporary document when the manifest cannot replace its destination", async () => {
		const directory = await mkdtemp(
			join(tmpdir(), "astro-manifest-dir-"),
		);
		directories.push(directory);
		const outDir = pathToFileURL(join(directory, "dist") + "/");
		await mkdir(new URL("client/", outDir), { recursive: true });
		// A non-empty directory cannot be replaced by a file.
		await mkdir(new URL("yandex-cloud.json/", outDir));
		await writeFile(
			new URL("yandex-cloud.json/keep", outDir),
			"",
		);
		await expect(
			writeDeploymentManifest(
				outDir,
				{
					base: "/",
					build: { client: new URL("client/", outDir) },
				} as never,
				{
					deploymentTarget: Options.Targets.ObjectStorageTarget,
					routePlan: {
						routes: [],
						base: "/",
						trailingSlash: "ignore",
					},
					functions: [],
					apiGateway: false,
					recursive404: false,
				},
			),
		).rejects.toThrow();
		expect(
			(await readdir(outDir)).filter((name) =>
				name.endsWith(".tmp"),
			),
		).toEqual([]);
	});

	it("does not report a planned directory where a file already stands", async () => {
		const directory = await mkdtemp(
			join(tmpdir(), "astro-mkdir-file-"),
		);
		directories.push(directory);
		const root = pathToFileURL(directory + "/");
		await writeFile(new URL("assets", root), "file");
		await expect(
			Effect.runPromise(
				FunctionArtifact.applyPreparation({
					mutations: [
						{
							kind: "mkdir",
							root,
							path: new URL("assets/", root),
						},
					],
					plannedOutput: {
						routePlan: {
							routes: [],
							base: "/",
							trailingSlash: "ignore",
						},
						functions: [],
					},
				} as never),
			),
		).rejects.toThrow(/a file is already there/);
	});

	it("rejects removing a server output that a parent link places outside the build output", async () => {
		const f = await fixture();
		const outDir = f.build.config.outDir;
		const elsewhere = await mkdtemp(
			join(tmpdir(), "astro-elsewhere-"),
		);
		directories.push(elsewhere);
		await mkdir(join(elsewhere, "server"));
		await writeFile(
			join(elsewhere, "server", "keep.txt"),
			"keep",
		);
		await symlink(
			elsewhere,
			fileURLToPath(new URL("staging", outDir)),
			"dir",
		);
		const build = {
			...f.build,
			config: {
				...f.build.config,
				build: {
					...f.build.config.build,
					server: new URL("staging/server/", outDir),
				},
			},
		};
		const routePlan = {
			...f.routePlan,
			routes: f.routePlan.routes.filter(
				(route) => route.kind === "prerendered",
			),
		};
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					build,
					routePlan,
					settings,
				),
			),
		).rejects.toThrow(/resolves outside the build output/);
		expect(
			await readFile(
				join(elsewhere, "server", "keep.txt"),
				"utf8",
			),
		).toBe("keep");
	});

	it("replaces a linked deployment manifest instead of writing through it", async () => {
		const directory = await mkdtemp(
			join(tmpdir(), "astro-manifest-link-"),
		);
		directories.push(directory);
		const outside = join(directory, "outside.json");
		await writeFile(outside, "keep");
		const outDir = pathToFileURL(join(directory, "dist") + "/");
		await mkdir(new URL("client/", outDir), { recursive: true });
		await symlink(
			outside,
			fileURLToPath(new URL("yandex-cloud.json", outDir)),
		);
		await writeDeploymentManifest(
			outDir,
			{
				base: "/",
				build: { client: new URL("client/", outDir) },
			} as never,
			{
				deploymentTarget: Options.Targets.ObjectStorageTarget,
				routePlan: {
					routes: [],
					base: "/",
					trailingSlash: "ignore",
				},
				functions: [],
				apiGateway: false,
				recursive404: false,
			},
		);
		expect(await readFile(outside, "utf8")).toBe("keep");
		expect(
			(
				await lstat(new URL("yandex-cloud.json", outDir))
			).isFile(),
		).toBe(true);
	});

	it.each<{
		name: string;
		files: Record<string, string>;
		expected: boolean;
	}>([
		{
			name: "the manifest's empty map beside a nested map of the same name",
			files: {
				"index.js":
					"const a=new Map([]);export const m={serverIslandMap:a};function f(){const a=new Map([['X',()=>import('./x.js')]]);return a}",
			},
			expected: false,
		},
		{
			name: "an island manifest that manualChunks renamed",
			files: {
				"index.js":
					"export const m={serverIslandMappings:()=>import('./chunks/islands-x.js')};",
				"chunks/islands-x.js":
					"var e=new Map([['Card',()=>import('../card.js')]]);export {e as serverIslandMap};",
			},
			expected: true,
		},
		{
			name: "Astro 7.1.6's named serverIslandMap export",
			files: {
				"index.js": "export const m={};",
				"chunks/_virtual_astro_server-island-manifest-x.js":
					"var e=new Map([['Card',()=>import('../card.js')]]);var t=new Map([]);export {e as serverIslandMap,t as serverIslandNameMap};",
			},
			expected: true,
		},
		{
			name: "an inline map in the manifest",
			files: {
				"index.js":
					"export const m={serverIslandMap:new Map([['Card',()=>import('./card.js')]])};",
			},
			expected: true,
		},
		{
			name: "a nested declaration named serverIslandMap",
			files: {
				"index.js":
					"const a=new Map([]);export const m={serverIslandMap:a};function f(){const serverIslandMap=new Map([['X',()=>import('./x.js')]]);return serverIslandMap}",
			},
			expected: false,
		},
		{
			name: "a separate island manifest's default export",
			files: {
				"index.js": "export const m={};",
				"chunks/_virtual_astro_server-island-manifest-x.js":
					"const a=new Map([['Card',()=>import('../card.js')]]);export {a as default};",
			},
			expected: true,
		},
	])(
		"reads island entries from $name",
		async ({ files, expected }) => {
			const f = await fixture();
			for (const [file, contents] of Object.entries(files)) {
				await mkdir(new URL(".", new URL(file, f.server)), {
					recursive: true,
				});
				await writeFile(new URL(file, f.server), contents);
			}
			expect(await hasServerIslandEntries(f.server)).toBe(
				expected,
			);
		},
	);

	it("parses a reachable CommonJS file under a commonjs package scope as CommonJS", async () => {
		const f = await fixture();
		await mkdir(new URL("support/", f.server), {
			recursive: true,
		});
		await writeFile(
			new URL("support/package.json", f.server),
			'{"type":"commonjs"}',
		);
		// Top-level return is valid CommonJS and a syntax error in ESM.
		await writeFile(
			new URL("support/tool.js", f.server),
			"if (require.main !== module) return; module.exports = 1;",
		);
		await writeFile(
			new URL("foo.js", f.server),
			"import tool from './support/tool.js'; export const page = tool;",
		);
		await expect(
			hasRuntimeImageCalls(
				f.server,
				[
					{
						entrypoint: "page:foo",
						origin: "project",
						pattern: "/foo",
						isPrerendered: false,
					} as Parameters<
						typeof hasRuntimeImageCalls
					>[1][number],
				],
				new Map(),
			),
		).resolves.toBe(false);
	});

	it("names a reachable emitted module that does not parse", async () => {
		const f = await fixture();
		await writeFile(
			new URL("foo.js", f.server),
			"export const broken = ;",
		);
		await expect(
			hasRuntimeImageCalls(
				f.server,
				[
					{
						entrypoint: "page:foo",
						origin: "project",
						pattern: "/foo",
						isPrerendered: false,
					} as Parameters<
						typeof hasRuntimeImageCalls
					>[1][number],
				],
				new Map(),
			),
		).rejects.toThrow(/foo\.js/);
	});

	it("keeps npm's cutoff for a fresh pick through the default registry", async () => {
		const resolve = vi
			.spyOn(npmRegistry, "resolve")
			.mockResolvedValue({ version: "1.0.0" });
		const root = new URL("file:///app/");
		await applicationRegistry(root).resolve(
			"leaf",
			"1.0.0",
			undefined,
			true,
		);
		expect(resolve).toHaveBeenCalledWith(
			"leaf",
			"1.0.0",
			root,
			true,
		);
	});

	it.each<{
		name: string;
		index: string;
		page: string;
		files?: Record<string, string>;
		expected: boolean;
	}>([
		{
			name: "renamed manifest bindings",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);const c=new Map([]);export const m={pageMap:b,serverIslandMap:c};",
			page: "import * as images from './assets.mjs'; export const image = images.renderImage({});",
			expected: true,
		},
		{
			name: "middleware-only image call",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b,middleware:()=>import('./mw.js')};",
			page: "export const page = true;",
			expected: true,
		},
		{
			name: "no middleware image call",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "export const page = true;",
			expected: false,
		},
		{
			name: "Astro manifest with a shorthand pageMap",
			index:
				"const a=()=>import('./foo.js');var pageMap=new Map([['page:foo',a]]);var manifest=Object.assign(_manifest,{actions:()=>import('./noop.js'),middleware:()=>import('./mw.js'),pageMap});",
			page: "export const page = true;",
			expected: true,
		},
		{
			name: "same-named loader outside the manifest",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};export const app={actions:()=>import('./mw.js')};",
			page: "export const page = true;",
			expected: false,
		},
		{
			name: "same-named loader in an unrelated module",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "export const page = true;",
			files: {
				"other.js":
					"export const app={actions:()=>import('./mw.js'),middleware:()=>import('./mw.js')};",
			},
			expected: false,
		},
		{
			// Mirrors a manualChunks build that groups the island manifest with its island.
			name: "image call in a selected chunk that also holds a dispatch map",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import { render } from './islands.js'; export const page = render;",
			files: {
				"islands.js":
					"import * as images from './assets.mjs'; const serverIslandMap=new Map([['Island',()=>import('./island.js')]]); export const render = async () => images.renderImage({}); export {serverIslandMap};",
				"island.js":
					"import { render } from './islands.js'; export default render;",
			},
			expected: true,
		},
		{
			name: "pageMap under a template-literal key",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={[`pageMap`]:b};",
			page: "import * as images from './assets.mjs'; export const image = images.renderImage({});",
			expected: true,
		},
		{
			name: "default import of a forwarded image wrapper",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import image from './barrel.mjs'; export const x = image({});",
			files: {
				"barrel.mjs":
					"export {renderImage as default} from './assets.mjs';",
			},
			expected: true,
		},
		{
			// A minifier reuses short names in nested scopes.
			name: "island map name reused by a nested page map",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);const c=new Map([['Island',()=>import('./island.js')]]);export const m={pageMap:b,serverIslandMap:c};function f(){const c=new Map([]);return {pageMap:c}}",
			page: "export const page = true;",
			files: {
				"island.js":
					"import * as images from './assets.mjs'; export const image = images.renderImage({});",
			},
			expected: true,
		},
		{
			name: "default export of a wrapper imported from astro:assets",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import image from './barrel.mjs'; export const x = image({});",
			files: {
				"barrel.mjs":
					"import { getImage } from 'astro:assets'; export default getImage;",
			},
			expected: true,
		},
		{
			name: "arrow wrapper that calls the image service directly",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import { renderImage } from './img.mjs'; export const x = renderImage({});",
			files: {
				"img.mjs": `${imageConfig} export const renderImage = (x) => service.getURL(x);`,
			},
			expected: true,
		},
		{
			name: "wrapper declared before the service wrapper it calls",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import { render } from './img.mjs'; export const x = render({});",
			files: {
				"img.mjs": `${imageConfig} export const render = (x) => image(x); const image = (x) => service.getURL(x);`,
			},
			expected: true,
		},
		{
			name: "page map redeclared before its initializer",
			index:
				"var b;var b=new Map([['page:foo',()=>import('./foo.js')]]);export const m={pageMap:b};",
			page: "import * as images from './assets.mjs'; export const image = images.renderImage({});",
			expected: true,
		},
		{
			name: "page map redeclared after its initializer",
			index:
				"var b=new Map([['page:foo',()=>import('./foo.js')]]);var b;export const m={pageMap:b};",
			page: "import * as images from './assets.mjs'; export const image = images.renderImage({});",
			expected: true,
		},
		{
			name: "island manifest that exports an inline map",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b,serverIslandMap:()=>import('./chunks/_virtual_astro_server-island-manifest-x.js')};",
			page: "export const page = true;",
			files: {
				"chunks/_virtual_astro_server-island-manifest-x.js":
					"export default new Map([['Card',()=>import('../card.js')]]);",
				"card.js":
					"import * as images from './assets.mjs'; export const image = images.renderImage({});",
			},
			expected: true,
		},
		{
			name: "island manifest map redeclared before its initializer",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b,serverIslandMap:()=>import('./chunks/_virtual_astro_server-island-manifest-x.js')};",
			page: "export const page = true;",
			files: {
				"chunks/_virtual_astro_server-island-manifest-x.js":
					"var a;var a=new Map([['Card',()=>import('../card.js')]]);export {a as default};",
				"card.js":
					"import * as images from './assets.mjs'; export const image = images.renderImage({});",
			},
			expected: true,
		},
		{
			name: "island manifest's named serverIslandMap export",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b,serverIslandMap:()=>import('./chunks/_virtual_astro_server-island-manifest-x.js')};",
			page: "export const page = true;",
			files: {
				"chunks/_virtual_astro_server-island-manifest-x.js":
					"var e=new Map([['Card',()=>import('../card.js')]]);var t=new Map([]);export {e as serverIslandMap,t as serverIslandNameMap};",
				"card.js":
					"import * as images from './assets.mjs'; export const image = images.renderImage({});",
			},
			expected: true,
		},
		{
			name: "inline pageMap in the manifest",
			index:
				"export const m={pageMap:new Map([['page:foo',()=>import('./foo.js')]])};",
			page: "import * as images from './assets.mjs'; export const image = images.renderImage({});",
			expected: true,
		},
		{
			name: "default-exported arrow wrapper",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import image from './img.mjs'; export const x = image({});",
			files: {
				"img.mjs": `${imageConfig} export default (x) => service.getURL(x);`,
			},
			expected: true,
		},
		{
			name: "function value whose parameter shadows a wrapper",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import { format } from './img.mjs'; export const x = format(String);",
			files: {
				"img.mjs": `${imageConfig} export const format = (image) => image(1); const image = (x) => service.getURL(x);`,
			},
			expected: false,
		},
		{
			name: "getURL read through a computed variable key",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import { render } from './img.mjs'; export const x = render({});",
			files: {
				"img.mjs": `${imageConfig} const getURL = "other"; export const render = (x) => service[getURL](x);`,
			},
			expected: false,
		},
		{
			name: "getURL on a parameter in the asset module",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import { format } from './img.mjs'; export const x = format({ getURL: () => '' });",
			files: {
				"img.mjs":
					'export const config={endpoint:{route:"/_image"}, service:{entrypoint:"astro/service"}}; export const format = (client) => client.getURL();',
			},
			expected: false,
		},
		{
			name: "getURL on an unrelated client in the asset module",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import { render } from './img.mjs'; export const x = render({});",
			files: {
				"img.mjs":
					'export const config={endpoint:{route:"/_image"}, service:{entrypoint:"astro/service"}}; const client = createClient(); export const render = (x) => client.getURL(x);',
			},
			expected: false,
		},
		{
			name: "minified image service binding",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import { r } from './img.mjs'; export const x = await r({});",
			files: {
				"img.mjs":
					'export const config={endpoint:{route:"/_image"}, service:{entrypoint:"astro/service"}}; async function z(){return globalThis?.astroAsset?.imageService} export const r = async (x) => { const n = await z(); return n.getURL(x); };',
			},
			expected: true,
		},
		{
			name: "image name that two star exports provide from different bindings",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import * as ns from './barrel.mjs'; export const x = ns.renderImage?.({});",
			files: {
				"barrel.mjs":
					"export * from './assets.mjs'; export * from './other.mjs';",
				"other.mjs": "export const renderImage = () => 'other';",
			},
			expected: false,
		},
		{
			name: "image name that two star exports provide from the same binding",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import * as ns from './barrel.mjs'; export const x = ns.renderImage({});",
			files: {
				"barrel.mjs":
					"export * from './assets.mjs'; export * from './again.mjs';",
				"again.mjs": "export * from './assets.mjs';",
			},
			expected: true,
		},
		{
			name: "star export beside a package star export",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import * as ns from './barrel.mjs'; export const x = ns.renderImage({});",
			files: {
				"barrel.mjs":
					"export * from './assets.mjs'; export * from 'some-package';",
			},
			expected: true,
		},
		{
			name: "named function used as a page loader",
			index:
				"function loadFoo(){return import('./foo.js')}const b=new Map([['page:foo',loadFoo]]);export const m={pageMap:b};",
			page: "import * as images from './assets.mjs'; export const image = images.renderImage({});",
			expected: true,
		},
		{
			name: "map referenced as both the island map and a page map",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b,serverIslandMap:()=>import('./chunks/_virtual_astro_server-island-manifest-x.js')};",
			page: "export const page = true;",
			files: {
				"chunks/_virtual_astro_server-island-manifest-x.js":
					"const a=new Map([['Card',()=>import('../card.js')]]);export {a as serverIslandMap};export const other={pageMap:a};",
				"card.js":
					"import * as images from './assets.mjs'; export const image = images.renderImage({});",
			},
			expected: true,
		},
		{
			name: "island manifest renamed by manualChunks",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b,serverIslandMappings:()=>import('./chunks/islands-x.js')};",
			page: "export const page = true;",
			files: {
				"chunks/islands-x.js":
					"var e=new Map([['Card',()=>import('../card.js')]]);export {e as serverIslandMap};",
				"card.js":
					"import * as images from './assets.mjs'; export const image = images.renderImage({});",
			},
			expected: true,
		},
		{
			name: "extensionless module reached by a fixed import",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import { image } from './render'; export const x = image;",
			files: {
				render:
					"import * as images from './assets.mjs'; export const image = images.renderImage({});",
			},
			expected: true,
		},
		{
			name: "percent-encoded import of a chunk",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import { image } from './%70age.mjs'; export const x = image;",
			files: {
				"page.mjs":
					"import * as images from './assets.mjs'; export const image = images.renderImage({});",
			},
			expected: true,
		},
		{
			name: "star exports of one binding through a re-exported import",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import * as ns from './barrel.mjs'; export const x = ns.renderImage({});",
			files: {
				"barrel.mjs":
					"export * from './assets.mjs'; export * from './alias.mjs';",
				"alias.mjs":
					"import { renderImage as r } from './assets.mjs'; export { r as renderImage };",
			},
			expected: true,
		},
		{
			name: "caught import of an undecodable optional module",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "export const optional = await import('./optional%2Fmodule').catch(() => undefined);",
			expected: false,
		},
		{
			name: "image wrapper defined in an extensionless module",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import { renderImage } from './img'; export const x = renderImage({});",
			files: {
				img: `${imageConfig} export function renderImage(x){return service.getURL(x)}`,
			},
			expected: true,
		},
		{
			name: "star exports of a named default function and its own name",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import * as ns from './barrel.mjs'; export const x = ns.renderImage({});",
			files: {
				"img.mjs": `${imageConfig} export default function render(x){return service.getURL(x)} export { render };`,
				"a.mjs":
					"export { default as renderImage } from './img.mjs';",
				"b.mjs":
					"export { render as renderImage } from './img.mjs';",
				"barrel.mjs":
					"export * from './a.mjs'; export * from './b.mjs';",
			},
			expected: true,
		},
		{
			name: "default-exported image wrapper declaration",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import image from './img.mjs'; export const x = image({});",
			files: {
				"img.mjs": `${imageConfig} export default function image(x){return service.getURL(x)}`,
			},
			expected: true,
		},
		{
			name: "anonymous default-exported image wrapper",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import image from './img.mjs'; export const x = image({});",
			files: {
				"img.mjs": `${imageConfig} export default function (x){return service.getURL(x)}`,
			},
			expected: true,
		},
		{
			name: "local image wrapper exported as default by name",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import image from './img.mjs'; export const x = image({});",
			files: {
				"img.mjs": `${imageConfig} function renderImage(x){return service.getURL(x)} export default renderImage;`,
			},
			expected: true,
		},
		{
			// A repeated var names the same binding as the first declaration.
			name: "local wrapper redeclared by a nested var",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: `${imageConfig} function getImage(c){return service.getURL(c)} var render=(x)=>getImage(x); if (false) { var render; } export const y = render({});`,
			expected: true,
		},
		{
			name: "loader in a separately emitted island manifest",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b,serverIslandMap:()=>import('./chunks/_virtual_astro_server-island-manifest-x.js')};",
			page: "export const page = true;",
			files: {
				"chunks/_virtual_astro_server-island-manifest-x.js":
					"const a=new Map([['Card',()=>import('../card.js')]]);export {a as default};",
				"card.js":
					"import * as images from './assets.mjs'; export const image = images.renderImage({});",
			},
			expected: true,
		},
		{
			name: "unselected loader in a selected dispatch chunk",
			index:
				"const a=()=>import('./foo.js');const b=new Map([['page:foo',a]]);export const m={pageMap:b};",
			page: "import './shared.js'; export const page = true;",
			files: {
				"shared.js":
					"const pageMap=new Map([['page:bar',()=>import('./bar.js')]]); export {pageMap};",
				"bar.js":
					"import * as images from './assets.mjs'; export const image = images.renderImage({});",
			},
			expected: false,
		},
	])(
		"finds runtime image calls from manifest roots: $name",
		async ({ index, page, files, expected }) => {
			const f = await fixture();
			for (const [file, contents] of Object.entries(
				files ?? {},
			)) {
				await mkdir(new URL(".", new URL(file, f.server)), {
					recursive: true,
				});
				await writeFile(new URL(file, f.server), contents);
			}
			await writeFile(
				new URL("index.js", f.server),
				`${index}\nfunction h(e,x,p,q){return q}export{h as handler};`,
			);
			await writeFile(new URL("foo.js", f.server), page);
			await writeFile(
				new URL("mw.js", f.server),
				"import * as images from './assets.mjs'; export const onRequest = (context, next) => { context.locals.image = images.renderImage({}); return next(); };",
			);
			await writeFile(
				new URL("assets.mjs", f.server),
				`${imageConfig} function getImage(config){return service.getURL(config)} export {getImage as renderImage};`,
			);
			expect(
				await hasRuntimeImageCalls(
					f.server,
					[
						{
							entrypoint: "page:foo",
							origin: "project",
							pattern: "/foo",
							isPrerendered: false,
						} as Parameters<
							typeof hasRuntimeImageCalls
						>[1][number],
					],
					new Map(),
				),
			).toBe(expected);
		},
	);

	it.each([
		"404#scope.html",
		// Windows reserves "?" in filenames.
		...(process.platform === "win32" ? [] : ["404?scope.html"]),
		"404%20scope.html",
	])("copies the exact raw 404 filename %s", async (name) => {
		const f = await fixture();
		await writeFile(
			pathToFileURL(join(f.directory, "dist/client", name)),
			"<h1>Exact fallback</h1>",
		);
		const routePlan = {
			...f.routePlan,
			routes: f.routePlan.routes.map((route) =>
				route.kind === "prerendered"
					? {
							...route,
							paths: route.paths.map((path) => ({
								...path,
								objectKey: name,
							})),
						}
					: route,
			),
		};
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				routePlan,
				settings,
			),
		);
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		const output = await readdir(
			new URL(".yandex/404/", f.server),
		);
		expect(
			await readFile(
				new URL(`.yandex/404/${output[0]!}`, f.server),
				"utf8",
			),
		).toBe("<h1>Exact fallback</h1>");
	});

	it.each([
		"a#b.js",
		"a%b.js",
		// Windows reserves "?" in filenames.
		...(process.platform === "win32" ? [] : ["a?b.js"]),
	])(
		"preserves emitted filesystem name %s during planning and application",
		async (name) => {
			const f = await fixture();
			await mkdir(new URL("chunks/", f.server));
			const file = pathToFileURL(
				join(f.directory, "dist/function/chunks", name),
			);
			await writeFile(file, "export const value = 42;");
			const before = await snapshot(f.directory);
			const chunksBefore = await snapshot(
				join(f.directory, "dist/function/chunks"),
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
				),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			expect(
				await snapshot(
					join(f.directory, "dist/function/chunks"),
				),
			).toEqual(chunksBefore);
			expect(await readFile(file, "utf8")).toBe(
				"export const value = 42;",
			);
		},
	);

	it.each(["local", "re-export"])(
		"avoids existing wrapper bindings for a %s handler",
		async (kind) => {
			const f = await fixture();
			await writeFile(
				new URL("app.js", f.server),
				"export function h(event, context, previewUrl, policy) {return policy;}",
			);
			await writeFile(
				new URL("index.js", f.server),
				f.index.replace(
					"export { handler };",
					`const URL = 17; const __yandexArtifactURL = 18; export {URL}; const __yandexArtifactHandler = 1; const __yandexArtifactHandler_ = 2; ${kind === "local" ? "export {handler};" : "export {h as handler} from './app.js';"}`,
				),
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const emitted = (await import(
				new URL("index.js", f.server).href
			)) as {
				URL: number;
				handler: (...args: unknown[]) => {
					notFound: unknown[];
					artifactDirectory: URL;
				};
			};
			expect(emitted.URL).toBe(17);
			const policy = emitted.handler({}, {});
			expect(policy.notFound).toHaveLength(1);
			// Node reports the real module path in import.meta.url.
			expect(policy.artifactDirectory.href).toBe(
				pathToFileURL(
					`${await realpath(fileURLToPath(f.server))}/`,
				).href,
			);
		},
	);

	it.each([
		{
			name: "named re-export",
			barrel:
				'export { renderImage as image } from "./assets.mjs";',
			expected: true,
		},
		{
			name: "import then export",
			barrel:
				'import { renderImage as r } from "./assets.mjs"; export { r as image };',
			expected: true,
		},
		{
			name: "star re-export",
			barrel: 'export * from "./inner.mjs";',
			inner:
				'export { renderImage as image } from "./assets.mjs";',
			expected: true,
		},
		{
			name: "two-level barrel",
			barrel: 'export { image } from "./inner.mjs";',
			inner:
				'export { renderImage as image } from "./assets.mjs";',
			expected: true,
		},
		{
			name: "unrelated export",
			barrel: 'export function image() { return "plain"; }',
			expected: false,
		},
		{
			name: "explicit re-export over a star re-export",
			barrel:
				'export * from "./inner.mjs"; export { image } from "./helper.mjs";',
			inner:
				'export { renderImage as image } from "./assets.mjs";',
			expected: false,
		},
		{
			name: "local declaration over a star re-export",
			barrel:
				'export * from "./inner.mjs"; export function image() { return "plain"; }',
			inner:
				'export { renderImage as image } from "./assets.mjs";',
			expected: false,
		},
		{
			name: "local specifier export over a star re-export",
			barrel:
				'export * from "./inner.mjs"; const plain = () => "plain"; export { plain as image };',
			inner:
				'export { renderImage as image } from "./assets.mjs";',
			expected: false,
		},
	])(
		"recognizes Astro image calls through a forwarding module: $name",
		async ({ barrel, inner, expected }) => {
			const f = await fixture();
			await writeFile(
				new URL("foo.js", f.server),
				'import { image as a } from "./barrel.mjs"; export const value = a({});',
			);
			await writeFile(new URL("barrel.mjs", f.server), barrel);
			await writeFile(
				new URL("helper.mjs", f.server),
				'export function image() { return "plain"; }',
			);
			if (inner)
				await writeFile(new URL("inner.mjs", f.server), inner);
			await writeFile(
				new URL("assets.mjs", f.server),
				`${imageConfig} function getImage(config){return service.getURL(config)} export {getImage as renderImage};`,
			);
			expect(
				await hasRuntimeImageCalls(
					f.server,
					[
						{
							entrypoint: "page:foo",
							origin: "project",
							pattern: "/foo",
							isPrerendered: false,
						} as Parameters<
							typeof hasRuntimeImageCalls
						>[1][number],
					],
					new Map(),
				),
			).toBe(expected);
		},
	);

	it.each([
		{
			name: "export function",
			assets: `${imageConfig} export function renderImage(options){return service.getURL(options)}`,
			expected: true,
		},
		{
			name: "export const function value",
			assets: `${imageConfig} function core(options){return service.getURL(options)} export const renderImage = (options) => core(options);`,
			expected: true,
		},
		{
			name: "declaration exported by a specifier",
			assets: `${imageConfig} function getImage(options){return service.getURL(options)} export {getImage as renderImage};`,
			expected: true,
		},
		{
			name: "exported declaration that is not a wrapper",
			assets: `${imageConfig} export function renderImage(){return "plain"}`,
			expected: false,
		},
	])(
		"links an exported image wrapper declaration to its importer: $name",
		async ({ assets, expected }) => {
			const f = await fixture();
			await writeFile(
				new URL("foo.js", f.server),
				"import { renderImage } from './assets.mjs'; export const image = renderImage({});",
			);
			await writeFile(new URL("assets.mjs", f.server), assets);
			expect(
				await hasRuntimeImageCalls(
					f.server,
					[
						{
							entrypoint: "page:foo",
							origin: "project",
							pattern: "/foo",
							isPrerendered: false,
						} as Parameters<
							typeof hasRuntimeImageCalls
						>[1][number],
					],
					new Map(),
				),
			).toBe(expected);
		},
	);

	it.each(["catalog:", "^1"])(
		"keeps a registry child of an opted-in local package on the registry path: %s",
		async (spec) => {
			const f = await fixture();
			const lib = new URL("packages/lib/", f.root);
			await mkdir(lib, { recursive: true });
			await writeFile(
				new URL("package.json", lib),
				JSON.stringify({
					name: "lib",
					version: "1.0.0",
					main: "index.js",
					dependencies: { helper: spec },
				}),
			);
			await writeFile(
				new URL("index.js", lib),
				"module.exports = require('helper');",
			);
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					dependencies: { lib: "link:./packages/lib" },
				}),
			);
			await writeFile(
				new URL("pnpm-workspace.yaml", f.root),
				"catalog:\n  helper: ^1\n",
			);
			await mkdir(new URL("node_modules/helper/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("node_modules/helper/package.json", f.root),
				'{"name":"helper","version":"1.0.0","main":"index.js"}',
			);
			await writeFile(
				new URL("node_modules/helper/index.js", f.root),
				"module.exports = 'helper';",
			);
			await symlink(
				lib,
				new URL("node_modules/lib", f.root),
				"dir",
			);
			await writeFile(
				new URL("index.js", f.server),
				`import "lib";\n${f.index}`,
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{
						...settings,
						dependencyStrategy: "install",
						includeLocal: true,
					},
					{
						resolve: () =>
							Promise.resolve({
								version: "1.0.0",
								resolved: "https://example.test/helper.tgz",
							}),
					},
				),
			);
			const lock = plan.mutations.find(
				(m) =>
					m.kind === "writeFile" &&
					m.path.pathname.endsWith("package-lock.json"),
			);
			if (lock?.kind !== "writeFile")
				throw new Error("Expected lockfile");
			const packages = (
				JSON.parse(lock.contents) as {
					packages: Record<string, { resolved?: string }>;
				}
			).packages;
			expect(packages["node_modules/lib"]?.resolved).toContain(
				".yandex/dependencies/",
			);
			expect(packages["node_modules/helper"]).toMatchObject({
				version: "1.0.0",
				resolved: "https://example.test/helper.tgz",
			});
		},
	);

	it.each([
		{
			spec: "catalog:",
			workspace: "catalog:\n  renderer: ^1.0.0\n",
			accepted: true,
		},
		{
			spec: "catalog:web",
			workspace: "catalogs:\n  web:\n    'renderer': '^1'\n",
			accepted: true,
		},
		{
			spec: "catalog:",
			workspace: "catalog:\n  renderer: link:../renderer\n",
			accepted: false,
		},
		{
			spec: "catalog:",
			workspace: 'catalog: { renderer: "^1.0.0" }\n',
			accepted: true,
		},
		{
			spec: "catalog:web",
			workspace: "catalogs: { web: { renderer: '^1' } }\n",
			accepted: true,
		},
		{
			spec: "catalog:",
			workspace:
				'packages:\n  - \'apps/*\'\ncatalog:\n  # pinned\n  "renderer": "^1.0.0" # registry\n',
			accepted: true,
		},
		{ spec: "catalog:", workspace: undefined, accepted: false },
	])(
		"classifies a pnpm $spec requirement by its catalog entry: $workspace",
		async ({ spec, workspace, accepted }) => {
			const f = await fixture();
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify({
					name: "app",
					dependencies: { renderer: spec },
				}),
			);
			if (workspace)
				await writeFile(
					new URL("pnpm-workspace.yaml", f.root),
					workspace,
				);
			await mkdir(new URL("node_modules/renderer/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("node_modules/renderer/package.json", f.root),
				'{"name":"renderer","version":"1.0.0"}',
			);
			await writeFile(
				new URL("index.js", f.server),
				`import "renderer";\n${f.index}`,
			);
			const result = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{
							...settings,
							dependencyStrategy: "install",
							includeLocal: false,
						},
						{
							resolve: () =>
								Promise.resolve({ version: "1.0.0" }),
						},
					),
				),
			);
			if (!accepted) {
				expect(result._tag).toBe("Left");
				if (result._tag === "Left")
					expect(result.left.message).toMatch(/includeLocal/);
				return;
			}
			if (result._tag === "Left") throw result.left;
			const lock = result.right.mutations.find(
				(m) =>
					m.kind === "writeFile" &&
					m.path.pathname.endsWith("package-lock.json"),
			);
			expect(
				lock?.kind === "writeFile" && JSON.parse(lock.contents),
			).toMatchObject({
				packages: {
					"node_modules/renderer": { version: "1.0.0" },
				},
			});
		},
	);

	it.each([
		{
			provider: { name: "real-fmt", version: "1.2.0" },
			valid: true,
		},
		{
			provider: { name: "real-fmt", version: "2.0.0" },
			valid: false,
		},
		{
			provider: { name: "other-fmt", version: "1.2.0" },
			valid: false,
		},
	])(
		"validates a bundled peer alias against its target: $provider.name@$provider.version",
		({ provider, valid }) => {
			const bytes = gzipSync(
				ustar({
					"package/node_modules/consumer/package.json":
						JSON.stringify({
							name: "consumer",
							version: "1.0.0",
							peerDependencies: { fmt: "npm:real-fmt@^1" },
						}),
					"package/node_modules/fmt/package.json":
						JSON.stringify(provider),
				}),
			);
			if (valid) expect(externalBundledPeers(bytes)).toEqual([]);
			else
				expect(() => externalBundledPeers(bytes)).toThrow(
					/requires fmt@npm:real-fmt@\^1/,
				);
		},
	);

	it.each([
		{ tokens: ["sha512"], accepted: true },
		{ tokens: ["sha1"], accepted: true },
		{ tokens: ["sha256", "sha512"], accepted: true },
		{ tokens: ["sha256", "wrong-sha512"], accepted: false },
		{
			tokens: ["wrong-sha512", "sha512", "sha256"],
			accepted: true,
		},
		{ tokens: ["wrong-sha512"], accepted: false },
	])(
		"checks tarball integrity with npm's strongest algorithm ($tokens)",
		({ tokens, accepted }) => {
			const bytes = gzipSync(
				ustar({
					"package/package.json": JSON.stringify({
						name: "owner",
						version: "1.0.0",
					}),
				}),
			);
			const integrity = tokens
				.map((token) => {
					const wrong = token.startsWith("wrong-");
					const algorithm = wrong ? token.slice(6) : token;
					return `${algorithm}-${createHash(algorithm)
						.update(wrong ? Buffer.from("other") : bytes)
						.digest("base64")}`;
				})
				.join(" ");
			if (accepted)
				expect(externalBundledPeers(bytes, integrity)).toEqual(
					[],
				);
			else
				expect(() =>
					externalBundledPeers(bytes, integrity),
				).toThrow(/Integrity mismatch/);
		},
	);

	it("reads a PAX size record for the following tarball entry", () => {
		const manifest = Buffer.from(
			JSON.stringify({
				name: "child",
				version: "1.0.0",
				peerDependencies: { host: "^1" },
			}),
		);
		const field = `size=${manifest.length}\n`;
		let length = field.length + 2;
		while (`${length} ${field}`.length !== length) length += 1;
		const record = Buffer.from(`${length} ${field}`);
		const tar = Buffer.concat([
			ustarHeader("PaxHeader/package.json", record.length, "x"),
			ustarPadded(record),
			ustarHeader(
				"package/node_modules/child/package.json",
				0,
				"0",
			),
			ustarPadded(manifest),
			Buffer.alloc(1024),
		]);
		expect(externalBundledPeers(gzipSync(tar))).toEqual([
			{
				child: "node_modules/child",
				name: "host",
				range: "^1",
				optional: false,
			},
		]);
	});

	// npm 10.9's tar extracts a contiguous file (type 7) as a regular file.
	it.each(["0", "7"])(
		"reads a bundled manifest stored as tar type %s",
		(type) => {
			const manifest = Buffer.from(
				JSON.stringify({
					name: "child",
					version: "1.0.0",
					peerDependencies: { host: "^1" },
				}),
			);
			const tar = Buffer.concat([
				ustarHeader(
					"package/node_modules/child/package.json",
					manifest.length,
					type,
				),
				ustarPadded(manifest),
				Buffer.alloc(1024),
			]);
			expect(externalBundledPeers(gzipSync(tar))).toEqual([
				{
					child: "node_modules/child",
					name: "host",
					range: "^1",
					optional: false,
				},
			]);
		},
	);

	it.each([
		{ kind: "file", ok: true },
		{ kind: "directory", ok: false },
	])(
		"accepts only a regular entrypoint file ($kind)",
		async ({ kind, ok }) => {
			const directory = pathToFileURL(
				(await mkdtemp(join(tmpdir(), "astro-entrypoint-"))) +
					"/",
			);
			directories.push(fileURLToPath(directory));
			if (kind === "file")
				await writeFile(
					new URL("index.js", directory),
					"export {};",
				);
			else await mkdir(new URL("index.js/", directory));
			expect(
				await validateFunctionEntrypoint(directory),
			).toMatchObject({
				ok,
			});
		},
	);

	it.each([
		{ server: "client/", overlaps: true },
		{ server: "", overlaps: true },
		{ server: "client/nested/", overlaps: true },
		{ server: "function/", overlaps: false },
		{ server: "function/", linkedClient: true, overlaps: true },
		{ server: "function/", throughServer: true, overlaps: true },
		{
			server: "function/",
			revisitedLink: true,
			overlaps: false,
		},
		{ server: "function/", dotDotLink: true, overlaps: true },
		{
			server: "function/",
			clientFileLink: true,
			overlaps: true,
		},
		{
			server: "function/",
			linkedDirectoryFileLink: true,
			overlaps: true,
		},
		{
			server: "function/",
			linkedDirectoryCycle: true,
			overlaps: false,
		},
		// Permission bits do not restrict root or Windows.
		...(process.platform === "win32" || process.getuid?.() === 0
			? []
			: [
					{
						server: "function/",
						unreadableClientDirectory: true,
						overlaps: true,
						error: /could not be scanned/,
					},
				]),
		// "\\" is an ordinary filename character outside Windows.
		...(process.platform === "win32"
			? []
			: [
					{
						server: "function/",
						backslashLink: true,
						overlaps: true,
					},
				]),
	])(
		"guards server output removal against the client output ($server, linked client: $linkedClient, through server: $throughServer)",
		async ({
			server,
			overlaps,
			linkedClient,
			throughServer,
			revisitedLink,
			dotDotLink,
			backslashLink,
			clientFileLink,
			linkedDirectoryFileLink,
			linkedDirectoryCycle,
			unreadableClientDirectory,
			error,
		}) => {
			const f = await fixture();
			let client = f.build.config.build.client;
			const locked = new URL(
				"client/locked/",
				f.build.config.outDir,
			);
			if (unreadableClientDirectory) {
				// A readable client file depends on the server output, and a sibling
				// directory cannot be listed.
				const outDir = f.build.config.outDir;
				await writeFile(
					new URL("function/logo.svg", outDir),
					"<svg/>",
				);
				await symlink(
					"../function/logo.svg",
					fileURLToPath(new URL("client/logo.svg", outDir)),
					"file",
				);
				await mkdir(locked);
			}
			if (linkedDirectoryFileLink || linkedDirectoryCycle) {
				// dist/client/images -> dist/shared, outside both outputs.
				const outDir = f.build.config.outDir;
				await mkdir(new URL("shared/", outDir));
				await symlink(
					"../shared",
					fileURLToPath(new URL("client/images", outDir)),
					"dir",
				);
				if (linkedDirectoryFileLink) {
					// A file reached only through the linked directory enters the server.
					await writeFile(
						new URL("function/logo.svg", outDir),
						"<svg/>",
					);
					await symlink(
						"../function/logo.svg",
						fileURLToPath(new URL("shared/logo.svg", outDir)),
						"file",
					);
				} else
					// The linked directory links back to the client output.
					await symlink(
						"../client",
						fileURLToPath(new URL("shared/back", outDir)),
						"dir",
					);
			}
			if (clientFileLink) {
				// A client file links to a file in the server output.
				const outDir = f.build.config.outDir;
				await mkdir(new URL("client/images/", outDir), {
					recursive: true,
				});
				await writeFile(
					new URL("function/logo.svg", outDir),
					"<svg/>",
				);
				await symlink(
					"../../function/logo.svg",
					fileURLToPath(
						new URL("client/images/logo.svg", outDir),
					),
					"file",
				);
			}
			if (backslashLink) {
				// dist/linked-client -> "pivot\\name"; that link enters the server.
				const outDir = f.build.config.outDir;
				const assets = new URL("assets/", f.root);
				await mkdir(new URL("site/", assets), {
					recursive: true,
				});
				await symlink(
					fileURLToPath(assets),
					fileURLToPath(new URL("function/bridge", outDir)),
					"dir",
				);
				await symlink(
					"function/bridge/site",
					join(fileURLToPath(outDir), "pivot\\name"),
					"dir",
				);
				await symlink(
					"pivot\\name",
					fileURLToPath(new URL("linked-client", outDir)),
					"dir",
				);
				client = new URL("linked-client/", outDir);
			}
			if (dotDotLink) {
				// dist/linked-client -> pivot/../site; dist/pivot -> function/bridge/deep;
				// dist/function/bridge -> assets. Only the bridge lies in the server.
				const outDir = f.build.config.outDir;
				const assets = new URL("assets/", f.root);
				await mkdir(new URL("deep/", assets), {
					recursive: true,
				});
				await mkdir(new URL("site/", assets), {
					recursive: true,
				});
				await symlink(
					fileURLToPath(assets),
					fileURLToPath(new URL("function/bridge", outDir)),
					"dir",
				);
				await symlink(
					"function/bridge/deep",
					fileURLToPath(new URL("pivot", outDir)),
					"dir",
				);
				await symlink(
					"pivot/../site",
					fileURLToPath(new URL("linked-client", outDir)),
					"dir",
				);
				client = new URL("linked-client/", outDir);
			}
			if (revisitedLink) {
				// The client lookup passes through dist/client twice without a loop.
				const outDir = f.build.config.outDir;
				const assets = new URL("assets/", f.root);
				await mkdir(new URL("site/", assets), {
					recursive: true,
				});
				await rm(new URL("client", outDir), {
					recursive: true,
					force: true,
				});
				await symlink(
					fileURLToPath(assets),
					fileURLToPath(new URL("client", outDir)),
					"dir",
				);
				await symlink(
					fileURLToPath(new URL("client/site", outDir)),
					fileURLToPath(new URL("redirect", assets)),
					"dir",
				);
				client = new URL("client/redirect/", outDir);
			}
			if (throughServer) {
				// Only an intermediate link lies inside the server output.
				const outDir = f.build.config.outDir;
				await mkdir(new URL("outside-site/", outDir));
				await symlink(
					fileURLToPath(new URL("outside-site", outDir)),
					fileURLToPath(new URL("function/site-link", outDir)),
					"dir",
				);
				client = new URL("linked-client/", outDir);
				await symlink(
					fileURLToPath(new URL("function/site-link", outDir)),
					fileURLToPath(new URL("linked-client", outDir)),
					"dir",
				);
			}
			if (linkedClient) {
				// The configured paths look like siblings, but the client resolves inside the server.
				await mkdir(
					new URL("function/site/", f.build.config.outDir),
					{
						recursive: true,
					},
				);
				client = new URL(
					"linked-client/",
					f.build.config.outDir,
				);
				await symlink(
					fileURLToPath(
						new URL("function/site", f.build.config.outDir),
					),
					fileURLToPath(
						new URL("linked-client", f.build.config.outDir),
					),
					"dir",
				);
			}
			// The overlap check guards an existing server output; without one there
			// is nothing to remove.
			const serverOutput = new URL(
				server,
				f.build.config.outDir,
			);
			if (!(await lstat(serverOutput).catch(() => undefined)))
				await mkdir(serverOutput, { recursive: true });
			const build = {
				...f.build,
				config: {
					...f.build.config,
					build: {
						...f.build.config.build,
						client,
						server: new URL(server, f.build.config.outDir),
					},
				},
			};
			const routePlan = {
				...f.routePlan,
				routes: f.routePlan.routes.filter(
					(route) => route.kind === "prerendered",
				),
			};
			const before = await snapshot(f.directory);
			if (unreadableClientDirectory) await chmod(locked, 0);
			try {
				const planning = Effect.runPromise(
					FunctionArtifact.planPreparation(
						build,
						routePlan,
						settings,
					),
				);
				if (overlaps)
					await expect(planning).rejects.toThrow(
						error ?? /overlaps the client output/,
					);
				else
					// Planning removes the location it checked: the real parent and the
					// server output's own name.
					expect((await planning).mutations).toEqual([
						{
							kind: "removeDirectory",
							path: pathToFileURL(
								join(
									await realpath(
										dirname(
											fileURLToPath(build.config.build.server),
										),
									),
									basename(
										fileURLToPath(build.config.build.server),
									),
								),
							),
						},
					]);
			} finally {
				// Restore access so the snapshot and cleanup can read the fixture.
				if (unreadableClientDirectory)
					await chmod(locked, 0o755);
			}
			expect(await snapshot(f.directory)).toEqual(before);
		},
	);

	it.each([
		{
			name: "inline function declaration",
			replace: (index: string) =>
				index
					.replace(
						"function handler(",
						"export function handler(",
					)
					.replace("export { handler };", ""),
		},
		{
			name: "inline variable declaration",
			replace: (index: string) =>
				index
					.replace(
						"function handler(event, context, previewUrl, policy) { return policy; }",
						"export const handler = (event, context, previewUrl, policy) => policy, kept = 1;",
					)
					.replace("export { handler };", ""),
			kept: true,
		},
		{
			name: "destructured declaration with a default",
			replace: (index: string) =>
				index
					.replace(
						"function handler(event, context, previewUrl, policy) { return policy; }",
						"export const { handler = Object.assign((event, context, previewUrl, policy) => policy, {}), kept = 1 } = {};",
					)
					.replace("export { handler };", ""),
			kept: true,
		},
		{
			name: "binding named like the generated wrapper",
			replace: (index: string) =>
				index.replace(
					"export { handler };",
					"const __yandexArtifactHandler = handler; export { __yandexArtifactHandler as handler };",
				),
		},
		{
			name: "binding next to a string spelling the wrapper marker",
			replace: (index: string) =>
				index.replace(
					"export { handler };",
					'export const kept = "/* @astro-yandex-cloud/adapter: 404 policy wrapper */".length - 52; export { handler };',
				),
			kept: true,
		},
	])(
		"wraps a handler exported as an $name",
		async ({ replace, ...row }) => {
			const f = await fixture();
			await writeFile(
				new URL("index.js", f.server),
				replace(f.index),
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			// Node, not the test loader, decides whether the exports are valid.
			const { stdout } = await promisify(execFile)(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`const m = await import(${JSON.stringify(new URL("index.js", f.server).href)});
console.log(JSON.stringify({ notFound: m.handler({ httpMethod: "GET", url: "/" }, {}, "/preview").notFound.length, kept: m.kept ?? null }));`,
				],
			);
			expect(JSON.parse(stdout)).toEqual({
				notFound: 1,
				kept: "kept" in row ? 1 : null,
			});
			// A prepared entrypoint is recognized by its marker, not a name.
			await expect(
				Effect.runPromise(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						settings,
					),
				),
			).rejects.toThrow(/already wrapped/);
		},
	);

	it.each([
		{
			name: "inline function declaration",
			replace: (index: string) =>
				index
					.replace(
						"function handler(",
						"export function handler(",
					)
					.replace("export { handler };", ""),
		},
		{
			name: "function declaration exported by name",
			replace: (index: string) => index,
		},
	])(
		"keeps a wrapped $name initialized during cyclic module evaluation",
		async ({ replace }) => {
			const f = await fixture();
			// check.js evaluates first and reads the handler before index.js runs.
			await writeFile(
				new URL("check.js", f.server),
				"import { handler } from './index.js';\nglobalThis.handlerType = typeof handler;\n",
			);
			await writeFile(
				new URL("index.js", f.server),
				`import './check.js';\n${replace(f.index)}`,
			);
			const observe = (expression: string) =>
				promisify(execFile)(process.execPath, [
					"--input-type=module",
					"-e",
					`const m = await import(${JSON.stringify(new URL("index.js", f.server).href)});
console.log(JSON.stringify({ type: globalThis.handlerType, ${expression} }));`,
				]);
			expect(JSON.parse((await observe("")).stdout)).toEqual({
				type: "function",
			});
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const { stdout } = await observe(
				"notFound: m.handler({}, {}).notFound.length",
			);
			expect(JSON.parse(stdout)).toEqual({
				type: "function",
				notFound: 1,
			});
		},
	);

	it.each([
		"event",
		"context",
		"previewUrl",
		// Escaped spellings decode to the generated wrapper names.
		"__yandexArtifactArg\\u0075ments",
		"__yandexArtifact\\u0055RL",
	])(
		"invokes a handler whose local binding is named %s",
		async (name) => {
			const f = await fixture();
			await writeFile(
				new URL("index.js", f.server),
				f.index.replace(
					"export { handler };",
					`const ${name} = handler; export { ${name} as handler };`,
				),
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const emitted = (await import(
				new URL("index.js", f.server).href
			)) as {
				handler: (...args: unknown[]) => {
					notFound: unknown[];
					artifactDirectory: URL;
				};
			};
			const policy = emitted.handler(
				{ httpMethod: "GET", url: "/" },
				{ requestId: "1" },
				"/preview",
			);
			expect(policy.notFound).toHaveLength(1);
			// Node reports the real module path in import.meta.url.
			expect(policy.artifactDirectory.href).toBe(
				pathToFileURL(
					`${await realpath(fileURLToPath(f.server))}/`,
				).href,
			);
		},
	);

	it.each(["bundle", "install"] as const)(
		"keeps the emitted package imports map with the %s strategy",
		async (dependencyStrategy) => {
			const f = await fixture();
			await writeFile(
				new URL("package.json", f.server),
				'{"type":"module","imports":{"#helper":"./helper.js"}}',
			);
			await writeFile(
				new URL("helper.js", f.server),
				'export const helped = "yes";\n',
			);
			await writeFile(
				new URL("index.js", f.server),
				`import { helped } from "#helper";\nexport { helped };\n${f.index}`,
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy },
					{ resolve: () => Promise.reject(new Error("unused")) },
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const { stdout } = await promisify(execFile)(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`const m = await import(${JSON.stringify(new URL("index.js", f.server).href)}); console.log(m.helped);`,
				],
			);
			expect(stdout.trim()).toBe("yes");
		},
	);

	it.each(["npm:", "NPM:", "Npm:"])(
		"reads %s as a registry alias like npm",
		(prefix) => {
			expect(
				parseRegistryRequirement("fmt", `${prefix}real-fmt@^1`),
			).toEqual({ name: "real-fmt", requirement: "^1" });
			expect(
				parseRuntimeRequirement("fmt", `${prefix}real-fmt@^1`),
			).toMatchObject({
				name: "real-fmt",
				requirement: "^1",
				local: false,
			});
		},
	);

	it.each([
		{ target: '"helper"', key: "#helper", specifier: "#helper" },
		{
			target:
				'{"node":{"import":"helper"},"default":"./missing.js"}',
			key: "#helper",
			specifier: "#helper",
		},
		{
			target:
				'{"module-sync":"helper","default":"./fallback.js"}',
			key: "#helper",
			specifier: "#helper",
		},
		// Node blocks a matched null target, so nothing is loaded.
		{
			target: '{"node":null,"default":"helper"}',
			key: "#helper",
			specifier: "#helper",
			blocked: true,
		},
	] as const)(
		"plans the package an emitted imports map targets: $key -> $target",
		async ({ target, key, specifier, ...row }) => {
			const f = await fixture();
			await writeFile(
				new URL("package.json", f.server),
				`{"type":"module","imports":{${JSON.stringify(key)}:${target}}}`,
			);
			await mkdir(new URL("node_modules/helper/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("node_modules/helper/package.json", f.root),
				'{"name":"helper","version":"1.2.3","type":"module"}',
			);
			await writeFile(
				new URL("node_modules/helper/index.js", f.root),
				"export const helped = true;\n",
			);
			await writeFile(
				new URL("index.js", f.server),
				`import ${JSON.stringify(specifier)};\n${f.index}`,
			);
			const plan = (dependencyStrategy: "bundle" | "install") =>
				Effect.runPromise(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{ ...settings, dependencyStrategy },
						{
							resolve: () =>
								Promise.resolve({ version: "1.2.3" }),
						},
					),
				);
			const installed = await plan("install");
			const lock = installed.mutations.find(
				(m) =>
					m.kind === "writeFile" &&
					m.path.pathname.endsWith("package-lock.json"),
			);
			if (lock?.kind !== "writeFile")
				throw new Error(
					"Expected install planning to write a lockfile",
				);
			const packages = (
				JSON.parse(lock.contents) as {
					packages: Record<string, { version?: string }>;
				}
			).packages;
			if ("blocked" in row) {
				expect(packages).not.toHaveProperty(
					"node_modules/helper",
				);
				// The generated package.json keeps the null target, so Node still
				// blocks the import instead of reaching the default target.
				const manifest = installed.mutations.find(
					(m) =>
						m.kind === "writeFile" &&
						m.path.pathname.endsWith("/package.json"),
				);
				expect(
					manifest?.kind === "writeFile" &&
						(
							JSON.parse(manifest.contents) as {
								imports?: unknown;
							}
						).imports,
				).toEqual({ [key]: JSON.parse(target) as unknown });
				await expect(plan("bundle")).resolves.toBeDefined();
				return;
			}
			expect(packages["node_modules/helper"]).toMatchObject({
				version: "1.2.3",
			});
			await expect(plan("bundle")).rejects.toThrow(/helper/);
		},
	);

	it("keeps traced paths on another Windows drive", async () => {
		const { win32 } = await import("node:path");
		const url = await import("node:url");
		const fs = await import("node:fs/promises");
		// nft makes paths relative to its base, and on Windows path.relative
		// returns a path on another drive unchanged.
		const traced = win32.relative(
			"C:\\",
			"D:\\work\\linked\\index.js",
		);
		const tracer =
			"../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Trace.ts";
		// Mock the copy that the adapter package resolves.
		const nft = createRequire(
			new URL(tracer, import.meta.url),
		).resolve("@vercel/nft");
		vi.resetModules();
		vi.doMock("node:path", () => ({ ...win32, default: win32 }));
		vi.doMock("node:url", () => ({
			...url,
			fileURLToPath: (path: URL) =>
				url.fileURLToPath(path, { windows: true }),
		}));
		vi.doMock("node:fs/promises", () => ({
			...fs,
			realpath: () =>
				Promise.reject(
					Object.assign(new Error("missing"), {
						code: "ENOENT",
					}),
				),
		}));
		vi.doMock(nft, () => ({
			resolve: vi.fn(),
			nodeFileTrace: () =>
				Promise.resolve({
					fileList: new Set(["build\\server\\index.js", traced]),
					reasons: new Map([
						[
							traced,
							{
								type: ["dependency"],
								parents: new Set(["build\\server\\index.js"]),
							},
						],
					]),
				}),
		}));
		try {
			const { traceRuntimeDependencies: traceOnWindows } =
				(await import(tracer)) as {
					traceRuntimeDependencies: typeof traceRuntimeDependencies;
				};
			const trace = await traceOnWindows(
				[{ path: "index.js", contents: "export {};" }],
				new URL("file:///C:/build/server/"),
			);
			expect([...trace.files]).toEqual([
				"D:\\work\\linked\\index.js",
			]);
			expect(
				trace.parents.get("D:\\work\\linked\\index.js"),
			).toEqual(["C:\\build\\server\\index.js"]);
		} finally {
			for (const module of [
				"node:path",
				"node:url",
				"node:fs/promises",
				nft,
			])
				vi.doUnmock(module);
			vi.resetModules();
		}
	});

	it("keeps sibling module edges while naming an imports-map binding", async () => {
		const f = await fixture();
		await writeFile(
			new URL("package.json", f.server),
			'{"type":"module","imports":{"#helper":"helper"}}',
		);
		for (const name of ["helper", "example"]) {
			await mkdir(new URL(`node_modules/${name}/`, f.root), {
				recursive: true,
			});
			await writeFile(
				new URL(`node_modules/${name}/package.json`, f.root),
				`{"name":"${name}","version":"1.0.0","type":"module"}`,
			);
			await writeFile(
				new URL(`node_modules/${name}/index.js`, f.root),
				"export {};\n",
			);
		}
		await writeFile(
			new URL("runtime-helper.js", f.server),
			'import "example";\n',
		);
		await writeFile(
			new URL("index.js", f.server),
			`import "#helper";\nimport "./runtime-helper.js";\n${f.index}`,
		);
		// runtime-helper.js is reached only through the edge from index.js.
		const trace = await traceRuntimeDependencies(
			[
				{
					path: "index.js",
					from: new URL("index.js", f.server),
				},
				{
					path: "package.json",
					from: new URL("package.json", f.server),
				},
			],
			f.server,
		);
		expect([...trace.packages].sort()).toEqual([
			"example",
			"helper",
		]);
	});

	it("keeps the linked binding an emitted imports map selects", async () => {
		const f = await fixture();
		await writeFile(
			new URL("package.json", f.root),
			JSON.stringify({
				name: "app",
				dependencies: { "helper-alias": "npm:real-helper@^1" },
			}),
		);
		await writeFile(
			new URL("package.json", f.server),
			'{"type":"module","imports":{"#helper":"helper-alias"}}',
		);
		// pnpm links the alias name to the real package's store directory.
		const store = new URL(
			"node_modules/.pnpm/real-helper@1.0.0/node_modules/real-helper/",
			f.root,
		);
		await mkdir(store, { recursive: true });
		await writeFile(
			new URL("package.json", store),
			'{"name":"real-helper","version":"1.0.0","type":"module"}',
		);
		await writeFile(
			new URL("index.js", store),
			"export const helped = true;\n",
		);
		await symlink(
			store,
			new URL("node_modules/helper-alias", f.root),
			"dir",
		);
		await writeFile(
			new URL("index.js", f.server),
			`import "#helper";\n${f.index}`,
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{
					resolve: () =>
						Promise.resolve({
							version: "1.0.0",
							name: "real-helper",
						}),
				},
			),
		);
		const manifest = plan.mutations.find(
			(m) =>
				m.kind === "writeFile" &&
				m.path.pathname.endsWith("/package.json"),
		);
		if (manifest?.kind !== "writeFile")
			throw new Error("Expected a generated package.json");
		expect(JSON.parse(manifest.contents)).toMatchObject({
			dependencies: { "helper-alias": "npm:real-helper@1.0.0" },
		});
	});

	it("reads an emitted package.json that starts with a byte order mark", async () => {
		const f = await fixture();
		await writeFile(
			new URL("package.json", f.server),
			'\uFEFF{"type":"module","imports":{"#helper":"./helper.js"}}',
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				settings,
			),
		);
		const manifest = plan.mutations.find(
			(m) =>
				m.kind === "writeFile" &&
				m.path.pathname.endsWith("/package.json"),
		);
		if (manifest?.kind !== "writeFile")
			throw new Error("Expected a generated package.json");
		expect(JSON.parse(manifest.contents)).toMatchObject({
			imports: { "#helper": "./helper.js" },
		});
	});

	it.each(
		(["bundle", "install"] as const).flatMap(
			(dependencyStrategy) =>
				(["#helper", "server-app/helper"] as const).map(
					(specifier) => ({
						dependencyStrategy,
						specifier,
					}),
				),
		),
	)(
		"keeps the package self-reference an emitted module uses: $specifier ($dependencyStrategy)",
		async ({ dependencyStrategy, specifier }) => {
			const f = await fixture();
			await writeFile(
				new URL("package.json", f.server),
				JSON.stringify({
					type: "module",
					name: "server-app",
					exports: { "./helper": "./helper.js" },
					imports: { "#helper": "server-app/helper" },
				}),
			);
			await writeFile(
				new URL("helper.js", f.server),
				"export const helped = true;\n",
			);
			await writeFile(
				new URL("index.js", f.server),
				`export { helped } from ${JSON.stringify(specifier)};\n${f.index}`,
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy },
					{ resolve: () => Promise.reject(new Error("unused")) },
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const { stdout } = await promisify(execFile)(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`const m = await import(${JSON.stringify(new URL("index.js", f.server).href)});
console.log(JSON.stringify(m.helped));`,
				],
			);
			expect(JSON.parse(stdout)).toBe(true);
		},
	);

	it("keeps an external binding whose package links into the server output", async () => {
		const f = await fixture();
		const vendored = new URL("vendor/ext/", f.server);
		await mkdir(vendored, { recursive: true });
		await writeFile(
			new URL("package.json", vendored),
			'{"name":"ext","version":"1.0.0","type":"module","main":"index.js"}',
		);
		await writeFile(
			new URL("index.js", vendored),
			"export {};\n",
		);
		await mkdir(new URL("node_modules/", f.root), {
			recursive: true,
		});
		await symlink(
			fileURLToPath(vendored),
			new URL("node_modules/ext", f.root),
			"dir",
		);
		await writeFile(
			new URL("index.js", f.server),
			`import "ext";\n${f.index}`,
		);
		const trace = await traceRuntimeDependencies(
			[
				{
					path: "index.js",
					from: new URL("index.js", f.server),
				},
			],
			f.server,
		);
		expect([...trace.packages]).toEqual(["ext"]);
	});

	it.each([
		{
			case: "bundled Sharp serving the image endpoint",
			strategy: "bundle" as const,
			entrypoint: "astro/assets/services/sharp",
			pattern: "/docs/_image",
			expected: "/docs/_image",
		},
		{
			case: "installed Sharp",
			strategy: "install" as const,
			entrypoint: "astro/assets/services/sharp",
			pattern: "/_image",
			expected: undefined,
		},
		{
			case: "another image service",
			strategy: "bundle" as const,
			entrypoint: "astro/assets/services/noop",
			pattern: "/_image",
			expected: undefined,
		},
		{
			case: "the Actions endpoint alone",
			strategy: "bundle" as const,
			entrypoint: "astro/assets/services/sharp",
			pattern: "/_actions/[...path]",
			expected: undefined,
		},
	])(
		"finds the image endpoint a bundle serves with Sharp: $case",
		({ strategy, entrypoint, pattern, expected }) => {
			expect(
				bundledSharpImageEndpoint(
					strategy,
					{
						image: { service: { entrypoint, config: {} } },
					} as never,
					{
						base: "/",
						trailingSlash: "ignore",
						routes: [
							{
								kind: "on-demand",
								routeKind: "endpoint",
								pattern,
								priority: 0,
								patternRegex: "^$",
								origin: "internal",
								artifactId: "function:shared" as never,
							},
						],
					},
				),
			).toBe(expected);
		},
	);

	it("finds no Sharp image endpoint for a configuration without an image service", () => {
		expect(
			bundledSharpImageEndpoint(
				"bundle",
				{ image: {} },
				{
					base: "/",
					trailingSlash: "ignore",
					routes: [
						{
							kind: "on-demand",
							routeKind: "endpoint",
							pattern: "/_image",
							priority: 0,
							patternRegex: "^$",
							origin: "internal",
							artifactId: "function:shared" as never,
						},
					],
				},
			),
		).toBeUndefined();
	});

	it.each([
		{ base: "/", pattern: "/404", expected: true },
		{ base: "/", pattern: "/blog/404/", expected: true },
		{ base: "/docs", pattern: "/docs/404", expected: true },
		{ base: "/404", pattern: "/404/404", expected: true },
		// The index page of a base ending in `/404` is not a 404 page.
		{ base: "/404", pattern: "/404", expected: false },
		{ base: "/404", pattern: "/404/", expected: false },
		{ base: "/docs", pattern: "/docs/about", expected: false },
	])(
		"classifies $pattern below the base $base as a 404 route: $expected",
		({ base, pattern, expected }) => {
			expect(isNotFoundRoute(base, pattern)).toBe(expected);
		},
	);

	it("removes a linked server output as the link and keeps its target", async () => {
		const f = await fixture();
		const outDir = f.build.config.outDir;
		const target = new URL("server-target/", outDir);
		await mkdir(target, { recursive: true });
		await writeFile(
			new URL("entry.mjs", target),
			"export {};\n",
		);
		const server = new URL("linked-server/", outDir);
		await symlink(
			fileURLToPath(target),
			fileURLToPath(new URL("linked-server", outDir)),
			"dir",
		);
		const build = {
			...f.build,
			config: {
				...f.build.config,
				build: { ...f.build.config.build, server },
			},
		};
		const routePlan = {
			...f.routePlan,
			routes: f.routePlan.routes.filter(
				(route) => route.kind === "prerendered",
			),
		};
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				build,
				routePlan,
				settings,
			),
		);
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		await expect(
			lstat(new URL("linked-server", outDir)),
		).rejects.toMatchObject({ code: "ENOENT" });
		expect(
			await readFile(new URL("entry.mjs", target), "utf8"),
		).toBe("export {};\n");
	});

	it.skipIf(process.platform === "win32")(
		"removes a server output whose name ends in a backslash and keeps its namesake",
		async () => {
			const f = await fixture();
			const outDir = f.build.config.outDir;
			// On POSIX a backslash is part of the name, not a separator.
			const server = new URL("function%5C/", outDir);
			await mkdir(server, { recursive: true });
			await writeFile(
				new URL("entry.mjs", server),
				"export {};\n",
			);
			const namesake = new URL("function/", outDir);
			await mkdir(namesake, { recursive: true });
			await writeFile(new URL("keep.txt", namesake), "keep");
			const build = {
				...f.build,
				config: {
					...f.build.config,
					build: { ...f.build.config.build, server },
				},
			};
			const routePlan = {
				...f.routePlan,
				routes: f.routePlan.routes.filter(
					(route) => route.kind === "prerendered",
				),
			};
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					build,
					routePlan,
					settings,
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			await expect(lstat(server)).rejects.toMatchObject({
				code: "ENOENT",
			});
			expect(
				await readFile(new URL("keep.txt", namesake), "utf8"),
			).toBe("keep");
		},
	);

	it("keeps a server output that a client directory link's target contains", async () => {
		const f = await fixture();
		const outDir = f.build.config.outDir;
		const server = new URL("shared/function/", outDir);
		await mkdir(server, { recursive: true });
		await writeFile(new URL("logo.svg", server), "<svg/>");
		const client = new URL("client/", outDir);
		await mkdir(client, { recursive: true });
		// client/assets/function/logo.svg reaches the server output.
		await symlink(
			"../shared",
			fileURLToPath(new URL("assets", client)),
			"dir",
		);
		const build = {
			...f.build,
			config: {
				...f.build.config,
				build: { ...f.build.config.build, client, server },
			},
		};
		const routePlan = {
			...f.routePlan,
			routes: f.routePlan.routes.filter(
				(route) => route.kind === "prerendered",
			),
		};
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					build,
					routePlan,
					settings,
				),
			),
		).rejects.toThrow(/overlaps the client output/);
	});

	it("writes the wrapped entrypoint only after every other mutation", async () => {
		const f = await fixture();
		const source = new URL(
			"404.html",
			f.build.config.build.client,
		);
		const page = await readFile(source);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				settings,
			),
		);
		// The wrapper follows every mutation, binary archive writes included.
		const last = plan.mutations.at(-1);
		expect(last?.kind).toBe("writeFile");
		expect(
			last && "path" in last ? last.path.href : undefined,
		).toBe(new URL("index.js", f.server).href);
		// A 404 copy fails, so application stops before the wrapper is written.
		await rm(source);
		await expect(
			Effect.runPromise(FunctionArtifact.applyPreparation(plan)),
		).rejects.toThrow();
		expect(
			await readFile(new URL("index.js", f.server), "utf8"),
		).toBe(f.index);
		await writeFile(source, page);
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
				),
			),
		).resolves.toBeDefined();
	});

	it("replaces a linked output file instead of writing through it", async () => {
		const f = await fixture();
		const outside = new URL("package-lock.json", f.root);
		await writeFile(outside, "application lockfile");
		await symlink(
			fileURLToPath(outside),
			new URL("package-lock.json", f.server),
			"file",
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{ resolve: () => Promise.reject(new Error("unused")) },
			),
		);
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		expect(await readFile(outside, "utf8")).toBe(
			"application lockfile",
		);
		const written = new URL("package-lock.json", f.server);
		expect((await lstat(written)).isSymbolicLink()).toBe(false);
		expect(
			JSON.parse(await readFile(written, "utf8")),
		).toMatchObject({
			lockfileVersion: 3,
		});
	});

	it.each([
		{ name: "outside", target: "../outside", inside: false },
		{ name: "inside", target: "artifact-data", inside: true },
	])(
		"confines 404 writes through a parent linked $name the artifact",
		async ({ target, inside }) => {
			const f = await fixture();
			const linked = new URL(`${target}/`, f.server);
			await mkdir(linked);
			await symlink(target, new URL(".yandex", f.server), "dir");
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
				),
			);
			const applied = Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			if (inside) {
				await applied;
				const pages = await readdir(new URL("404/", linked));
				expect(pages).toHaveLength(1);
				return;
			}
			await expect(applied).rejects.toThrow(
				/outside the Function Artifact/,
			);
			expect(await readdir(linked)).toEqual([]);
		},
	);

	it("wraps a linked entrypoint where Node loads it", async () => {
		const f = await fixture();
		await mkdir(new URL("chunks/", f.server));
		// The target keeps its own relative imports of the emitted pages.
		await writeFile(
			new URL("chunks/entry.js", f.server),
			f.index.replaceAll("'./", "'../") +
				"export const loadPage = () => loadFoo();\n",
		);
		await rm(new URL("index.js", f.server));
		await symlink(
			"chunks/entry.js",
			new URL("index.js", f.server),
			"file",
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				settings,
			),
		);
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		expect(
			(
				await lstat(new URL("index.js", f.server))
			).isSymbolicLink(),
		).toBe(true);
		const { stdout } = await promisify(execFile)(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`import { access } from "node:fs/promises";
const m = await import(${JSON.stringify(new URL("index.js", f.server).href)});
const policy = m.handler({ httpMethod: "GET", url: "/" }, { requestId: "1" }, "/preview");
await access(new URL(policy.notFound[0].file, policy.artifactDirectory));
const page = await m.loadPage();
console.log(JSON.stringify({ directory: policy.artifactDirectory.href, page: Object.keys(page) }));`,
			],
		);
		// Node loads the module from its real path, as import.meta.url reports it.
		expect(JSON.parse(stdout)).toEqual({
			directory: pathToFileURL(
				`${await realpath(fileURLToPath(f.server))}/`,
			).href,
			page: ["asset"],
		});
	});

	it("rejects a policy entrypoint that links outside the server output", async () => {
		const f = await fixture();
		const outside = new URL("entry.js", f.root);
		await writeFile(outside, f.index);
		await rm(new URL("index.js", f.server));
		await symlink(
			fileURLToPath(outside),
			new URL("index.js", f.server),
			"file",
		);
		await expect(
			Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
				),
			),
		).rejects.toThrow(/outside the server output/);
		expect(await readFile(outside, "utf8")).toBe(f.index);
	});

	it("pins nested optional lock entries when the application root is a symlink", async () => {
		const f = await fixture();
		const aliasParent = await mkdtemp(
			join(tmpdir(), "astro-linked-root-"),
		);
		directories.push(aliasParent);
		const alias = join(aliasParent, "app");
		await symlink(f.directory, alias, "dir");
		await mkdir(new URL("node_modules/helper/", f.root), {
			recursive: true,
		});
		const pkg = {
			name: "helper",
			version: "1.0.0",
			optionalDependencies: { platform: "^2" },
		};
		await writeFile(
			new URL("node_modules/helper/package.json", f.root),
			JSON.stringify(pkg),
		);
		await writeFile(
			new URL("package-lock.json", f.root),
			JSON.stringify({
				lockfileVersion: 3,
				packages: {
					"node_modules/helper": pkg,
					"node_modules/helper/node_modules/platform": {
						version: "2.1.0",
						resolved: "https://registry.example/platform.tgz",
						integrity: "sha512-platform",
						optional: true,
					},
				},
			}),
		);
		await writeFile(
			new URL("index.js", f.server),
			"import 'helper';" + f.index,
		);
		const before = await snapshot(f.directory);
		const resolve = vi.fn(() =>
			Promise.reject(
				new Error(
					"Unexpected registry lookup with a committed lock",
				),
			),
		);
		const linked = {
			...f.build,
			config: {
				...f.build.config,
				root: pathToFileURL(alias + "/"),
			},
		};
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				linked,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{ resolve },
			),
		);
		expect(resolve).not.toHaveBeenCalled();
		expect(await snapshot(f.directory)).toEqual(before);
		const lock = plan.mutations.find(
			(m) =>
				m.kind === "writeFile" &&
				m.path.pathname.endsWith("package-lock.json"),
		);
		expect(
			lock?.kind === "writeFile" && JSON.parse(lock.contents),
		).toMatchObject({
			packages: {
				"node_modules/platform": {
					version: "2.1.0",
					resolved: "https://registry.example/platform.tgz",
					integrity: "sha512-platform",
					optional: true,
				},
			},
		});
	});
	it.each([
		{ exported: "h as handler, other", other: true },
		{ exported: "default as handler, other", other: true },
		{ exported: "h as handler", other: false },
	])(
		"links a policy-wrapped handler re-export: $exported",
		async ({ exported, other }) => {
			const f = await fixture();
			await mkdir(new URL("chunks/", f.server));
			await writeFile(
				new URL("chunks/app.js", f.server),
				"export function h(event, context, previewUrl, policy) {return policy;} export default h; export const other = 23;",
			);
			await writeFile(
				new URL("index.js", f.server),
				f.index.replace(
					"export { handler };",
					`const __yandexOriginalHandler = 1; export {${exported}} from './chunks/app.js';`,
				),
			);
			const before = await snapshot(f.directory);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
				),
			);
			expect(await snapshot(f.directory)).toEqual(before);
			const output = await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const artifact = output.functions[0]!;
			const emitted = (await import(
				new URL("index.js", artifact.directory).href
			)) as {
				other?: number;
				handler(
					event: unknown,
					context: unknown,
				): { artifactDirectory: URL; notFound: unknown[] };
			};
			expect(emitted.other).toBe(other ? 23 : undefined);
			const policy = emitted.handler({}, {});
			expect(policy.artifactDirectory.href).toBe(
				pathToFileURL(
					`${await realpath(fileURLToPath(artifact.directory))}/`,
				).href,
			);
			expect(policy.notFound).toHaveLength(1);
		},
	);

	it.each([
		{
			exported: 'handler as "handler"',
			local: true,
			other: false,
		},
		{
			exported: 'h as "handler", other',
			local: false,
			other: true,
		},
		{ exported: '"h" as "handler"', local: false, other: false },
		{
			exported: '"handler", "other"',
			local: false,
			other: true,
		},
	])(
		"wraps a handler exported by a string-literal name: $exported",
		async ({ exported, local, other }) => {
			const f = await fixture();
			await mkdir(new URL("chunks/", f.server));
			await writeFile(
				new URL("chunks/app.js", f.server),
				"export function h(event, context, previewUrl, policy) {return policy;} export { h as handler }; export const other = 23;",
			);
			await writeFile(
				new URL("index.js", f.server),
				f.index.replace(
					"export { handler };",
					`export {${exported}}${local ? "" : " from './chunks/app.js'"};`,
				),
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			// Node, not the test loader, decides whether the exports are valid.
			const { stdout } = await promisify(execFile)(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`const m = await import(${JSON.stringify(new URL("index.js", f.server).href)});
console.log(JSON.stringify({ notFound: m.handler({}, {}).notFound.length, other: m.other ?? null }));`,
				],
			);
			expect(JSON.parse(stdout)).toEqual({
				notFound: 1,
				other: other ? 23 : null,
			});
		},
	);

	it("plans the complete artifact without mutations, then applies handlers, 404 and metadata", async () => {
		const f = await fixture();
		const before = await snapshot(f.directory);
		const routesBefore = JSON.stringify(f.routePlan);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(f.build, f.routePlan, {
				...settings,
			}),
		);
		expect(await snapshot(f.directory)).toEqual(before);
		expect(JSON.stringify(f.routePlan)).toBe(routesBefore);
		expect(plan.plannedOutput.functions).toHaveLength(1);
		for (const artifact of plan.plannedOutput.functions) {
			const writes = plan.mutations.filter(
				(mutation) =>
					mutation.kind === "writeFile" &&
					mutation.path.href ===
						new URL("index.js", artifact.directory).href,
			);
			expect(writes).toHaveLength(1);
		}
		const output = await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		expect(output).toBe(plan.plannedOutput);
		for (const artifact of output.functions) {
			const source = await readFile(
				new URL("index.js", artifact.directory),
				"utf8",
			);
			expect(source).toContain(
				"function __yandexArtifactHandler(",
			);
			expect(source).toContain(".yandex/404/");
			const pages = await readdir(
				new URL(".yandex/404/", artifact.directory),
			);
			expect(pages).toHaveLength(1);
			expect(
				await readFile(
					new URL(
						`.yandex/404/${pages[0]!}`,
						artifact.directory,
					),
					"utf8",
				),
			).toBe("<h1>Missing</h1>");
			expect(
				JSON.parse(
					await readFile(
						new URL("package.json", artifact.directory),
						"utf8",
					),
				),
			).toMatchObject({ type: "module", dependencies: {} });
		}
		expect(
			await readFile(new URL("asset.bin", f.server)),
		).toEqual(Buffer.from([0, 1, 127, 255]));
		expect(
			await readFile(new URL("bar.js", f.server), "utf8"),
		).toContain("export const bar");
	});

	it("plans empty runtime output without deleting it until application", async () => {
		const f = await fixture();
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				{ ...f.routePlan, routes: [] },
				settings,
			),
		);
		expect(plan.plannedOutput.functions).toEqual([]);
		expect(
			await readFile(new URL("index.js", f.server), "utf8"),
		).toBe(f.index);
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		await expect(access(f.server)).rejects.toMatchObject({
			code: "ENOENT",
		});
	});

	it("does not mutate output when dependency validation fails during planning", async () => {
		const f = await fixture();
		await writeFile(
			new URL("unsupported.cjs", f.server),
			"module.exports = {};\n",
		);
		const before = await snapshot(f.directory);
		const outcome = await Effect.runPromise(
			Effect.either(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					settings,
				),
			),
		);
		expect(outcome).toMatchObject({
			_tag: "Left",
			left: { _tag: "UnresolvedDependency" },
		});
		expect(await snapshot(f.directory)).toEqual(before);
	});

	it("does not read a malformed lockfile for a builtins-only install artifact", async () => {
		const f = await fixture();
		await writeFile(
			new URL("package-lock.json", f.root),
			"{ invalid json",
		);
		await writeFile(
			new URL("index.js", f.server),
			`import 'node:path';${f.index}`,
		);
		const before = await snapshot(f.directory);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(f.build, f.routePlan, {
				...settings,
				dependencyStrategy: "install",
			}),
		);
		const lock = plan.mutations.find(
			(file) =>
				file.kind === "writeFile" &&
				file.path.pathname.endsWith("package-lock.json"),
		);
		if (lock?.kind !== "writeFile")
			throw new Error("Expected lockfile");
		expect(
			Object.keys(
				(JSON.parse(lock.contents) as { packages: object })
					.packages,
			),
		).toEqual([""]);
		expect(await snapshot(f.directory)).toEqual(before);
	});

	it.each([true, false])(
		"validates omitted local archive files used at runtime (%s)",
		async (missingRuntimeFile) => {
			const f = await fixture();
			const linked = new URL("packages/linked/", f.root);
			await mkdir(linked, { recursive: true });
			await mkdir(new URL("node_modules/", f.root));
			await symlink(
				linked,
				new URL("node_modules/linked", f.root),
				"dir",
			);
			await writeFile(
				new URL("package.json", linked),
				JSON.stringify({
					name: "linked",
					version: "1.0.0",
					type: "module",
					exports: {
						types: "./internal.d.ts",
						default: "./index.js",
					},
					files: missingRuntimeFile
						? ["index.js"]
						: ["index.js", "helper.js"],
					scripts: { prepare: "exit 2" },
				}),
			);
			await writeFile(
				new URL("index.js", linked),
				'export { default } from "./helper.js";',
			);
			await writeFile(
				new URL("helper.js", linked),
				'export default "local helper";',
			);
			await writeFile(
				new URL("internal.d.ts", linked),
				"export default function run(): string;",
			);
			await writeFile(
				new URL("index.js", f.server),
				`import 'linked';${f.index}`,
			);
			const before = await snapshot(f.directory);
			const planning = Effect.runPromise(
				FunctionArtifact.planPreparation(f.build, f.routePlan, {
					...settings,
					dependencyStrategy: "install",
					includeLocal: true,
				}),
			);
			if (missingRuntimeFile)
				await expect(planning).rejects.toThrow(
					/archive.*omits helper\.js/,
				);
			else
				expect(
					(await planning).plannedOutput.functions,
				).toHaveLength(1);
			expect(await snapshot(f.directory)).toEqual(before);
		},
	);

	it.each([
		{
			name: "packs the entry of a local package",
			files: { "index.cjs": 'module.exports = "entry";' },
			required: "entry",
		},
		{
			name: "rejects an omitted relative require",
			files: {
				"index.cjs": 'module.exports = require("./helper.cjs");',
				"helper.cjs": 'module.exports = "helper";',
			},
			omitted: "helper.cjs",
			required: "helper",
		},
		{
			name: "rejects an omitted ES module import",
			manifest: { exports: "./index.mjs" },
			files: {
				"index.mjs": 'export { default } from "./helper.mjs";',
				"helper.mjs": 'export default "esm";',
			},
			omitted: "helper.mjs",
			required: "esm",
		},
		{
			name: "rejects an omitted export-map target",
			specifier: "linked/feature",
			manifest: {
				exports: {
					".": "./index.cjs",
					"./feature": "./feature.cjs",
				},
			},
			files: {
				"index.cjs": 'module.exports = "entry";',
				"feature.cjs": 'module.exports = "feature";',
			},
			omitted: "feature.cjs",
			required: "feature",
		},
		{
			name: "rejects an omitted asset read through new URL",
			manifest: { exports: "./index.mjs" },
			files: {
				"index.mjs":
					'import {readFileSync} from "node:fs"; export default readFileSync(new URL("payload.txt", import.meta.url), "utf8");',
				"payload.txt": "runtime data",
			},
			omitted: "payload.txt",
			required: "runtime data",
		},
		{
			name: "allows omitting a file the package never loads",
			files: {
				"index.cjs": 'module.exports = "entry";',
				"unused.cjs": 'module.exports = "unused";',
			},
			omitted: "unused.cjs",
			omissionAllowed: true,
			required: "entry",
		},
		{
			name: "rejects a relative import outside the package",
			manifest: { exports: "./index.mjs" },
			files: {
				"index.mjs": 'export { default } from "../shared.mjs";',
			},
			installedFiles: {
				"packages/shared.mjs": 'export default "shared";',
			},
			required: "shared",
			rejection: "outside the package",
		},
		{
			name: "rejects a generated file under the package's node_modules",
			files: {
				"index.cjs":
					'module.exports = require("./node_modules/.generated/settings.cjs");',
				"node_modules/.generated/settings.cjs":
					'module.exports = "generated";',
			},
			required: "generated",
			// npm does not pack node_modules content that is not bundled.
			rejection: "omits node_modules/.generated/settings.cjs",
		},
		{
			name: "rejects a relative import into the server output",
			manifest: { exports: "./index.mjs" },
			files: {
				"index.mjs":
					'export { default } from "../../dist/function/shared.mjs";',
			},
			installedFiles: {
				"dist/function/shared.mjs": 'export default "shared";',
			},
			required: "shared",
			rejection: "outside the package",
		},
		{
			name: "accepts a manifest with a byte order mark",
			manifestBom: true,
			files: { "index.cjs": 'module.exports = "bom";' },
			required: "bom",
		},
		{
			name: "checks the node-addons export Node selects by default",
			manifest: {
				exports: {
					"node-addons": "./native.cjs",
					default: "./fallback.cjs",
				},
			},
			files: {
				"native.cjs": 'module.exports = "native";',
				"fallback.cjs": 'module.exports = "fallback";',
			},
			omitted: "native.cjs",
			required: "native",
		},
		{
			name: "packs the extensionless scope",
			manifest: { type: "module", exports: "./index.mjs" },
			files: {
				"index.mjs": 'export { default } from "./lib/thing";',
				"lib/package.json": '{"type":"commonjs"}',
				"lib/thing": 'module.exports = "commonjs";',
			},
			required: "commonjs",
		},
		{
			name: "rejects an omitted extensionless scope",
			manifest: { type: "module", exports: "./index.mjs" },
			files: {
				"index.mjs": 'export { default } from "./lib/thing";',
				"lib/package.json": '{"type":"commonjs"}',
				"lib/thing": 'module.exports = "commonjs";',
			},
			omitted: "lib/package.json",
			required: "commonjs",
		},
		{
			name: "allows omitting an asset scope",
			manifest: { type: "module", exports: "./index.mjs" },
			files: {
				"index.mjs":
					'import {readFileSync} from "node:fs"; export default readFileSync(new URL("./data/payload", import.meta.url), "utf8");',
				"data/package.json": '{"type":"commonjs"}',
				"data/payload": "runtime data",
			},
			omitted: "data/package.json",
			omissionAllowed: true,
			required: "runtime data",
		},
		{
			name: "allows omitting a required module scope",
			manifest: { type: "module" },
			files: {
				"index.cjs": 'module.exports = require("./lib/thing");',
				"lib/package.json": '{"type":"commonjs"}',
				"lib/thing": 'module.exports = "commonjs";',
			},
			omitted: "lib/package.json",
			omissionAllowed: true,
			required: "commonjs",
			// Later Node versions load this extensionless file as ESM; the
			// Function Artifact runs on nodejs22.
			targetRuntimeLoad: true,
		},
		{
			name: "verifies a nested child package against its own archive",
			manifest: {
				dependencies: { child: "file:./packages/child" },
			},
			files: {
				"index.cjs": 'module.exports = require("child");',
			},
			installedFiles: {
				"packages/linked/packages/child/package.json":
					'{"name":"child","version":"1.0.0"}',
				"packages/linked/packages/child/index.js":
					'module.exports = "child";',
			},
			links: { child: "packages/linked/packages/child/" },
			required: "child",
		},
	])(
		"validates Node archive resolution ($name)",
		async ({
			files,
			specifier: explicitSpecifier,
			manifest,
			omitted,
			omissionAllowed,
			required,
			installedFiles,
			rejection,
			manifestBom,
			links,
			targetRuntimeLoad,
		}) => {
			const f = await fixture();
			const linked = new URL("packages/linked/", f.root);
			await mkdir(linked, { recursive: true });
			for (const [base, entries] of [
				[linked, files],
				[f.root, installedFiles ?? {}],
			] as const) {
				for (const [path, contents] of Object.entries(
					entries as Record<string, string>,
				)) {
					const file = join(fileURLToPath(base), path);
					await mkdir(dirname(file), { recursive: true });
					await writeFile(file, contents);
				}
			}
			await writeFile(
				new URL("package.json", linked),
				(manifestBom ? "\uFEFF" : "") +
					JSON.stringify({
						name: "linked",
						version: "1.0.0",
						type: "commonjs",
						exports: "./index.cjs",
						...manifest,
						files: Object.keys(files).filter(
							(path) => path !== omitted,
						),
					}),
			);
			await mkdir(new URL("node_modules/", f.root), {
				recursive: true,
			});
			await symlink(
				linked,
				new URL("node_modules/linked", f.root),
				"dir",
			);
			for (const [name, target] of Object.entries(
				(links ?? {}) as Record<string, string>,
			))
				await symlink(
					new URL(target, f.root),
					new URL(`node_modules/${name}`, f.root),
					"dir",
				);
			const specifier = explicitSpecifier ?? "linked";
			const assertNodeLoads = async (directory: string) => {
				const loaded: unknown = await createRequire(
					join(directory, "package.json"),
				)(specifier);
				expect(
					loaded &&
						typeof loaded === "object" &&
						"default" in loaded
						? loaded.default
						: loaded,
				).toBe(required);
			};
			await assertNodeLoads(fileURLToPath(f.root));
			await writeFile(
				new URL("index.js", f.server),
				`import ${JSON.stringify(specifier)};${f.index}`,
			);
			const before = await snapshot(f.directory);
			const outcome = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{
							...settings,
							includeLocal: true,
							dependencyStrategy: "install",
						},
					),
				),
			);
			const expectedRejection =
				rejection ??
				(omitted && !omissionAllowed
					? `omits ${omitted}`
					: undefined);
			if (expectedRejection) {
				expect(outcome._tag).toBe("Left");
				if (outcome._tag === "Left")
					expect(String(outcome.left)).toContain(
						expectedRejection,
					);
			} else {
				if (outcome._tag === "Left") throw outcome.left;
				expect(
					outcome.right.plannedOutput.functions,
				).toHaveLength(1);
			}
			expect(await snapshot(f.directory)).toEqual(before);
			if (outcome._tag === "Right") {
				await Effect.runPromise(
					FunctionArtifact.applyPreparation(outcome.right),
				);
				const isolated = await mkdtemp(
					join(tmpdir(), "archive-resolution-"),
				);
				directories.push(isolated);
				await cp(f.server, isolated, { recursive: true });
				await npmCli(
					[
						"ci",
						"--offline",
						"--ignore-scripts",
						"--no-audit",
						"--no-fund",
					],
					{ cwd: isolated },
				);
				if (
					!targetRuntimeLoad ||
					process.versions.node.startsWith("22.")
				)
					await assertNodeLoads(isolated);
			}
		},
	);

	it.each(["ancestor marker", "empty shadow"] as const)(
		"detects local provenance for the installed ancestor package: %s",
		async (mode) => {
			const ancestor = await mkdtemp(
				join(tmpdir(), "ancestor-package-"),
			);
			directories.push(ancestor);
			const f = await fixture(ancestor);
			const leaf = join(ancestor, "node_modules", "leaf");
			await mkdir(leaf, { recursive: true });
			await writeFile(
				join(leaf, "package.json"),
				'{"name":"leaf","version":"1.0.0"}',
			);
			await mkdir(new URL("node_modules/parent/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("node_modules/parent/package.json", f.root),
				'{"name":"parent","version":"1.0.0","dependencies":{"leaf":"^1"}}',
			);
			await writeFile(
				new URL("package.json", f.root),
				JSON.stringify(
					mode === "ancestor marker"
						? {
								dependencies: { leaf: "^1" },
								devDependencies: { leaf: "file:./leaf.tgz" },
							}
						: { dependencies: { leaf: "file:./leaf.tgz" } },
				),
			);
			if (mode === "ancestor marker") {
				await writeFile(
					new URL("node_modules/.modules.yaml", f.root),
					"layoutVersion: 5\n",
				);
				await writeFile(
					join(ancestor, "node_modules", ".package-lock.json"),
					"{}",
				);
			} else {
				await mkdir(new URL("node_modules/leaf/", f.root));
			}
			await writeFile(
				new URL("index.js", f.server),
				`import '${mode === "ancestor marker" ? "leaf" : "parent"}';${f.index}`,
			);
			const resolve = vi.fn((_name: string, version: string) =>
				Promise.resolve({ version }),
			);
			const before = await snapshot(ancestor);
			await expect(
				Effect.runPromise(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{ ...settings, dependencyStrategy: "install" },
						{ resolve },
					),
				),
			).rejects.toThrow(/linked local runtime package "leaf"/);
			expect(
				resolve.mock.calls.map(([name]) => name),
			).not.toContain("leaf");
			expect(await snapshot(ancestor)).toEqual(before);
		},
	);

	it.each([
		"import {createRequire} from 'node:module'; const load = createRequire(import.meta.url); switch(load('example')) {default: const load = 0;}",
		"const asset = import.meta.resolve('example/asset.css');",
	])(
		"rejects a retained runtime package reference in a bundle before writing output: %s",
		async (source) => {
			const f = await fixture();
			await writeFile(
				new URL("index.js", f.server),
				`${source}\n${f.index}`,
			);
			const before = await snapshot(f.directory);
			const outcome = await Effect.runPromise(
				Effect.either(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						settings,
					),
				),
			);
			expect(outcome).toMatchObject({
				_tag: "Left",
				left: { _tag: "UnresolvedDependency" },
			});
			expect(outcome).toHaveProperty(
				"left.message",
				expect.stringContaining("example"),
			);
			expect(await snapshot(f.directory)).toEqual(before);
		},
	);

	it.each([
		"import {createRequire} from 'node:module'; const load = createRequire(import.meta.url); switch(load('example')) {default: const load = 0;}",
		"import value from 'example';",
		"const asset = import.meta.resolve('example/asset.css');",
		"import {createRequire} from 'node:module'; var load = createRequire(import.meta.url); load('example'); var load = createRequire(import.meta.url);",
		"import {createRequire} from 'node:module'; var load; var load = createRequire(import.meta.url); load('example');",
		"const asset = import.meta['resolve']('example/asset.css');",
		"import {createRequire} from 'node:module'; var load = createRequire(import.meta.url); { var load; } load('example');",
		"import {createRequire} from 'node:module'; var load = createRequire(import.meta.url); var load; load('example');",
		"import {createRequire} from 'node:module'; const load = createRequire(import.meta.url); load('example');",
		"import {default as mod} from 'node:module'; const load = mod.createRequire(import.meta.url); load('example');",
		"import * as mod from 'node:module'; const load = mod.default.createRequire(import.meta.url); load('example');",
		"import * as mod from 'node:module'; const load = mod.createRequire(import.meta.url); load('example');",
		"import * as mod from 'node:module'; const {builtinModules, createRequire: make} = mod; const load = make(import.meta.url); load('example');",
	])("plans exact install metadata for %s", async (source) => {
		const f = await fixture();
		await writeFile(
			new URL("index.js", f.server),
			`${source}\n${f.index}`,
		);
		await mkdir(new URL("node_modules/example/", f.root), {
			recursive: true,
		});
		await writeFile(
			new URL("package.json", f.root),
			'{"name":"app"}',
		);
		await writeFile(
			new URL("node_modules/example/package.json", f.root),
			'{"name":"example","version":"1.2.3"}',
		);
		const before = await snapshot(f.directory);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{ resolve: () => Promise.resolve({ version: "1.2.3" }) },
			),
		);
		expect(await snapshot(f.directory)).toEqual(before);
		const lock = plan.mutations.find(
			(mutation) =>
				mutation.kind === "writeFile" &&
				mutation.path.pathname.endsWith("package-lock.json"),
		);
		expect(
			lock?.kind === "writeFile" && JSON.parse(lock.contents),
		).toMatchObject({
			lockfileVersion: 3,
			packages: { "node_modules/example": { version: "1.2.3" } },
		});
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		expect(
			JSON.parse(
				await readFile(
					new URL("package.json", f.server),
					"utf8",
				),
			),
		).toMatchObject({ dependencies: { example: "1.2.3" } });
	});

	it("plans an installed import-only package without a public package.json export", async () => {
		const f = await fixture();
		await writeFile(
			new URL("index.js", f.server),
			`import value from 'example';\n${f.index}`,
		);
		await writeFile(
			new URL("package.json", f.root),
			'{"name":"app"}',
		);
		await mkdir(new URL("node_modules/example/", f.root), {
			recursive: true,
		});
		await writeFile(
			new URL("node_modules/example/package.json", f.root),
			JSON.stringify({
				name: "example",
				version: "1.2.3",
				type: "module",
				exports: { import: "./index.js" },
			}),
		);
		await writeFile(
			new URL("node_modules/example/index.js", f.root),
			"export default 42;",
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{ resolve: () => Promise.resolve({ version: "1.2.3" }) },
			),
		);
		const lock = plan.mutations.find(
			(mutation) =>
				mutation.kind === "writeFile" &&
				mutation.path.pathname.endsWith("package-lock.json"),
		);
		expect(
			lock?.kind === "writeFile" && JSON.parse(lock.contents),
		).toMatchObject({
			packages: { "node_modules/example": { version: "1.2.3" } },
		});
	});

	it("retains explicitly optional peers of an uninstalled package without selecting new peer versions", async () => {
		const f = await fixture();
		await writeFile(
			new URL("index.js", f.server),
			`import 'example';\n${f.index}`,
		);
		await writeFile(
			new URL("package.json", f.root),
			'{"name":"app"}',
		);
		await mkdir(new URL("node_modules/example/", f.root), {
			recursive: true,
		});
		await writeFile(
			new URL("node_modules/example/package.json", f.root),
			'{"name":"example","version":"1.2.3"}',
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{
					resolve: (name) => {
						if (name === "example")
							return Promise.resolve({
								version: "1.2.3",
								optionalDependencies: { helper: "^2" },
							});
						if (name === "helper")
							return Promise.resolve({
								version: "2.3.4",
								peerDependencies: { absent: "^3" },
								peerDependenciesMeta: {
									absent: { optional: true },
								},
							});
						throw new Error(
							"Absent peers must not be reselected",
						);
					},
				},
			),
		);
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		const lock = JSON.parse(
			await readFile(
				new URL("package-lock.json", f.server),
				"utf8",
			),
		) as {
			packages: Record<
				string,
				{
					dependencies?: Record<string, string>;
					optionalDependencies?: Record<string, string>;
				}
			>;
		};
		expect(lock.packages["node_modules/helper"]).toMatchObject({
			version: "2.3.4",
			optional: true,
			peerDependencies: { absent: "^3" },
			peerDependenciesMeta: { absent: { optional: true } },
		});
		expect(Object.keys(lock.packages)).toEqual([
			"",
			"node_modules/example",
			"node_modules/helper",
		]);
	});

	it("keeps the locked exact version of an absent optional dependency", async () => {
		const f = await fixture();
		await writeFile(
			new URL("index.js", f.server),
			`import 'example';\n${f.index}`,
		);
		await writeFile(
			new URL("package.json", f.root),
			'{"name":"app"}',
		);
		await mkdir(new URL("node_modules/example/", f.root), {
			recursive: true,
		});
		await writeFile(
			new URL("node_modules/example/package.json", f.root),
			'{"name":"example","version":"1.2.3"}',
		);
		await writeFile(
			new URL("package-lock.json", f.root),
			JSON.stringify({
				packages: {
					"node_modules/example": {
						version: "1.2.3",
						optionalDependencies: { child: "^2" },
					},
					"node_modules/child": {
						version: "2.1.0",
						resolved:
							"https://registry.example/locked-child.tgz",
						integrity: "sha512-locked",
						os: ["darwin"],
					},
				},
			}),
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{ resolve: () => Promise.resolve({ version: "2.2.0" }) },
			),
		);
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		const lock = JSON.parse(
			await readFile(
				new URL("package-lock.json", f.server),
				"utf8",
			),
		) as { packages: Record<string, unknown> };
		expect(lock.packages["node_modules/child"]).toMatchObject({
			version: "2.1.0",
			optional: true,
			resolved: "https://registry.example/locked-child.tgz",
			integrity: "sha512-locked",
			os: ["darwin"],
		});
		expect(lock.packages["node_modules/example"]).toMatchObject({
			optionalDependencies: { child: "2.1.0" },
		});
	});
	it.each(["locked", "missing", "registry-only"] as const)(
		"requires a lock-backed absent variant's regular edge to be locked: %s",
		async (variant) => {
			const f = await fixture();
			await writeFile(
				new URL("index.js", f.server),
				`import 'example';\n${f.index}`,
			);
			await writeFile(
				new URL("package.json", f.root),
				'{"name":"app"}',
			);
			await mkdir(new URL("node_modules/example/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("node_modules/example/package.json", f.root),
				'{"name":"example","version":"1.2.3"}',
			);
			await writeFile(
				new URL("package-lock.json", f.root),
				JSON.stringify({
					packages: {
						"node_modules/example": {
							version: "1.2.3",
							optionalDependencies: { child: "^2" },
						},
						...(variant === "registry-only"
							? {}
							: {
									"node_modules/child": {
										version: "2.1.0",
										os: ["darwin"],
										dependencies: { leaf: "^1" },
									},
								}),
						...(variant === "locked"
							? { "node_modules/leaf": { version: "1.0.0" } }
							: {}),
					},
				}),
			);
			const planning = Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{
						resolve: (name) =>
							Promise.resolve(
								name === "leaf"
									? { version: "1.5.0" }
									: {
											version: "2.2.0",
											dependencies: { leaf: "^1" },
										},
							),
					},
				),
			);
			if (variant === "missing") {
				await expect(planning).rejects.toThrow(
					/"leaf" \(required by "child" as "\^1"\)/,
				);
				return;
			}
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(await planning),
			);
			const lock = JSON.parse(
				await readFile(
					new URL("package-lock.json", f.server),
					"utf8",
				),
			) as { packages: Record<string, unknown> };
			const leaf = variant === "locked" ? "1.0.0" : "1.5.0";
			expect(lock.packages["node_modules/leaf"]).toMatchObject({
				version: leaf,
				optional: true,
			});
			// The pin must keep the edge that makes leaf a dependency of child.
			expect(lock.packages["node_modules/child"]).toMatchObject({
				dependencies: { leaf },
			});
		},
	);
	it.each([
		["next", "2.0.0-beta.2"],
		["npm:real-child@next", "2.0.0-beta.2"],
		["latest", "2.0.0-beta.1"],
		["*", "2.0.0-beta.1"],
		["npm:real-child@*", "2.0.0-beta.1"],
	])(
		"pins an absent optional dependency from registry tag %s",
		async (range, version) => {
			const tarball = (version: string) =>
				`https://registry.example/child-${version}.tgz`;
			const f = await fixture();
			await writeFile(
				new URL("index.js", f.server),
				`import 'example';\n${f.index}`,
			);
			await writeFile(
				new URL("package.json", f.root),
				'{"name":"app"}',
			);
			await mkdir(new URL("node_modules/example/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("node_modules/example/package.json", f.root),
				'{"name":"example","version":"1.2.3"}',
			);
			await writeFile(
				new URL("package-lock.json", f.root),
				JSON.stringify({
					packages: {
						"node_modules/example": {
							version: "1.2.3",
							optionalDependencies: { child: range },
						},
					},
				}),
			);
			const registry = createServer((_request, response) => {
				response.setHeader("content-type", "application/json");
				response.end(
					JSON.stringify({
						name: range.startsWith("npm:")
							? "real-child"
							: "child",
						"dist-tags": {
							next: "2.0.0-beta.2",
							latest: "2.0.0-beta.1",
						},
						versions: {
							"2.0.0-beta.1": {
								version: "2.0.0-beta.1",
								dist: { tarball: tarball("2.0.0-beta.1") },
							},
							"2.0.0-beta.2": {
								version: "2.0.0-beta.2",
								dist: { tarball: tarball("2.0.0-beta.2") },
							},
							"3.0.0": { version: "3.0.0" },
						},
					}),
				);
			});
			await new Promise<void>((resolve) =>
				registry.listen(0, "127.0.0.1", resolve),
			);
			const address = registry.address();
			if (!address || typeof address === "string")
				throw new Error("Expected registry port");
			try {
				// pnpm lifecycle scripts export a registry env value above project .npmrc.
				const fixtureRegistry = `http://127.0.0.1:${address.port}/`;
				vi.stubEnv("npm_config_registry", fixtureRegistry);
				vi.stubEnv("NPM_CONFIG_REGISTRY", fixtureRegistry);
				vi.stubEnv("npm_config_offline", "false");
				vi.stubEnv("NPM_CONFIG_OFFLINE", "false");
				vi.stubEnv("npm_config_tag", "latest");
				vi.stubEnv("NPM_CONFIG_TAG", "latest");
				await writeFile(
					new URL(".npmrc", f.root),
					`registry=http://127.0.0.1:${address.port}/\n`,
				);
				const plan = await Effect.runPromise(
					FunctionArtifact.planPreparation(
						f.build,
						f.routePlan,
						{
							...settings,
							dependencyStrategy: "install",
						},
					),
				);
				await Effect.runPromise(
					FunctionArtifact.applyPreparation(plan),
				);
				const lock = JSON.parse(
					await readFile(
						new URL("package-lock.json", f.server),
						"utf8",
					),
				) as {
					packages: Record<
						string,
						{
							dependencies?: Record<string, string>;
							optionalDependencies?: Record<string, string>;
						}
					>;
				};
				expect(
					lock.packages["node_modules/child"],
				).toMatchObject({
					version,
					optional: true,
					resolved: tarball(version),
				});
				expect(
					lock.packages["node_modules/example"]
						?.optionalDependencies?.child,
				).toBe(
					range.startsWith("npm:")
						? `npm:real-child@${version}`
						: version,
				);
			} finally {
				await new Promise<void>((resolve, reject) =>
					registry.close((error) =>
						error ? reject(error) : resolve(),
					),
				);
			}
		},
	);
	it("pins an absent optional range whose npm view rows would exceed the output buffer", async () => {
		const f = await fixture();
		await writeFile(
			new URL("index.js", f.server),
			`import 'example';\n${f.index}`,
		);
		await writeFile(
			new URL("package.json", f.root),
			'{"name":"app"}',
		);
		await mkdir(new URL("node_modules/example/", f.root), {
			recursive: true,
		});
		await writeFile(
			new URL("node_modules/example/package.json", f.root),
			'{"name":"example","version":"1.2.3"}',
		);
		await writeFile(
			new URL("package-lock.json", f.root),
			JSON.stringify({
				packages: {
					"node_modules/example": {
						version: "1.2.3",
						optionalDependencies: { child: "^1" },
					},
				},
			}),
		);
		// A fieldless npm view repeats the packument-wide fields in every matching row:
		// 400 rows of this description alone exceed the 10 MiB output buffer.
		const versions = Array.from(
			{ length: 400 },
			(_, index) => `1.0.${index}`,
		);
		const packument = JSON.stringify({
			name: "child",
			description: "x".repeat(32 * 1024),
			"dist-tags": { latest: "1.0.399" },
			versions: Object.fromEntries(
				versions.map((version) => [
					version,
					{
						name: "child",
						version,
						dist: {
							tarball: `https://registry.example/child-${version}.tgz`,
						},
					},
				]),
			),
		});
		const registry = createServer((_request, response) => {
			response.setHeader("content-type", "application/json");
			response.end(packument);
		});
		fixtureRegistries.push(registry);
		await new Promise<void>((resolve) =>
			registry.listen(0, "127.0.0.1", resolve),
		);
		const address = registry.address();
		if (!address || typeof address === "string")
			throw new Error("Expected registry port");
		const fixtureRegistry = `http://127.0.0.1:${address.port}/`;
		vi.stubEnv("npm_config_registry", fixtureRegistry);
		vi.stubEnv("NPM_CONFIG_REGISTRY", fixtureRegistry);
		vi.stubEnv("npm_config_offline", "false");
		vi.stubEnv("NPM_CONFIG_OFFLINE", "false");
		vi.stubEnv("npm_config_tag", "latest");
		vi.stubEnv("NPM_CONFIG_TAG", "latest");
		await writeFile(
			new URL(".npmrc", f.root),
			`registry=${fixtureRegistry}\n`,
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(f.build, f.routePlan, {
				...settings,
				dependencyStrategy: "install",
			}),
		);
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		const lock = JSON.parse(
			await readFile(
				new URL("package-lock.json", f.server),
				"utf8",
			),
		) as { packages: Record<string, unknown> };
		expect(lock.packages["node_modules/child"]).toMatchObject({
			version: "1.0.399",
			optional: true,
			resolved: "https://registry.example/child-1.0.399.tgz",
		});
	}, 30_000);
	it.each(["latest", "next", "npm:real-child@next"])(
		"pins the installed resolution of tagged dependency %s",
		async (range) => {
			const f = await fixture();
			await writeFile(
				new URL("index.js", f.server),
				`import 'example';\n${f.index}`,
			);
			await writeFile(
				new URL("package.json", f.root),
				'{"name":"app"}',
			);
			const parent = {
				name: "example",
				version: "1.2.3",
				dependencies: { child: range },
			};
			for (const [path, manifest] of [
				["example", parent],
				[
					"child",
					{
						name: range.startsWith("npm:")
							? "real-child"
							: "child",
						version: "2.3.4",
					},
				],
			] as const) {
				await mkdir(new URL(`node_modules/${path}/`, f.root), {
					recursive: true,
				});
				await writeFile(
					new URL(`node_modules/${path}/package.json`, f.root),
					JSON.stringify(manifest),
				);
			}
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{
						// Only the installed pin may be read; a tag request would reselect.
						resolve: (name, version) =>
							name === "example"
								? Promise.resolve(parent)
								: version === "2.3.4"
									? Promise.resolve({ version: "2.3.4" })
									: Promise.reject(
											new Error(
												`Tag ${version} was reselected.`,
											),
										),
					},
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const lock = JSON.parse(
				await readFile(
					new URL("package-lock.json", f.server),
					"utf8",
				),
			) as {
				packages: Record<
					string,
					{
						dependencies?: Record<string, string>;
						optionalDependencies?: Record<string, string>;
					}
				>;
			};
			expect(lock.packages["node_modules/child"]).toMatchObject({
				version: "2.3.4",
			});
			expect(
				lock.packages["node_modules/example"]?.dependencies
					?.child,
			).toBe(
				range.startsWith("npm:")
					? "npm:real-child@2.3.4"
					: "2.3.4",
			);
		},
	);
	it.each([false, true])(
		"pins an installed runtime peer (optional: %s)",
		async (optional) => {
			const f = await fixture();
			await writeFile(
				new URL("index.js", f.server),
				`import 'example';\n${f.index}`,
			);
			await writeFile(
				new URL("package.json", f.root),
				'{"name":"app"}',
			);
			const parent = {
				name: "example",
				version: "1.2.3",
				peerDependencies: { peer: "^2" },
				...(optional
					? {
							peerDependenciesMeta: { peer: { optional: true } },
						}
					: {}),
			};
			for (const manifest of [
				parent,
				{ name: "peer", version: "2.3.4" },
			]) {
				await mkdir(
					new URL(`node_modules/${manifest.name}/`, f.root),
					{ recursive: true },
				);
				await writeFile(
					new URL(
						`node_modules/${manifest.name}/package.json`,
						f.root,
					),
					JSON.stringify(manifest),
				);
			}
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{
						resolve: (name) =>
							Promise.resolve(
								name === "example"
									? parent
									: { version: "2.3.4" },
							),
					},
				),
			);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			const lock = JSON.parse(
				await readFile(
					new URL("package-lock.json", f.server),
					"utf8",
				),
			) as {
				packages: Record<
					string,
					{
						dependencies?: Record<string, string>;
						optionalDependencies?: Record<string, string>;
					}
				>;
			};
			expect(lock.packages["node_modules/peer"]).toMatchObject({
				version: "2.3.4",
			});
			expect(
				lock.packages["node_modules/example"],
			).toMatchObject({
				peerDependencies: { peer: "2.3.4" },
				...(optional
					? {
							peerDependenciesMeta: { peer: { optional: true } },
						}
					: {}),
			});
		},
	);
	it.each(["none", "legacy", "modern"])(
		"preserves an installed npm alias with %s lock metadata",
		async (lockKind) => {
			const f = await fixture();
			await writeFile(
				new URL("index.js", f.server),
				`import value from 'runtime-alias';\n${f.index}`,
			);
			await writeFile(
				new URL("package.json", f.root),
				'{"name":"app","dependencies":{"runtime-alias":"npm:@scope/real@^1"}}',
			);
			await mkdir(
				new URL("node_modules/runtime-alias/", f.root),
				{ recursive: true },
			);
			await writeFile(
				new URL(
					"node_modules/runtime-alias/package.json",
					f.root,
				),
				'{"name":"@scope/real","version":"1.2.3"}',
			);
			const entry = {
				name: "@scope/real",
				version: "1.2.3",
				resolved: "https://registry.example/real.tgz",
			};
			if (lockKind !== "none")
				await writeFile(
					new URL("package-lock.json", f.root),
					JSON.stringify(
						lockKind === "modern"
							? {
									lockfileVersion: 3,
									packages: {
										"node_modules/runtime-alias": entry,
									},
								}
							: {
									lockfileVersion: 1,
									dependencies: {
										"runtime-alias": {
											version: "npm:@scope/real@1.2.3",
										},
									},
								},
					),
				);
			const requests: string[][] = [];
			const before = await snapshot(f.directory);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{
						resolve: (name, requirement) => {
							requests.push([name, requirement]);
							if (name !== "@scope/real")
								throw new Error(
									"Unpublished import alias must not be requested",
								);
							return Promise.resolve(entry);
						},
					},
				),
			);
			expect(requests).toEqual(
				lockKind === "modern" ? [] : [["@scope/real", "1.2.3"]],
			);
			expect(await snapshot(f.directory)).toEqual(before);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			expect(
				JSON.parse(
					await readFile(
						new URL("package.json", f.server),
						"utf8",
					),
				),
			).toMatchObject({
				dependencies: {
					"runtime-alias": "npm:@scope/real@1.2.3",
				},
			});
			expect(
				JSON.parse(
					await readFile(
						new URL("package-lock.json", f.server),
						"utf8",
					),
				),
			).toMatchObject({
				packages: {
					"": {
						dependencies: {
							"runtime-alias": "npm:@scope/real@1.2.3",
						},
					},
					"node_modules/runtime-alias": entry,
				},
			});
		},
	);

	it.each([false, true])(
		"pins an npm alias on a transitive edge (optional: %s)",
		async (optional) => {
			const f = await fixture();
			await writeFile(
				new URL("index.js", f.server),
				`import value from 'example';\n${f.index}`,
			);
			await writeFile(
				new URL("package.json", f.root),
				'{"name":"app"}',
			);
			await mkdir(new URL("node_modules/example/", f.root), {
				recursive: true,
			});
			const edges = {
				[optional ? "optionalDependencies" : "dependencies"]: {
					"runtime-alias": "npm:@scope/real@^2",
				},
			};
			await writeFile(
				new URL("node_modules/example/package.json", f.root),
				JSON.stringify({
					name: "example",
					version: "1.2.3",
					...edges,
				}),
			);
			if (!optional) {
				await mkdir(
					new URL("node_modules/runtime-alias/", f.root),
					{ recursive: true },
				);
				await writeFile(
					new URL(
						"node_modules/runtime-alias/package.json",
						f.root,
					),
					'{"name":"@scope/real","version":"2.3.4"}',
				);
			}
			const requests: string[][] = [];
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{ ...settings, dependencyStrategy: "install" },
					{
						resolve: (name, requirement) => {
							requests.push([name, requirement]);
							if (name === "example")
								return Promise.resolve({
									version: "1.2.3",
									...edges,
								});
							if (name === "@scope/real")
								return Promise.resolve({ version: "2.3.4" });
							throw new Error("Unpublished alias");
						},
					},
				),
			);
			expect(requests).toContainEqual([
				"@scope/real",
				optional ? "^2" : "2.3.4",
			]);
			await Effect.runPromise(
				FunctionArtifact.applyPreparation(plan),
			);
			expect(
				JSON.parse(
					await readFile(
						new URL("package-lock.json", f.server),
						"utf8",
					),
				),
			).toMatchObject({
				packages: {
					"node_modules/example": {
						[optional ? "optionalDependencies" : "dependencies"]:
							{ "runtime-alias": "npm:@scope/real@2.3.4" },
					},
					"node_modules/runtime-alias": {
						name: "@scope/real",
						version: "2.3.4",
						...(optional ? { optional: true } : {}),
					},
				},
			});
		},
	);

	it("keeps nested alias metadata associated with its actual registry identity", async () => {
		const f = await fixture();
		await writeFile(
			new URL("index.js", f.server),
			`import value from 'example';\n${f.index}`,
		);
		await writeFile(
			new URL("package.json", f.root),
			'{"name":"app"}',
		);
		for (const [location, name, version, dependencies] of [
			[
				"example",
				"example",
				"1.0.0",
				{ "runtime-alias": "npm:real-b@^1" },
			],
			["runtime-alias", "real-a", "1.2.3", {}],
			[
				"example/node_modules/runtime-alias",
				"real-b",
				"1.2.3",
				{ "good-child": "^2" },
			],
			["good-child", "good-child", "2.0.0", {}],
		] as const) {
			await mkdir(new URL(`node_modules/${location}/`, f.root), {
				recursive: true,
			});
			await writeFile(
				new URL(`node_modules/${location}/package.json`, f.root),
				JSON.stringify({ name, version, dependencies }),
			);
		}
		await writeFile(
			new URL("package-lock.json", f.root),
			JSON.stringify({
				lockfileVersion: 3,
				packages: {
					"node_modules/example": {
						version: "1.0.0",
						dependencies: { "runtime-alias": "npm:real-b@^1" },
					},
					"node_modules/runtime-alias": {
						name: "real-a",
						version: "1.2.3",
						resolved: "https://registry.example/real-a.tgz",
						integrity: "sha512-wrong-a",
						dependencies: { "wrong-child": "1.0.0" },
					},
				},
			}),
		);
		const requests: string[][] = [];
		const before = await snapshot(f.directory);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{
					resolve: (name, version) => {
						requests.push([name, version]);
						if (name === "real-b")
							return Promise.resolve({
								version: "1.2.3",
								resolved: "https://registry.example/real-b.tgz",
								integrity: "sha512-correct-b",
								dependencies: { "good-child": "^2" },
							});
						if (name === "good-child")
							return Promise.resolve({ version: "2.0.0" });
						throw new Error(
							`Unexpected registry lookup ${name}`,
						);
					},
				},
			),
		);
		expect(requests).toContainEqual(["real-b", "1.2.3"]);
		expect(await snapshot(f.directory)).toEqual(before);
		await Effect.runPromise(
			FunctionArtifact.applyPreparation(plan),
		);
		const lock = JSON.parse(
			await readFile(
				new URL("package-lock.json", f.server),
				"utf8",
			),
		) as { packages: Record<string, unknown> };
		const alias = Object.entries(lock.packages).filter(
			([location]) => location.endsWith("/runtime-alias"),
		);
		expect(alias).toHaveLength(1);
		expect(alias[0]?.[1]).toMatchObject({
			name: "real-b",
			version: "1.2.3",
			resolved: "https://registry.example/real-b.tgz",
			integrity: "sha512-correct-b",
			dependencies: { "good-child": "2.0.0" },
		});
		expect(JSON.stringify(lock)).not.toContain("wrong-child");
		expect(JSON.stringify(lock)).not.toContain("real-a.tgz");
	});

	it("uses registry edges when a legacy lockfile has no packages section", async () => {
		const f = await fixture();
		await writeFile(
			new URL("index.js", f.server),
			`import value from 'example';\n${f.index}`,
		);
		await writeFile(
			new URL("package.json", f.root),
			'{"name":"app"}',
		);
		for (const [name, version] of [
			["example", "1.2.3"],
			["child", "2.3.4"],
		]) {
			await mkdir(new URL(`node_modules/${name}/`, f.root), {
				recursive: true,
			});
			await writeFile(
				new URL(`node_modules/${name}/package.json`, f.root),
				JSON.stringify({ name, version }),
			);
		}
		await writeFile(
			new URL("package-lock.json", f.root),
			JSON.stringify({
				lockfileVersion: 1,
				dependencies: {
					example: {
						version: "1.2.3",
						requires: { child: "^2.0.0" },
					},
					child: { version: "2.3.4" },
				},
			}),
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{
					resolve: (name) =>
						Promise.resolve(
							name === "example"
								? {
										version: "1.2.3",
										dependencies: { child: "^2.0.0" },
									}
								: { version: "2.3.4" },
						),
				},
			),
		);
		const lock = plan.mutations.find(
			(mutation) =>
				mutation.kind === "writeFile" &&
				mutation.path.pathname.endsWith("package-lock.json"),
		);
		expect(
			lock?.kind === "writeFile" && JSON.parse(lock.contents),
		).toMatchObject({
			packages: {
				"node_modules/example": {
					dependencies: { child: "2.3.4" },
				},
				"node_modules/child": { version: "2.3.4" },
			},
		});
	});

	it("stops applying on failure and retains earlier mutations without rollback", async () => {
		const f = await fixture();
		const first = new URL("first.txt", f.root);
		const last = new URL("last.txt", f.root);
		const plan: FunctionArtifact.PreparationPlan = {
			mutations: [
				{
					kind: "writeFile",
					root: f.root,
					path: first,
					contents: "first",
				},
				{
					kind: "writeFile",
					root: f.root,
					path: new URL("missing/child.txt", f.root),
					contents: "fail",
				},
				{
					kind: "writeFile",
					root: f.root,
					path: last,
					contents: "never",
				},
			],
			plannedOutput: { routePlan: f.routePlan, functions: [] },
		};
		const outcome = await Effect.runPromise(
			Effect.either(FunctionArtifact.applyPreparation(plan)),
		);
		expect(outcome).toMatchObject({
			_tag: "Left",
			left: {
				_tag: "InvalidArtifact",
				cause: { code: "ENOENT" },
			},
		});
		expect(await readFile(first, "utf8")).toBe("first");
		await expect(access(last)).rejects.toMatchObject({
			code: "ENOENT",
		});
	});

	it("traces imports through an entry symlinked to an extensionless handler", async () => {
		const f = await fixture();
		await mkdir(new URL("node_modules/example/", f.root), {
			recursive: true,
		});
		await writeFile(
			new URL("node_modules/example/package.json", f.root),
			'{"name":"example","version":"1.2.3"}',
		);
		await writeFile(
			new URL("node_modules/example/index.js", f.root),
			'module.exports = "loaded";',
		);
		await writeFile(
			new URL("handler", f.server),
			`import "example";\n${f.index}`,
		);
		await rm(new URL("index.js", f.server));
		await symlink(
			"handler",
			new URL("index.js", f.server),
			"file",
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{
					...settings,
					dependencyStrategy: "install",
				},
				{ resolve: () => Promise.resolve({ version: "1.2.3" }) },
			),
		);
		const lock = plan.mutations.find(
			(m) =>
				m.kind === "writeFile" &&
				m.path.pathname.endsWith("package-lock.json"),
		);
		expect(
			lock?.kind === "writeFile" && JSON.parse(lock.contents),
		).toMatchObject({
			packages: { "node_modules/example": { version: "1.2.3" } },
		});
	});

	it("traces computed entry contents that replace a symlink", async () => {
		const f = await fixture();
		await writeFile(
			new URL("handler", f.server),
			"export {};\n",
		);
		await rm(new URL("index.js", f.server));
		await symlink(
			"handler",
			new URL("index.js", f.server),
			"file",
		);
		const trace = await traceRuntimeDependencies(
			[{ path: "index.js", contents: 'import "example";\n' }],
			f.server,
		);
		expect([...trace.packages]).toEqual(["example"]);
	});

	it("traces imports through a symlinked server directory", async () => {
		const f = await fixture();
		// Windows file paths end with a backslash.
		const configured = fileURLToPath(f.server).replace(
			/[\\/]+$/,
			"",
		);
		const real = `${configured}-real`;
		await rename(configured, real);
		await symlink(real, configured, "dir");
		await mkdir(new URL("node_modules/example/", f.root), {
			recursive: true,
		});
		await writeFile(
			new URL("node_modules/example/package.json", f.root),
			'{"name":"example","version":"1.2.3"}',
		);
		await writeFile(
			new URL("node_modules/example/index.js", f.root),
			'module.exports = "loaded";',
		);
		await writeFile(
			new URL("index.js", f.server),
			`import "example";\n${f.index}`,
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{
					...settings,
					dependencyStrategy: "install",
				},
				{ resolve: () => Promise.resolve({ version: "1.2.3" }) },
			),
		);
		const lock = plan.mutations.find(
			(m) =>
				m.kind === "writeFile" &&
				m.path.pathname.endsWith("package-lock.json"),
		);
		expect(
			lock?.kind === "writeFile" && JSON.parse(lock.contents),
		).toMatchObject({
			packages: { "node_modules/example": { version: "1.2.3" } },
		});
	});

	it("keeps a package import from a module nft resolves through concatenation", async () => {
		const f = await fixture();
		await writeFile(
			new URL("runtime-helper", f.server),
			'import "example";',
		);
		await writeFile(
			new URL("index.js", f.server),
			`export const load = () => import("./" + "runtime-helper");\n${f.index}`,
		);
		await mkdir(new URL("node_modules/example/", f.root), {
			recursive: true,
		});
		await writeFile(
			new URL("node_modules/example/package.json", f.root),
			'{"name":"example","version":"1.2.3"}',
		);
		await writeFile(
			new URL("node_modules/example/index.js", f.root),
			'module.exports = "loaded";',
		);
		const plan = await Effect.runPromise(
			FunctionArtifact.planPreparation(
				f.build,
				f.routePlan,
				{ ...settings, dependencyStrategy: "install" },
				{ resolve: () => Promise.resolve({ version: "1.2.3" }) },
			),
		);
		const lock = plan.mutations.find(
			(m) =>
				m.kind === "writeFile" &&
				m.path.pathname.endsWith("package-lock.json"),
		);
		expect(
			lock?.kind === "writeFile" && JSON.parse(lock.contents),
		).toMatchObject({
			packages: { "node_modules/example": { version: "1.2.3" } },
		});
	});

	it.each(["bundle", "install"] as const)(
		"ignores imports inside a template that is only read as text (%s)",
		async (dependencyStrategy) => {
			const f = await fixture();
			await writeFile(
				new URL("template", f.server),
				'import "example";',
			);
			await writeFile(
				new URL("index.js", f.server),
				`import { readFileSync } from "node:fs";export const template = readFileSync(new URL("./template", import.meta.url), "utf8");\n${f.index}`,
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(f.build, f.routePlan, {
					...settings,
					dependencyStrategy,
				}),
			);
			const lock = plan.mutations.find(
				(m) =>
					m.kind === "writeFile" &&
					m.path.pathname.endsWith("package-lock.json"),
			);
			// Only the bundle strategy writes no lockfile.
			if (
				dependencyStrategy === "install" &&
				lock?.kind !== "writeFile"
			)
				throw new Error(
					"Expected install planning to write a lockfile",
				);
			expect(
				lock?.kind === "writeFile" ? lock.contents : "",
			).not.toContain("node_modules/example");
		},
	);

	it.each([
		{ directOrigin: "https://static.example", valid: true },
		{ directOrigin: "https://static.example/", valid: true },
		{ directOrigin: "https://static.example/?", valid: false },
		{ directOrigin: "https://static.example/#", valid: false },
		{ directOrigin: "https://static.example/?#", valid: false },
		{
			directOrigin: "https://static.example/path",
			valid: false,
		},
		{
			directOrigin: "https://static.example/a/..",
			valid: false,
		},
	])(
		"validates directOrigin $directOrigin",
		({ directOrigin, valid }) => {
			expect(
				S.decodeUnknownEither(
					Options.ObjectStorageCloudFunctionsTargetOptions,
				)({
					target: "object-storage-functions",
					directOrigin,
				})._tag,
			).toBe(valid ? "Right" : "Left");
		},
	);

	it.each([
		{
			dependencyStrategy: "install",
			includeDependencies: ["example"],
			valid: true,
		},
		{ dependencyStrategy: "install", valid: true },
		{
			dependencyStrategy: "bundle",
			includeDependencies: ["example"],
			valid: false,
		},
		{
			dependencyStrategy: "install",
			includeDependencies: [""],
			valid: false,
		},
	] as const)(
		"validates includeDependencies for $dependencyStrategy: $includeDependencies",
		({ valid, ...options }) => {
			const decoded = S.decodeUnknownEither(
				Options.ObjectStorageCloudFunctionsTargetOptions,
			)({ target: "object-storage-functions", ...options });
			expect(decoded._tag).toBe(valid ? "Right" : "Left");
			if (decoded._tag === "Right")
				expect(decoded.right.includeDependencies).toEqual(
					options.includeDependencies ?? [],
				);
		},
	);

	// ADR 0011: tracing does not follow getBuiltinModule loads; includeDependencies pins them.
	it.each([[], ["example"]])(
		"pins a getBuiltinModule runtime load only through includeDependencies %j",
		async (...includeDependencies) => {
			const f = await fixture();
			await mkdir(new URL("node_modules/example/", f.root), {
				recursive: true,
			});
			await writeFile(
				new URL("node_modules/example/package.json", f.root),
				'{"name":"example","version":"1.2.3"}',
			);
			await writeFile(
				new URL("node_modules/example/index.js", f.root),
				'module.exports = "loaded";',
			);
			await writeFile(
				new URL("index.js", f.server),
				`export const load = () => process.getBuiltinModule("module").createRequire(import.meta.url)("example");\n${f.index}`,
			);
			const plan = await Effect.runPromise(
				FunctionArtifact.planPreparation(
					f.build,
					f.routePlan,
					{
						...settings,
						dependencyStrategy: "install",
						includeDependencies,
					},
					{
						resolve: () => Promise.resolve({ version: "1.2.3" }),
					},
				),
			);
			const lock = plan.mutations.find(
				(m) =>
					m.kind === "writeFile" &&
					m.path.pathname.endsWith("package-lock.json"),
			);
			if (lock?.kind !== "writeFile")
				throw new Error(
					"Expected install planning to write a lockfile",
				);
			const packages = (
				JSON.parse(lock.contents) as {
					packages: Record<string, unknown>;
				}
			).packages;
			expect(
				Object.hasOwn(packages, "node_modules/example"),
			).toBe(includeDependencies.length > 0);
		},
	);

	it("keeps default objects private to the Options module", () => {
		expect(
			Object.keys(Options).filter((name) =>
				/default/i.test(name),
			),
		).toEqual([]);
	});
});
