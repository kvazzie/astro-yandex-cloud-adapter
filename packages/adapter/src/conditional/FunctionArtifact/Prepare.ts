import { realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	sep,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { PackageJson } from "pkg-types";
import {
	manifestRoutes,
	type RoutePlan,
} from "../../mandatory/ArtifactGeneration/RouteRequirements";
import type {
	FunctionArtifactBuild,
	FunctionArtifactDescriptor,
	FunctionArtifactPolicy,
	Mutation,
	PlannedFile,
	PreparationSettings,
} from "./.types.ts";
import {
	formatFunctionPackageJson,
	formatNpmLockfile,
} from "./Dependency/Metadata.ts";
import { type Registry } from "./Dependency/Registry.ts";
import { traceRuntimeDependencies } from "./Dependency/Trace.ts";
import { planLocalArchives } from "./Dependency/Archive.ts";
import { resolvePinnedRuntimeDependencies } from "./Dependency";

export async function planPackageFiles(
	files: readonly PlannedFile[],
	strategy: PreparationSettings["dependencyStrategy"],
	appRoot: URL,
	registry: Registry,
	serverDirectory: URL,
	includeLocal = false,
	includeDependencies: readonly string[] = [],
): Promise<PlannedFile[]> {
	if (
		strategy === "bundle" &&
		files.some((file) => file.path.endsWith(".node"))
	)
		throw new Error(
			'The Function Artifact contains a native runtime module, which cannot use the "bundle" dependency strategy. It requires dependencyStrategy: "install", which keeps runtime package imports with exact package metadata and a lockfile.',
		);
	if (files.some((file) => file.path.endsWith(".cjs")))
		throw new Error(
			"The function artifact contains an unsupported CommonJS module. V1 function artifacts must use ESM.",
		);
	const trace = await traceRuntimeDependencies(
		files,
		serverDirectory,
	);
	// The trace names files by their canonical paths. Planning from file
	// contents alone has no server output on disk to canonicalize.
	const server = await realpath(
		fileURLToPath(serverDirectory),
	).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return fileURLToPath(serverDirectory);
		throw error;
	});
	const outsideServer = (file: string) =>
		outsideOf(server, file);
	// Whether the server output lies outside `directory`.
	const outsideServerOf = (directory: string) =>
		outsideOf(directory, server);
	// The artifact moves the server output, so a server file that reads one of
	// its files by the absolute build path finds nothing after deployment.
	const fixedReads = [...trace.requests]
		.filter(
			([target, byParent]) =>
				!outsideServer(target) &&
				[...byParent].some(
					([parent, requests]) =>
						!outsideServer(parent) &&
						requests.some((request) => request.fixed),
				),
		)
		.map(([target]) => target)
		.sort();
	if (fixedReads.length)
		throw new Error(
			`The Function Artifact reads ${fixedReads.join(", ")} by its absolute build path, which the deployed Function Artifact does not have. Derive the path from import.meta.url or __filename instead.`,
		);
	// Neither strategy carries another traced file outside the server output,
	// such as data a handler reads at runtime, unless it belongs to a runtime
	// package that install mode delivers.
	// Files outside the application, such as /usr/bin/ldd that a bundled libc
	// probe reads, belong to the runtime environment rather than the artifact.
	const application = await realpath(
		fileURLToPath(appRoot),
	).catch(() => fileURLToPath(appRoot));
	const rejectUndelivered = (
		delivered: (file: string) => boolean,
	) => {
		const outside = [...trace.files]
			.filter(
				(file) =>
					outsideServer(file) &&
					!delivered(file) &&
					// A module-relative read still needs the file after relocation,
					// wherever it lies.
					(!outsideOf(application, file) ||
						[...(trace.requests.get(file)?.values() ?? [])].some(
							(requests) =>
								requests.some(
									(request) => "relative" in request,
								),
						)) &&
					// nft traces the package scope of server files for their module
					// type; the artifact writes its own package.json in its place. A
					// server file that reads the manifest itself still needs it.
					!(
						basename(file) === "package.json" &&
						!outsideServerOf(dirname(file)) &&
						!trace.requests.has(file)
					),
			)
			.sort();
		if (outside.length)
			throw new Error(
				`The Function Artifact loads ${outside.join(", ")} from outside the server output, which the Function Artifact does not deliver. Emit the file into the server output.`,
			);
	};
	if (strategy === "install") {
		const graph = await resolvePinnedRuntimeDependencies(
			appRoot,
			new Set([...trace.packages, ...includeDependencies]),
			registry,
			includeLocal,
			trace.bindings,
		);
		const { dependencies: pinned, files: archives } =
			await planLocalArchives(graph, trace);
		// Archive planning reports files that leave a local package first.
		// Install mode delivers the files of the runtime packages it installs: a
		// registry package by its name below node_modules, and a local package
		// by its directory. The trace names files by their canonical paths.
		const installedNames = new Set(
			graph.flatMap(({ name, registryName }) =>
				registryName === undefined
					? [name]
					: [name, registryName],
			),
		);
		const packageDirectories = await Promise.all(
			graph
				.flatMap(({ installedDirectory, localDirectory }) => [
					installedDirectory,
					localDirectory,
				])
				.filter((directory) => directory !== undefined)
				.map((directory) =>
					realpath(directory).catch(() => directory),
				),
		);
		rejectUndelivered((file) => {
			const segments = file.split(sep);
			const at = segments.lastIndexOf("node_modules");
			const first = at < 0 ? undefined : segments[at + 1];
			const name = first?.startsWith("@")
				? `${first}/${segments[at + 2] ?? ""}`
				: first;
			// A package's file that a module outside the package reaches by a path,
			// not by the package name, keeps pointing where the build had it; the
			// install places the package under the artifact instead.
			const packageRoot = segments
				.slice(0, at + (first?.startsWith("@") ? 3 : 2))
				.join(sep);
			const byPath = [...(trace.requests.get(file) ?? [])].some(
				([parent, requests]) =>
					outsideOf(packageRoot, parent) &&
					requests.some((request) => "path" in request),
			);
			return (
				// The install creates the node_modules directory, which nft lists
				// when the application links it elsewhere.
				(at >= 0 && first === undefined) ||
				(name !== undefined &&
					installedNames.has(name) &&
					!byPath) ||
				packageDirectories.some(
					(directory) => !outsideOf(directory, file),
				)
			);
		});
		// The install moves an installed package under the artifact, so its path
		// into the server output no longer reaches the file there.
		const strandedLoads = [...trace.requests]
			.filter(
				([target, byParent]) =>
					!outsideServer(target) &&
					[...byParent].some(
						([parent, requests]) =>
							// Server modules keep their relative locations, wherever
							// the server output itself lies.
							outsideServer(parent) &&
							parent.split(sep).includes("node_modules") &&
							requests.some((request) => "relative" in request),
					),
			)
			.map(([target]) => target)
			.sort();
		if (strandedLoads.length)
			throw new Error(
				`A runtime package loads ${strandedLoads.join(", ")} by a relative path into the server output, which no longer reaches it once the package is installed in the Function Artifact. Load the file by a path inside the package.`,
			);
		return [
			...archives,
			{
				path: "package.json",
				contents: formatFunctionPackageJson(
					pinned,
					emittedResolution(files),
				),
			},
			{
				path: "package-lock.json",
				contents: formatNpmLockfile(pinned),
			},
		];
	}
	const dependencyNames = trace.packages;
	if (dependencyNames.has("sharp"))
		throw new Error(
			'The Function Artifact contains the native runtime dependency sharp, which cannot use the "bundle" dependency strategy. It requires dependencyStrategy: "install", which keeps runtime package imports with exact package metadata and a lockfile.',
		);
	if (dependencyNames.size)
		throw new Error(
			`The "bundle" dependency strategy left unresolved runtime package imports in the Function Artifact: ${Array.from(dependencyNames).sort().join(", ")}. Bundle these packages with Astro/Vite or select dependencyStrategy: "install".`,
		);
	// A bundle ships only the server output, so a traced addon outside it is missing at runtime.
	const nativeFiles = [...trace.files]
		.filter((file) => file.endsWith(".node"))
		.sort();
	if (nativeFiles.length)
		throw new Error(
			`The Function Artifact loads the native runtime module ${nativeFiles.join(", ")}, which cannot use the "bundle" dependency strategy. It requires dependencyStrategy: "install" with the module delivered by a runtime package.`,
		);
	rejectUndelivered(() => false);
	const packageJson: PackageJson = {
		private: true,
		type: "module",
		engines: { node: ">=22.12.0" },
		...emittedResolution(files),
		dependencies: {},
	};
	return [
		{
			path: "package.json",
			contents: `${JSON.stringify(packageJson, null, 2)}\n`,
		},
	];
}

/**
 * Keeps the emitted package fields that Node uses to resolve the artifact's own modules:
 * `imports`, and the `name` and `exports` a package self-reference such as an
 * `imports` target `"server-app/helper"` resolves through.
 */
function emittedResolution(
	files: readonly PlannedFile[],
): Pick<PackageJson, "name" | "exports" | "imports"> {
	const emitted = files.find(
		(file) => file.path === "package.json",
	);
	if (emitted?.contents === undefined) return {};
	let manifest: unknown;
	try {
		// Node accepts one leading byte order mark in package.json.
		manifest = JSON.parse(
			emitted.contents.replace(/^\uFEFF/, ""),
		);
	} catch (cause) {
		throw new Error(
			"The emitted Function Artifact package.json is not valid JSON.",
			{ cause },
		);
	}
	if (typeof manifest !== "object" || manifest === null)
		return {};
	const { name, exports, imports } = manifest as {
		name?: unknown;
		exports?: unknown;
		imports?: unknown;
	};
	return {
		...(name === undefined
			? {}
			: { name: name as PackageJson["name"] }),
		...(exports === undefined
			? {}
			: { exports: exports as PackageJson["exports"] }),
		...(imports === undefined
			? {}
			: { imports: imports as PackageJson["imports"] }),
	};
}

type FunctionEntrypointValidation =
	{ ok: true } | { ok: false; reason: string; cause: unknown };

export async function validateFunctionEntrypoint(
	functionDirectory: URL,
): Promise<FunctionEntrypointValidation> {
	const entrypoint = new URL("index.js", functionDirectory);
	try {
		if ((await stat(entrypoint)).isFile()) return { ok: true };
		return {
			ok: false,
			reason:
				"The Function Artifact entrypoint index.js is not a regular file.",
			cause: undefined,
		};
	} catch (error) {
		return {
			ok: false,
			reason:
				"Astro did not emit the expected Function Artifact entrypoint index.js.",
			cause: error,
		};
	}
}

/** Describes 404 copies and handler policies without creating their destination files. */
export function planNotFoundArtifacts(
	build: FunctionArtifactBuild,
	routePlan: RoutePlan,
	functions: readonly FunctionArtifactDescriptor[],
	recursive404: boolean,
): {
	mutations: Mutation[];
	policies: Map<
		string,
		Omit<FunctionArtifactPolicy, "artifactDirectory">
	>;
} {
	const scopes = manifestRoutes(
		routePlan,
		recursive404,
	).notFound;
	const pageFunctions = new Set<string>(
		routePlan.routes.flatMap((route) =>
			route.kind === "on-demand" && route.routeKind === "page"
				? [route.artifactId]
				: [],
		),
	);
	const policies = new Map<
		string,
		Omit<FunctionArtifactPolicy, "artifactDirectory">
	>();
	const mutations: Mutation[] = [];
	const prefix =
		routePlan.base === "/" ? "" : `${routePlan.base.slice(1)}/`;
	for (const artifact of functions) {
		const policy: Omit<
			FunctionArtifactPolicy,
			"artifactDirectory"
		> = {};
		if (pageFunctions.has(artifact.id) && scopes.length) {
			policy.notFound = [];
			mutations.push({
				kind: "mkdir",
				root: artifact.directory,
				path: new URL(".yandex/404/", artifact.directory),
			});
			for (const scope of scopes) {
				const name = createHash("sha256")
					.update(scope.url)
					.digest("hex")
					.slice(0, 16);
				const file = `.yandex/404/${name}.html`;
				mutations.push({
					kind: "copyFile",
					root: artifact.directory,
					from: pathToFileURL(
						join(
							fileURLToPath(build.config.build.client),
							scope.objectKey.slice(prefix.length),
						),
					),
					to: new URL(file, artifact.directory),
				});
				policy.notFound.push({
					scope: scope.scope,
					url: scope.url,
					file,
				});
			}
		}
		policies.set(artifact.id, policy);
	}
	return { mutations, policies };
}

/** Whether `file` lies outside `directory`. */
function outsideOf(directory: string, file: string): boolean {
	const path = relative(directory, file);
	return (
		path === ".." ||
		path.startsWith(`..${sep}`) ||
		isAbsolute(path)
	);
}
