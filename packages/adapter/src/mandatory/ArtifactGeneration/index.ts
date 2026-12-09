import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import {
	mkdir,
	open,
	readFile,
	rename,
	rm,
} from "node:fs/promises";

import { readPackageInfo } from "@astro-yandex-cloud/package-info";
import type {
	AstroConfig,
	IntegrationResolvedRoute,
} from "astro";
import * as Effect from "effect/Effect";
import { glob } from "tinyglobby";

import * as FunctionArtifact from "../../conditional/FunctionArtifact";
import { DIRECT_REQUEST_TARGET_PARAMETER } from "../../.constants.ts";
import {
	defineDeploymentManifest,
	encodeDeploymentManifest,
} from "../DeploymentManifest";
import type { Target } from "../../Options";
import type { YandexCloudManifestV1 } from "../DeploymentManifest/Schema.ts";
import { validateFunctionEntrypoint } from "../../conditional/FunctionArtifact/Prepare.ts";
import {
	getStaticString,
	isSyntaxNode,
	parseModule,
	readIdentifierBindings,
	type SyntaxNode,
	visitSyntax,
} from "../../.emittedModules.ts";
import { generateApiGatewaySpecificationTemplate } from "../../conditional/ApiGatewaySpecificationTemplate";
import {
	clientDocuments,
	manifestRoutes,
	reconcileRoutes,
	registeredOnDemandRoutes,
	requiredOnDemandRoutes,
	type RoutePlan,
} from "./RouteRequirements";
import { hasRuntimeImageCalls } from "./RuntimeImageRoutes.ts";
import * as Errors from "./Errors.ts";

export * as Errors from "./Errors.ts";

const { version } = readPackageInfo(import.meta.url);

export interface CompletedBuild {
	config: AstroConfig;
	resolvedRoutes: readonly IntegrationResolvedRoute[];
	routeComponents: ReadonlyMap<string, string>;
	pages: readonly { pathname: string }[];
	emittedAssets: ReadonlyMap<string, readonly URL[]>;
}

/** Completes the selected Target from emitted Astro output. */
export interface BuildCompletionPolicy<E> {
	target: Target;
	dependencyStrategy?: "bundle" | "install";
	apiGateway: boolean;
	recursive404: boolean;
	functionPartition?: "shared";
	prepareArtifacts(
		build: CompletedBuild,
		routePlan: RoutePlan,
		hasFunction: boolean,
	): Effect.Effect<FunctionArtifact.PreparationOutput, E>;
}

export function completeBuild<E>(
	build: CompletedBuild,
	policy: BuildCompletionPolicy<E>,
) {
	return Effect.gen(function* () {
		const { config } = build;
		const entrypoint = yield* Effect.tryPromise({
			try: () => validateFunctionEntrypoint(config.build.server),
			catch: (cause) =>
				new FunctionArtifact.Errors.InvalidArtifact({
					message:
						cause instanceof Error
							? cause.message
							: String(cause),
					cause,
				}),
		});
		const hasFunction = entrypoint.ok;
		const routePlan = yield* Effect.tryPromise({
			try: () =>
				inspectRoutes(build, entrypoint, policy.recursive404),
			catch: (cause) =>
				new FunctionArtifact.Errors.InvalidArtifact({
					message:
						cause instanceof Error
							? cause.message
							: String(cause),
					cause,
				}),
		});
		const prepared = yield* policy.prepareArtifacts(
			build,
			routePlan,
			hasFunction,
		);
		return yield* Effect.tryPromise({
			try: () =>
				writeDeploymentManifest(config.outDir, config, {
					deploymentTarget: policy.target,
					...(policy.dependencyStrategy
						? { dependencyStrategy: policy.dependencyStrategy }
						: {}),
					routePlan: prepared.routePlan,
					functions: prepared.functions,
					apiGateway: policy.apiGateway,
					recursive404: policy.recursive404,
					...(policy.functionPartition
						? { functionPartition: policy.functionPartition }
						: {}),
				}),
			catch: (cause) =>
				new Errors.InvalidManifest({
					message:
						cause instanceof Error
							? cause.message
							: String(cause),
					cause,
				}),
		});
	});
}

export function relativeArtifactPath(
	outDir: URL,
	artifact: URL,
): string {
	return relative(fileURLToPath(outDir), fileURLToPath(artifact))
		.split(sep)
		.join("/");
}

interface WriteDeploymentManifestInput {
	deploymentTarget: Target;
	dependencyStrategy?: "bundle" | "install";
	routePlan: RoutePlan;
	functions: FunctionArtifact.PreparationOutput["functions"];
	apiGateway: boolean;
	recursive404: boolean;
	functionPartition?: "shared";
}

async function inspectRoutes(
	build: CompletedBuild,
	entrypoint: Awaited<
		ReturnType<typeof validateFunctionEntrypoint>
	>,
	recursive404: boolean,
): Promise<RoutePlan> {
	const { config } = build;
	const requireEntrypoint = () => {
		if (!entrypoint.ok)
			throw new Error(entrypoint.reason, {
				cause: entrypoint.cause,
			});
	};
	if (registeredOnDemandRoutes(build.resolvedRoutes).length)
		requireEntrypoint();
	const client = config.build.client;
	const clientFiles = await glob(["**/*"], {
		cwd: fileURLToPath(client),
		dot: true,
		onlyFiles: true,
	});
	// A fixed number of reads in flight keeps open file descriptors bounded
	// on sites with many pages.
	const htmlFiles = clientFiles.filter((file) =>
		file.endsWith(".html"),
	);
	const htmlContents: string[] = [];
	let nextHtml = 0;
	await Promise.all(
		Array.from(
			{ length: Math.min(16, htmlFiles.length) },
			async () => {
				while (nextHtml < htmlFiles.length) {
					const index = nextHtml++;
					htmlContents[index] = await readFile(
						join(fileURLToPath(client), htmlFiles[index]!),
						"utf8",
					);
				}
			},
		),
	);
	const clientHtml = new Map(
		htmlFiles.map((file, index) => [file, htmlContents[index]!]),
	);
	const evidence = {
		base: normalizedBase(config.base),
		site: config.site,
		clientDirectory: client,
		clientFiles,
		clientHtml,
		pages: build.pages,
		resolvedRoutes: build.resolvedRoutes,
		emittedAssets: build.emittedAssets,
		hasFunction: entrypoint.ok,
		trailingSlash: config.trailingSlash,
		// Astro writes `/x/` as `x.html` or `x/index.html` by build.format.
		buildFormat: config.build.format,
		// Image evidence scans a 404 page at both slash spellings only where the Manifest maps it.
		recursive404,
		// Without a valid entrypoint, server files are leftovers of an earlier
		// build and are not evidence; client HTML and routes still are.
		hasServerIslands:
			entrypoint.ok &&
			(await hasServerIslandEntries(config.build.server)),
		hasRuntimeImages:
			entrypoint.ok &&
			(await hasRuntimeImageCalls(
				config.build.server,
				build.resolvedRoutes,
				build.routeComponents,
			)),
		imageEndpoint: config.image.endpoint.route,
	};
	if (
		requiredOnDemandRoutes({
			...evidence,
			clientDocuments: clientDocuments(evidence),
		}).length
	)
		requireEntrypoint();
	return reconcileRoutes(evidence);
}

/** Reads emitted island loader entries without executing application code at build time. */
export async function hasServerIslandEntries(
	directory: URL,
): Promise<boolean> {
	const manifests = new Set(
		await glob(["**/*server-island-manifest*.js"], {
			cwd: fileURLToPath(directory),
			onlyFiles: true,
		}),
	);
	// Astro loads the island manifest through `serverIslandMappings` in the
	// entrypoint, so a manualChunks group that renames it is still found.
	const entry = join(fileURLToPath(directory), "index.js");
	const entrySource = await readFile(entry, "utf8").catch(
		() => undefined,
	);
	if (entrySource !== undefined)
		visitSyntax(parseModule(entrySource), (node) => {
			if (
				node.type !== "Property" ||
				!isSyntaxNode(node.key) ||
				!["serverIslandMappings", "serverIslandMap"].includes(
					(node.computed
						? getStaticString(node.key)
						: typeof node.key.name === "string"
							? node.key.name
							: getStaticString(node.key)) ?? "",
				) ||
				!isSyntaxNode(node.value)
			)
				return;
			visitSyntax(node.value, (child) => {
				const reference =
					child.type === "ImportExpression"
						? getStaticString(child.source)
						: undefined;
				if (reference?.startsWith("."))
					manifests.add(
						relative(
							fileURLToPath(directory),
							fileURLToPath(
								new URL(reference, pathToFileURL(entry)),
							),
						)
							.split(sep)
							.join("/"),
					);
			});
		});
	const files = [
		...(entrySource === undefined ? [] : ["index.js"]),
		...manifests,
	];
	const nonEmptyMap = (value: unknown): boolean => {
		if (
			!isSyntaxNode(value) ||
			value.type !== "NewExpression" ||
			!isSyntaxNode(value.callee) ||
			value.callee.type !== "Identifier" ||
			value.callee.name !== "Map" ||
			!Array.isArray(value.arguments)
		)
			return false;
		const entries: unknown = value.arguments[0];
		return (
			isSyntaxNode(entries) &&
			entries.type === "ArrayExpression" &&
			Array.isArray(entries.elements) &&
			entries.elements.length > 0
		);
	};
	for (const file of files) {
		let found = false;
		const syntax = parseModule(
			await readFile(
				join(fileURLToPath(directory), file),
				"utf8",
			),
		);
		// A minifier reuses short names, so a reference is matched to the
		// declaration it is bound to, not to every declaration of that name.
		const binding = readIdentifierBindings(syntax);
		const bindings = new Set<SyntaxNode>();
		const bind = (identifier: SyntaxNode) => {
			const declared = binding(identifier);
			if (declared) bindings.add(declared);
		};
		visitSyntax(syntax, (node) => {
			if (
				node.type === "Property" &&
				isSyntaxNode(node.key) &&
				(node.computed
					? getStaticString(node.key)
					: (node.key.name ?? getStaticString(node.key))) ===
					"serverIslandMap" &&
				isSyntaxNode(node.value)
			) {
				if (nonEmptyMap(node.value)) found = true;
				else if (
					node.value.type === "Identifier" &&
					typeof node.value.name === "string"
				)
					bind(node.value);
			}
			// Astro 7.1.6's separately emitted island manifest exports the map as
			// `serverIslandMap`; a default export is accepted too.
			if (!manifests.has(file)) return;
			if (node.type === "ExportDefaultDeclaration") {
				if (nonEmptyMap(node.declaration)) found = true;
				if (
					isSyntaxNode(node.declaration) &&
					node.declaration.type === "Identifier" &&
					typeof node.declaration.name === "string"
				)
					bind(node.declaration);
			}
			if (
				node.type === "ExportNamedDeclaration" &&
				!node.source &&
				Array.isArray(node.specifiers)
			)
				for (const specifier of node.specifiers as unknown[]) {
					if (
						!isSyntaxNode(specifier) ||
						!isSyntaxNode(specifier.exported) ||
						!["default", "serverIslandMap"].includes(
							typeof specifier.exported.name === "string"
								? specifier.exported.name
								: (getStaticString(specifier.exported) ?? ""),
						) ||
						!isSyntaxNode(specifier.local) ||
						typeof specifier.local.name !== "string"
					)
						continue;
					bind(specifier.local);
				}
		});
		visitSyntax(syntax, (node, ancestors) => {
			if (
				node.type === "VariableDeclarator" &&
				isSyntaxNode(node.id) &&
				typeof node.id.name === "string" &&
				// `var a; var a = new Map(...)` declares one binding, so the
				// declarator is compared through the binding it names. The name
				// alone counts only for a module-level declaration.
				(bindings.has(binding(node.id) ?? node.id) ||
					(/^serverIslandMap(?:\$\d+)?$/.test(node.id.name) &&
						ancestors.every(
							(ancestor) =>
								ancestor.type === "Program" ||
								ancestor.type === "VariableDeclaration" ||
								ancestor.type === "ExportNamedDeclaration",
						))) &&
				nonEmptyMap(node.init)
			)
				found = true;
		});
		if (found) return true;
	}
	return false;
}

export async function writeDeploymentManifest(
	outDir: URL,
	config: AstroConfig,
	input: WriteDeploymentManifestInput,
): Promise<YandexCloudManifestV1> {
	const client = config.build.client;
	const base = normalizedBase(config.base);
	const routes = manifestRoutes(
		input.routePlan,
		input.recursive404,
	);
	const pageFunctionIds = [
		...new Set(
			input.routePlan.routes
				.filter(
					(route) =>
						route.kind === "on-demand" &&
						route.routeKind === "page",
				)
				.map((route) =>
					route.kind === "on-demand" ? route.artifactId : "",
				),
		),
	];
	const manifest = defineDeploymentManifest({
		schemaVersion: 1,
		adapter: { version },
		target: input.deploymentTarget,
		modifiers: {
			apiGateway: input.apiGateway,
			recursive404: input.recursive404,
			...(input.functionPartition
				? { functions: input.functionPartition }
				: {}),
			...(input.dependencyStrategy
				? { dependencyStrategy: input.dependencyStrategy }
				: {}),
		},
		base,
		...(config.build.assetsPrefix !== undefined
			? { assetsPrefix: config.build.assetsPrefix }
			: {}),
		artifacts: {
			client: {
				id: "client:primary",
				path: relativeArtifactPath(outDir, client),
			},
			functions: input.functions.map(
				({ id, path, runtime, entrypoint }) => ({
					id,
					path,
					runtime,
					entrypoint,
				}),
			),
		},
		routes: {
			...routes,
			notFound: routes.notFound.map((scope) => ({
				...scope,
				...(pageFunctionIds.length
					? { functionArtifactIds: pageFunctionIds }
					: {}),
			})),
		},
		...(input.functions.length && !input.apiGateway
			? {
					directInvocation: {
						requestTargetParameter:
							DIRECT_REQUEST_TARGET_PARAMETER,
					},
				}
			: {}),
		...(input.apiGateway
			? { gatewayTemplate: { path: "yandex-api-gateway.json" } }
			: {}),
	});
	const encodedManifest = encodeDeploymentManifest(manifest);
	await mkdir(fileURLToPath(outDir), { recursive: true });
	if (input.apiGateway) {
		await replaceOutputFile(
			outDir,
			"yandex-api-gateway.json",
			`${JSON.stringify(generateApiGatewaySpecificationTemplate(manifest, input.routePlan), null, 2)}\n`,
		);
	}
	await replaceOutputFile(
		outDir,
		"yandex-cloud.json",
		`${JSON.stringify(encodedManifest, null, 2)}\n`,
	);
	return manifest;
}

/** Replaces a generated document, so a linked destination is not written through. */
async function replaceOutputFile(
	outDir: URL,
	name: string,
	contents: string,
): Promise<void> {
	const temporary = new URL(
		`.${name}.${randomUUID()}.tmp`,
		outDir,
	);
	// Created exclusively, so a cleanup after a failed write or rename removes
	// only this attempt's file; the original error stands.
	const handle = await open(temporary, "wx");
	try {
		try {
			await handle.writeFile(contents);
		} finally {
			await handle.close();
		}
		await rename(temporary, new URL(name, outDir));
	} catch (cause) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw cause;
	}
}

function normalizedBase(base: string): string {
	const path = `/${base.replace(/^\/+|\/+$/g, "")}`;
	return path === "/" ? path : path.replace(/\/+$/, "");
}
