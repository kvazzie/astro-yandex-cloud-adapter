import { readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { IntegrationResolvedRoute } from "astro";
import { glob } from "tinyglobby";

import {
	getStaticString,
	isSyntaxNode,
	localModuleReferences,
	parseModule,
	readIdentifierBindings,
	visitSyntax,
	type SyntaxNode,
} from "../../.emittedModules.ts";

/** Finds image calls reachable from runtime routes, excluding registered-only endpoints. */
export async function hasRuntimeImageCalls(
	directory: URL,
	routes: readonly IntegrationResolvedRoute[],
	routeComponents: ReadonlyMap<string, string>,
): Promise<boolean> {
	const components = new Set(
		routes
			.filter(
				(route) =>
					!route.isPrerendered &&
					(route.origin !== "internal" ||
						route.pattern.startsWith("/_actions/")),
			)
			.map(
				(route) =>
					routeComponents.get(route.pattern) ?? route.entrypoint,
			),
	);
	const modules = new Map<
		string,
		{
			syntax: SyntaxNode;
			declarations: Map<string, SyntaxNode>;
		}
	>();
	// Unrelated emitted files only fail the scan when it reaches them.
	const failures = new Map<string, Error>();
	const packageTypes = new Map<string, Promise<unknown>>();
	for (const file of await glob(["**/*.js", "**/*.mjs"], {
		cwd: fileURLToPath(directory),
		onlyFiles: true,
	})) {
		const path = join(fileURLToPath(directory), file);
		const url = pathToFileURL(path).href;
		const source = await readFile(path, "utf8");
		let syntax: SyntaxNode;
		try {
			syntax = parseEmittedModule(
				source,
				file.endsWith(".mjs")
					? "module"
					: await packageType(dirname(path), packageTypes),
			);
		} catch (cause) {
			const failure = new Error(
				`Could not parse emitted module ${file} for runtime image discovery: ${cause instanceof Error ? cause.message : String(cause)}`,
				{ cause },
			);
			// Dispatch maps hold the scan's roots, so they cannot be skipped.
			if (/\b(?:pageMap|serverIslandMap)\b/.test(source))
				throw failure;
			failures.set(url, failure);
			continue;
		}
		modules.set(url, {
			syntax,
			declarations: moduleDeclarations(syntax),
		});
	}

	// An import can reach an extensionless module, which the glob above does not
	// list; loading those first lets wrapper and export analysis include them.
	for (const queue = [...modules.keys()]; queue.length;) {
		const from = queue.pop()!;
		const module = modules.get(from);
		if (!module) continue;
		for (const reference of localModuleReferences(
			module.syntax,
		)) {
			const url = moduleFile(reference, from);
			if (modules.has(url) || failures.has(url)) continue;
			const reached = await extensionlessModule(
				url,
				packageTypes,
			).catch((cause: unknown) => {
				failures.set(
					url,
					cause instanceof Error
						? cause
						: new Error(String(cause)),
				);
				return undefined;
			});
			if (!reached) continue;
			modules.set(url, reached);
			queue.push(url);
		}
	}

	// Dispatch edges are followed only for selected routes, not when their module is scanned.
	const dispatchLoaders = new Set<SyntaxNode>();
	const pending: string[] = [];
	const runtimeLoaderModules: string[] = [];
	// Astro loads the island manifest through `serverIslandMappings`, so a
	// manualChunks group that renames the file is still the manifest.
	const islandManifests = new Set(
		[...modules.keys()].filter((url) =>
			url.includes("server-island-manifest"),
		),
	);
	for (const [url, { syntax }] of modules)
		visitSyntax(syntax, (node) => {
			const key =
				node.type === "Property" ? propertyKey(node) : undefined;
			if (
				(key !== "serverIslandMappings" &&
					key !== "serverIslandMap") ||
				!isSyntaxNode(node.value)
			)
				return;
			visitSyntax(node.value, (child) => {
				const reference =
					child.type === "ImportExpression"
						? getStaticString(child.source)
						: undefined;
				if (reference?.startsWith("."))
					islandManifests.add(moduleFile(reference, url));
			});
		});
	for (const [url, { declarations, syntax }] of modules) {
		// One map can be referenced as both kinds; island entries are kept apart
		// from page selection.
		const dispatchNames = new Map<
			string,
			Set<"page" | "island">
		>();
		const functionDeclarations = new Map<string, SyntaxNode>();
		for (const statement of Array.isArray(syntax.body)
			? (syntax.body as unknown[])
			: []) {
			const node =
				isSyntaxNode(statement) &&
				statement.type === "ExportNamedDeclaration"
					? statement.declaration
					: statement;
			if (
				isSyntaxNode(node) &&
				node.type === "FunctionDeclaration" &&
				isSyntaxNode(node.id) &&
				typeof node.id.name === "string"
			)
				functionDeclarations.set(node.id.name, node);
		}
		const markDispatch = (
			name: string,
			kind: "page" | "island",
		) =>
			dispatchNames.set(
				name,
				new Set([...(dispatchNames.get(name) ?? []), kind]),
			);
		const inlineMaps: {
			kind: "page" | "island";
			init: SyntaxNode;
		}[] = [];
		const binding = readIdentifierBindings(syntax);
		// Redeclarations share one binding, so both sides resolve through it.
		const namesDeclaration = (
			reference: SyntaxNode,
			name: string,
		) => {
			const declared = declarations.get(name)?.id;
			return (
				isSyntaxNode(declared) &&
				binding(reference) === binding(declared)
			);
		};
		// Manifest property names survive identifier minification.
		visitSyntax(syntax, (node, ancestors) => {
			// Astro 7.1.6's separately emitted island manifest exports its map as
			// `serverIslandMap`; a default export is accepted too.
			if (islandManifests.has(url)) {
				const local =
					node.type === "ExportDefaultDeclaration"
						? node.declaration
						: node.type === "ExportSpecifier" &&
							  isSyntaxNode(node.exported) &&
							  ["default", "serverIslandMap"].includes(
									typeof node.exported.name === "string"
										? node.exported.name
										: (getStaticString(node.exported) ?? ""),
							  )
							? node.local
							: undefined;
				if (
					isSyntaxNode(local) &&
					local.type === "Identifier" &&
					typeof local.name === "string" &&
					namesDeclaration(local, local.name)
				)
					markDispatch(local.name, "island");
				// A minifier can inline the map into the default export.
				else if (
					isSyntaxNode(local) &&
					node.type === "ExportDefaultDeclaration"
				)
					inlineMaps.push({ kind: "island", init: local });
			}
			if (node.type !== "Property" || !isSyntaxNode(node.key))
				return;
			const key = propertyKey(node);
			// Astro assigns its runtime loaders in the object that carries `pageMap`;
			// the same names elsewhere do not root the scan.
			const owner = ancestors.at(-1);
			if (
				(key === "middleware" || key === "actions") &&
				owner?.type === "ObjectExpression" &&
				Array.isArray(owner.properties) &&
				owner.properties.some(
					(property: unknown) =>
						isSyntaxNode(property) &&
						property.type === "Property" &&
						propertyKey(property) === "pageMap",
				)
			) {
				const loader =
					isSyntaxNode(node.value) &&
					node.value.type === "Identifier" &&
					typeof node.value.name === "string"
						? declarations.get(node.value.name)?.init
						: node.value;
				if (isSyntaxNode(loader))
					visitSyntax(loader, (child) => {
						const reference =
							child.type === "ImportExpression"
								? getStaticString(child.source)
								: undefined;
						if (reference?.startsWith("."))
							runtimeLoaderModules.push(
								moduleFile(reference, url),
							);
					});
			}
			// A manifest can hold its map inline: `pageMap: new Map([...])`.
			if (
				(key === "pageMap" || key === "serverIslandMap") &&
				isSyntaxNode(node.value) &&
				node.value.type === "NewExpression"
			) {
				inlineMaps.push({
					kind: key === "pageMap" ? "page" : "island",
					init: node.value,
				});
				return;
			}
			if (
				!isSyntaxNode(node.value) ||
				node.value.type !== "Identifier" ||
				typeof node.value.name !== "string"
			)
				return;
			// A minifier reuses short names, so only a value bound to the top-level
			// declaration names that map.
			if (
				(key === "pageMap" || key === "serverIslandMap") &&
				namesDeclaration(node.value, node.value.name)
			)
				markDispatch(
					node.value.name,
					key === "pageMap" ? "page" : "island",
				);
		});
		const maps: { kind: "page" | "island"; init: unknown }[] = [
			...inlineMaps,
		];
		for (const [name, declaration] of declarations) {
			const kinds =
				dispatchNames.get(name) ??
				(/^pageMap(?:\$\d+)?$/.test(name)
					? new Set(["page" as const])
					: /^serverIslandMap(?:\$\d+)?$/.test(name)
						? new Set(["island" as const])
						: new Set<"page" | "island">());
			for (const kind of kinds)
				maps.push({ kind, init: declaration.init });
		}
		for (const { kind, init } of maps) {
			if (
				!isSyntaxNode(init) ||
				init.type !== "NewExpression" ||
				!isSyntaxNode(init.callee) ||
				init.callee.type !== "Identifier" ||
				init.callee.name !== "Map" ||
				!Array.isArray(init.arguments)
			)
				continue;
			const entries: unknown = init.arguments[0];
			if (
				!isSyntaxNode(entries) ||
				!Array.isArray(entries.elements)
			)
				continue;
			for (const entry of entries.elements as unknown[]) {
				if (
					!isSyntaxNode(entry) ||
					!Array.isArray(entry.elements)
				)
					continue;
				const [component, loader] = entry.elements as unknown[];
				if (!isSyntaxNode(component) || !isSyntaxNode(loader))
					continue;
				// A loader can be a function value or a function declaration.
				const selected =
					loader.type === "Identifier" &&
					typeof loader.name === "string"
						? (declarations.get(loader.name)?.init ??
							functionDeclarations.get(loader.name))
						: loader;
				if (!isSyntaxNode(selected)) continue;
				visitSyntax(selected, (node) => {
					if (
						node.type === "ImportExpression" &&
						getStaticString(node.source)?.startsWith(".")
					) {
						dispatchLoaders.add(node);
						if (
							kind === "page" &&
							!components.has(getStaticString(component) ?? "")
						)
							return;
						pending.push(
							moduleFile(getStaticString(node.source)!, url),
						);
					}
				});
			}
		}
	}
	if (components.size || pending.length)
		pending.push(...runtimeLoaderModules);

	// Link the image service wrapper's exported binding to imports in runtime pages.
	// Method/property names are the service protocol; local identifiers may be minified.
	const imageExports = new Map<string, Set<string>>();
	const localImageExports = new Map<string, Set<string>>();
	for (const [url, { syntax, declarations }] of modules) {
		let astroAssets = false;
		visitSyntax(syntax, (node) => {
			if (
				node.type !== "ObjectExpression" ||
				!Array.isArray(node.properties)
			)
				return;
			const properties = new Map(
				node.properties.flatMap((property: unknown) =>
					isSyntaxNode(property) &&
					property.type === "Property" &&
					isSyntaxNode(property.key)
						? [
								[
									property.computed
										? getStaticString(property.key)
										: (property.key.name ??
											getStaticString(property.key)),
									property.value,
								] as const,
							]
						: [],
				),
			);
			const hasString = (value: unknown, key: string): boolean =>
				isSyntaxNode(value) &&
				value.type === "ObjectExpression" &&
				Array.isArray(value.properties) &&
				value.properties.some(
					(property: unknown) =>
						isSyntaxNode(property) &&
						isSyntaxNode(property.key) &&
						(property.key.name ??
							getStaticString(property.key)) === key &&
						getStaticString(property.value) !== undefined,
				);
			if (
				hasString(properties.get("endpoint"), "route") &&
				hasString(properties.get("service"), "entrypoint")
			)
				astroAssets = true;
		});
		if (!astroAssets || !Array.isArray(syntax.body)) continue;
		// Only Astro's image service answers getURL here: getImage binds it as
		// `const service = await getConfiguredImageService()`, whose getter reads
		// globalThis.astroAsset.imageService. Bindings survive minified names.
		const serviceBinding = readIdentifierBindings(syntax);
		const declarators = new Map<SyntaxNode, SyntaxNode>();
		visitSyntax(syntax, (node) => {
			if (
				node.type === "VariableDeclarator" &&
				isSyntaxNode(node.id)
			)
				declarators.set(node.id, node);
		});
		const readsImageService = (node: SyntaxNode) => {
			let reads = false;
			visitSyntax(node, (child) => {
				if (
					child.type === "MemberExpression" &&
					getterName(child) === "imageService" &&
					isSyntaxNode(child.object) &&
					child.object.type === "MemberExpression" &&
					getterName(child.object) === "astroAsset"
				)
					reads = true;
			});
			return reads;
		};
		const serviceGetters = new Set<SyntaxNode>();
		for (const statement of syntax.body as unknown[]) {
			const node =
				isSyntaxNode(statement) &&
				statement.type === "ExportNamedDeclaration"
					? statement.declaration
					: statement;
			if (!isSyntaxNode(node)) continue;
			if (
				node.type === "FunctionDeclaration" &&
				isSyntaxNode(node.id) &&
				readsImageService(node)
			)
				serviceGetters.add(node.id);
			if (
				node.type === "VariableDeclaration" &&
				Array.isArray(node.declarations)
			)
				for (const declarator of node.declarations as unknown[])
					if (
						isSyntaxNode(declarator) &&
						isSyntaxNode(declarator.id) &&
						isSyntaxNode(declarator.init) &&
						(declarator.init.type ===
							"ArrowFunctionExpression" ||
							declarator.init.type === "FunctionExpression") &&
						readsImageService(declarator.init)
					)
						serviceGetters.add(declarator.id);
		}
		const fromServiceGetter = (value: unknown): boolean => {
			const call =
				isSyntaxNode(value) && value.type === "AwaitExpression"
					? value.argument
					: value;
			if (
				!isSyntaxNode(call) ||
				call.type !== "CallExpression" ||
				!isSyntaxNode(call.callee) ||
				call.callee.type !== "Identifier"
			)
				return false;
			const getter = serviceBinding(call.callee);
			return getter !== undefined && serviceGetters.has(getter);
		};
		const callsImageService = (callee: SyntaxNode): boolean => {
			if (
				callee.type !== "MemberExpression" ||
				getterName(callee) !== "getURL" ||
				!isSyntaxNode(callee.object)
			)
				return false;
			const receiver = callee.object;
			if (receiver.type !== "Identifier")
				return fromServiceGetter(receiver);
			const declared = serviceBinding(receiver);
			const declarator =
				declared === undefined
					? undefined
					: declarators.get(declared);
			return (
				declarator !== undefined &&
				fromServiceGetter(declarator.init)
			);
		};
		const functions = new Set<string>();
		const exported = new Set<string>();
		for (const statement of syntax.body as unknown[]) {
			const node =
				isSyntaxNode(statement) &&
				(statement.type === "ExportNamedDeclaration" ||
					statement.type === "ExportDefaultDeclaration")
					? statement.declaration
					: statement;
			// `export default (x) => service.getURL(x)` exports a wrapper by value.
			if (
				!isSyntaxNode(node) ||
				!(
					node.type === "FunctionDeclaration" ||
					(isSyntaxNode(statement) &&
						statement.type === "ExportDefaultDeclaration" &&
						(node.type === "ArrowFunctionExpression" ||
							node.type === "FunctionExpression"))
				)
			)
				continue;
			let callsService = false;
			visitSyntax(node, (child) => {
				if (
					child.type === "CallExpression" &&
					isSyntaxNode(child.callee) &&
					callsImageService(child.callee)
				)
					callsService = true;
			});
			if (!callsService) continue;
			// `export default function (x) {}` has no local name to call it by.
			if (
				isSyntaxNode(statement) &&
				statement.type === "ExportDefaultDeclaration"
			)
				exported.add("default");
			if (
				isSyntaxNode(node.id) &&
				typeof node.id.name === "string"
			)
				functions.add(node.id.name);
		}
		// A function value that calls a wrapper is a wrapper; a call evaluated at
		// module load, such as `const image = getImage({})`, is a runtime call.
		// Wrapper status flows through calls whatever order the values come in.
		const candidates: [string, SyntaxNode][] = [];
		for (const [name, declaration] of declarations)
			if (
				isSyntaxNode(declaration.init) &&
				(declaration.init.type === "ArrowFunctionExpression" ||
					declaration.init.type === "FunctionExpression")
			)
				candidates.push([name, declaration.init]);
		// A call counts only when it reaches the module-level wrapper, not a
		// parameter or local of the same name.
		const callBinding = readIdentifierBindings(syntax);
		const moduleLevel = topLevelBindings(syntax);
		const callsWrapper = (callee: SyntaxNode) => {
			const declared = callBinding(callee);
			return (
				typeof callee.name === "string" &&
				functions.has(callee.name) &&
				declared !== undefined &&
				moduleLevel.has(declared)
			);
		};
		for (let grew = true; grew;) {
			grew = false;
			for (const [name, node] of candidates) {
				if (functions.has(name)) continue;
				let wraps = false;
				visitSyntax(node, (child) => {
					if (
						child.type === "CallExpression" &&
						isSyntaxNode(child.callee) &&
						(callsWrapper(child.callee) ||
							// `const image = (x) => service.getURL(x)` calls the service itself.
							callsImageService(child.callee))
					)
						wraps = true;
				});
				if (wraps) {
					functions.add(name);
					grew = true;
				}
			}
		}
		for (const node of syntax.body as unknown[]) {
			// `export default image` exports a local wrapper by value.
			if (
				isSyntaxNode(node) &&
				node.type === "ExportDefaultDeclaration" &&
				isSyntaxNode(node.declaration) &&
				node.declaration.type === "Identifier" &&
				typeof node.declaration.name === "string" &&
				functions.has(node.declaration.name)
			)
				exported.add("default");
			// `export { a as b } from "./x"` names x's `a`; the forwarding pass classifies it.
			if (
				!isSyntaxNode(node) ||
				node.type !== "ExportNamedDeclaration" ||
				node.source
			)
				continue;
			const declared = new Set<string>();
			if (isSyntaxNode(node.declaration)) {
				declarePatternNames(node.declaration.id, declared);
				if (Array.isArray(node.declaration.declarations))
					for (const declarator of node.declaration
						.declarations as unknown[])
						if (isSyntaxNode(declarator))
							declarePatternNames(declarator.id, declared);
			}
			for (const name of declared)
				if (functions.has(name)) exported.add(name);
			if (!Array.isArray(node.specifiers)) continue;
			for (const specifier of node.specifiers as unknown[]) {
				if (
					!isSyntaxNode(specifier) ||
					!isSyntaxNode(specifier.local) ||
					typeof specifier.local.name !== "string" ||
					!functions.has(specifier.local.name) ||
					!isSyntaxNode(specifier.exported)
				)
					continue;
				const name =
					specifier.exported.name ??
					getStaticString(specifier.exported);
				if (typeof name === "string") {
					exported.add(name);
				}
			}
		}
		if (exported.size) imageExports.set(url, exported);
		// Same-module calls reach a wrapper whether or not the module exports it.
		if (functions.size) localImageExports.set(url, functions);
	}
	// Forwarding modules keep the wrapper's identity under their own export names.
	const nameOf = (node: unknown): string | undefined =>
		isSyntaxNode(node)
			? typeof node.name === "string"
				? node.name
				: getStaticString(node)
			: undefined;
	// A module's explicit exports take precedence over names from `export *`.
	const explicitExports = new Map<string, Set<string>>();
	for (const [url, { syntax }] of modules) {
		const names = new Set<string>();
		for (const node of Array.isArray(syntax.body)
			? (syntax.body as unknown[])
			: []) {
			if (!isSyntaxNode(node)) continue;
			if (node.type === "ExportDefaultDeclaration")
				names.add("default");
			if (node.type === "ExportAllDeclaration") {
				const exported = nameOf(node.exported);
				if (exported) names.add(exported);
			}
			if (node.type !== "ExportNamedDeclaration") continue;
			const declaration = node.declaration;
			if (isSyntaxNode(declaration)) {
				if (Array.isArray(declaration.declarations))
					for (const declarator of declaration.declarations as unknown[])
						if (isSyntaxNode(declarator))
							declarePatternNames(declarator.id, names);
				declarePatternNames(declaration.id, names);
			}
			for (const specifier of Array.isArray(node.specifiers)
				? (node.specifiers as unknown[])
				: []) {
				const exported = isSyntaxNode(specifier)
					? nameOf(specifier.exported)
					: undefined;
				if (exported) names.add(exported);
			}
		}
		explicitExports.set(url, names);
	}
	// ESM leaves a name that two `export *` sources provide from different
	// bindings out of the namespace, so it supplies no wrapper.
	const ambiguous = Symbol("ambiguous export");
	const resolveExport = (
		url: string,
		name: string,
		seen = new Set<string>(),
	): string | typeof ambiguous | undefined => {
		const key = `${url}\0${name}`;
		if (seen.has(key)) return undefined;
		seen.add(key);
		const body = modules.get(url)?.syntax.body;
		if (!Array.isArray(body)) return undefined;
		const fromSource = (node: SyntaxNode, imported: string) => {
			const reference = getStaticString(node.source);
			if (reference === undefined) return undefined;
			return reference.startsWith(".")
				? resolveExport(
						moduleFile(reference, url),
						imported,
						seen,
					)
				: `${reference}#${imported}`;
		};
		const stars: SyntaxNode[] = [];
		for (const node of body as unknown[]) {
			if (!isSyntaxNode(node)) continue;
			// A named default function or class shares its binding with any other
			// export of that name; an anonymous one or an expression has its own.
			if (
				node.type === "ExportDefaultDeclaration" &&
				name === "default"
			)
				return isSyntaxNode(node.declaration) &&
					(node.declaration.type === "FunctionDeclaration" ||
						node.declaration.type === "ClassDeclaration") &&
					isSyntaxNode(node.declaration.id) &&
					typeof node.declaration.id.name === "string"
					? `${url}#${node.declaration.id.name}`
					: `${url}#default`;
			if (node.type === "ExportAllDeclaration") {
				if (!node.exported) stars.push(node);
				else if (nameOf(node.exported) === name)
					return `${url}#*${name}`;
				continue;
			}
			if (node.type !== "ExportNamedDeclaration") continue;
			if (isSyntaxNode(node.declaration)) {
				const declared = new Set<string>();
				if (Array.isArray(node.declaration.declarations))
					for (const declarator of node.declaration
						.declarations as unknown[])
						if (isSyntaxNode(declarator))
							declarePatternNames(declarator.id, declared);
				declarePatternNames(node.declaration.id, declared);
				if (declared.has(name)) return `${url}#${name}`;
			}
			for (const specifier of Array.isArray(node.specifiers)
				? (node.specifiers as unknown[])
				: []) {
				if (
					!isSyntaxNode(specifier) ||
					nameOf(specifier.exported) !== name
				)
					continue;
				const local = nameOf(specifier.local) ?? name;
				if (node.source) return fromSource(node, local);
				// A re-exported import names the binding of the module it came from.
				for (const statement of body as unknown[]) {
					if (
						!isSyntaxNode(statement) ||
						statement.type !== "ImportDeclaration" ||
						!Array.isArray(statement.specifiers)
					)
						continue;
					for (const imported of statement.specifiers as unknown[]) {
						if (
							!isSyntaxNode(imported) ||
							nameOf(imported.local) !== local
						)
							continue;
						if (imported.type === "ImportNamespaceSpecifier")
							return `${url}#*${local}`;
						return fromSource(
							statement,
							imported.type === "ImportDefaultSpecifier"
								? "default"
								: (nameOf(imported.imported) ?? local),
						);
					}
				}
				return `${url}#${local}`;
			}
		}
		if (name === "default") return undefined;
		// A package's star exports are unknown, except astro:assets' getImage.
		const origins = new Set(
			stars
				.map((node) => {
					const reference = getStaticString(node.source);
					return reference?.startsWith(".")
						? fromSource(node, name)
						: reference === "astro:assets" && name === "getImage"
							? `${reference}#${name}`
							: undefined;
				})
				.filter((origin) => origin !== undefined),
		);
		if (origins.has(ambiguous) || origins.size > 1)
			return ambiguous;
		return [...origins][0];
	};
	for (let changed = true; changed;) {
		changed = false;
		for (const [url, { syntax }] of modules) {
			if (!Array.isArray(syntax.body)) continue;
			const sourceExports = (node: SyntaxNode) => {
				const reference = getStaticString(node.source);
				return reference === "astro:assets"
					? new Set(["getImage"])
					: reference?.startsWith(".")
						? imageExports.get(moduleFile(reference, url))
						: undefined;
			};
			const imported = new Set<string>();
			for (const node of syntax.body as unknown[]) {
				if (
					!isSyntaxNode(node) ||
					node.type !== "ImportDeclaration" ||
					!Array.isArray(node.specifiers)
				)
					continue;
				const source = sourceExports(node);
				for (const specifier of node.specifiers as unknown[])
					if (
						isSyntaxNode(specifier) &&
						((specifier.type === "ImportSpecifier" &&
							source?.has(nameOf(specifier.imported) ?? "")) ||
							(specifier.type === "ImportDefaultSpecifier" &&
								source?.has("default")))
					)
						imported.add(nameOf(specifier.local) ?? "");
			}
			const forwarded = new Set(imageExports.get(url));
			const size = forwarded.size;
			for (const node of syntax.body as unknown[]) {
				if (!isSyntaxNode(node)) continue;
				// `export default getImage` forwards an imported wrapper.
				if (
					node.type === "ExportDefaultDeclaration" &&
					isSyntaxNode(node.declaration) &&
					node.declaration.type === "Identifier" &&
					imported.has(nameOf(node.declaration) ?? "")
				)
					forwarded.add("default");
				if (
					node.type === "ExportAllDeclaration" &&
					!node.exported
				)
					for (const name of sourceExports(node) ?? [])
						if (
							name !== "default" &&
							!explicitExports.get(url)?.has(name) &&
							resolveExport(url, name) !== ambiguous
						)
							forwarded.add(name);
				if (
					node.type !== "ExportNamedDeclaration" ||
					!Array.isArray(node.specifiers)
				)
					continue;
				const source = node.source
					? sourceExports(node)
					: imported;
				for (const specifier of node.specifiers as unknown[]) {
					if (!isSyntaxNode(specifier)) continue;
					const exported = nameOf(specifier.exported);
					if (
						exported &&
						source?.has(nameOf(specifier.local) ?? "")
					)
						forwarded.add(exported);
				}
			}
			if (forwarded.size !== size) {
				imageExports.set(url, forwarded);
				changed = true;
			}
		}
	}

	const visited = new Set<string>();
	while (pending.length) {
		const url = pending.pop()!;
		if (visited.has(url)) continue;
		visited.add(url);
		const failure = failures.get(url);
		if (failure) throw failure;
		const module =
			modules.get(url) ??
			(await extensionlessModule(url, packageTypes));
		if (!module) continue;
		let imageCall = false;
		// Calls are matched by declaration, so a shadowing local does not count.
		const localNames =
			localImageExports.get(url) ?? new Set<string>();
		const bindings = new Set<SyntaxNode>();
		const namespaces = new Map<
			SyntaxNode,
			ReadonlySet<string>
		>();
		visitSyntax(module.syntax, (node) => {
			if (
				node.type !== "ImportDeclaration" ||
				!Array.isArray(node.specifiers)
			)
				return;
			const reference = getStaticString(node.source);
			const exported =
				reference === "astro:assets"
					? new Set(["getImage"])
					: reference?.startsWith(".")
						? imageExports.get(moduleFile(reference, url))
						: undefined;
			if (!exported) return;
			for (const specifier of node.specifiers as unknown[]) {
				if (
					!isSyntaxNode(specifier) ||
					!isSyntaxNode(specifier.local) ||
					typeof specifier.local.name !== "string"
				)
					continue;
				if (specifier.type === "ImportNamespaceSpecifier") {
					namespaces.set(specifier.local, exported);
					continue;
				}
				// A default import names the export "default".
				if (specifier.type === "ImportDefaultSpecifier") {
					if (exported.has("default"))
						bindings.add(specifier.local);
					continue;
				}
				if (!isSyntaxNode(specifier.imported)) continue;
				const name =
					specifier.imported.name ??
					getStaticString(specifier.imported);
				if (typeof name === "string" && exported.has(name))
					bindings.add(specifier.local);
			}
		});
		const identifierBinding = readIdentifierBindings(
			module.syntax,
		);
		const topLevel = topLevelBindings(module.syntax);
		// A call inside a wrapper's own declaration runs only when that wrapper is called.
		// Declarations are compared by node, so a nested binding that shadows a wrapper
		// name is not mistaken for the wrapper.
		const wrapperDeclarations = new Set<SyntaxNode>();
		for (const statement of Array.isArray(module.syntax.body)
			? (module.syntax.body as unknown[])
			: []) {
			const declaration =
				isSyntaxNode(statement) &&
				(statement.type === "ExportNamedDeclaration" ||
					statement.type === "ExportDefaultDeclaration")
					? statement.declaration
					: statement;
			if (
				isSyntaxNode(declaration) &&
				declaration.type === "FunctionDeclaration" &&
				isSyntaxNode(declaration.id) &&
				typeof declaration.id.name === "string" &&
				localNames.has(declaration.id.name)
			)
				wrapperDeclarations.add(declaration);
		}
		for (const name of localNames) {
			const declarator = module.declarations.get(name);
			if (declarator) wrapperDeclarations.add(declarator);
		}
		const insideWrapper = (ancestors: SyntaxNode[]) =>
			ancestors.some((ancestor) =>
				wrapperDeclarations.has(ancestor),
			);
		visitSyntax(module.syntax, (node, ancestors) => {
			if (
				node.type !== "CallExpression" ||
				!isSyntaxNode(node.callee) ||
				insideWrapper(ancestors)
			)
				return;
			const callee = node.callee;
			if (
				callee.type === "Identifier" &&
				typeof callee.name === "string"
			) {
				// Only bindings linked to the recognized wrapper count; the name `getImage` is not evidence.
				const declaration = identifierBinding(callee);
				imageCall ||=
					declaration !== undefined &&
					(bindings.has(declaration) ||
						(topLevel.has(declaration) &&
							localNames.has(callee.name)));
			} else if (
				callee.type === "MemberExpression" &&
				isSyntaxNode(callee.object) &&
				callee.object.type === "Identifier" &&
				typeof callee.object.name === "string" &&
				isSyntaxNode(callee.property)
			) {
				// Static bracket access names the same export; dynamic keys stay unclassified.
				const property = callee.computed
					? getStaticString(callee.property)
					: callee.property.name;
				const declaration = identifierBinding(callee.object);
				imageCall ||=
					typeof property === "string" &&
					declaration !== undefined &&
					namespaces.get(declaration)?.has(property) === true;
			}
		});
		if (imageCall) return true;
		pending.push(
			...localModuleReferences(
				module.syntax,
				dispatchLoaders,
			).map((reference) => moduleFile(reference, url)),
		);
	}
	return false;
}

/** Reads a property key as written in the source. */
function propertyKey(property: SyntaxNode): unknown {
	const key = property.key;
	if (!isSyntaxNode(key)) return undefined;
	// A computed key counts only when it is a string literal or a template
	// without substitutions.
	return property.computed
		? getStaticString(key)
		: (key.name ?? key.value);
}

/**
 * Node.js loads `./a.mjs?x#y` from the file `a.mjs`, so the scan keys modules
 * by file. Encoded filename characters such as `%3F` stay in the path.
 */
function moduleFile(reference: string, parent: string): string {
	const url = new URL(reference, parent);
	url.search = "";
	url.hash = "";
	// Node loads `./%70age.mjs` from page.mjs, so escapes are compared decoded.
	try {
		return pathToFileURL(fileURLToPath(url)).href;
	} catch {
		// An escaped separator such as %2F names no file.
		return url.href;
	}
}

/**
 * Parses an extensionless module that a fixed import reaches; Node loads it
 * in its package's format. A file that is not there or not a regular file is
 * not a module.
 */
async function extensionlessModule(
	url: string,
	packageTypes: Map<string, Promise<unknown>>,
): Promise<
	| { syntax: SyntaxNode; declarations: Map<string, SyntaxNode> }
	| undefined
> {
	let path: string;
	try {
		path = fileURLToPath(url);
	} catch {
		// An escaped separator such as %2F names no file; a page can still catch
		// the failed import.
		return undefined;
	}
	if (extname(path) !== "") return undefined;
	const info = await stat(path).catch(() => undefined);
	if (!info?.isFile()) return undefined;
	const source = await readFile(path, "utf8");
	try {
		const syntax = parseEmittedModule(
			source,
			await packageType(dirname(path), packageTypes),
		);
		return { syntax, declarations: moduleDeclarations(syntax) };
	} catch (cause) {
		throw new Error(
			`Could not parse emitted module ${path} for runtime image discovery: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		);
	}
}

/** Parses a file in the format Node.js would load it with. */
function parseEmittedModule(
	source: string,
	format: unknown,
): SyntaxNode {
	if (format === "module") return parseModule(source);
	if (format === "commonjs")
		return parseModule(source, "commonjs");
	// Without a package type, Node.js 22 detects ESM syntax in a `.js` file.
	try {
		return parseModule(source, "commonjs");
	} catch {
		return parseModule(source);
	}
}

/** Reads the nearest package.json `type`, as Node.js resolves a `.js` file's format. */
function packageType(
	directory: string,
	cache: Map<string, Promise<unknown>>,
): Promise<unknown> {
	let type = cache.get(directory);
	if (!type) {
		type = readFile(
			join(directory, "package.json"),
			"utf8",
		).then(
			(contents) => {
				try {
					return (JSON.parse(contents) as { type?: unknown })
						.type;
				} catch {
					return undefined;
				}
			},
			() =>
				dirname(directory) === directory ||
				basename(directory) === "node_modules"
					? undefined
					: packageType(dirname(directory), cache),
		);
		cache.set(directory, type);
	}
	return type;
}

/** Adds the names a binding pattern declares, skipping default-value references. */
function declarePatternNames(
	pattern: unknown,
	names: Set<string>,
): void {
	if (!isSyntaxNode(pattern)) return;
	if (
		pattern.type === "Identifier" &&
		typeof pattern.name === "string"
	)
		names.add(pattern.name);
	else if (pattern.type === "AssignmentPattern")
		declarePatternNames(pattern.left, names);
	else if (pattern.type === "RestElement")
		declarePatternNames(pattern.argument, names);
	else if (
		pattern.type === "ArrayPattern" &&
		Array.isArray(pattern.elements)
	)
		for (const element of pattern.elements as unknown[])
			declarePatternNames(element, names);
	else if (
		pattern.type === "ObjectPattern" &&
		Array.isArray(pattern.properties)
	)
		for (const property of pattern.properties as unknown[])
			if (isSyntaxNode(property))
				declarePatternNames(
					property.type === "RestElement"
						? property.argument
						: property.value,
					names,
				);
}

/** Reads the declaration nodes of a module's top-level bindings. */
function topLevelBindings(program: SyntaxNode): Set<SyntaxNode> {
	const declarations = new Set<SyntaxNode>();
	// Identifiers in default values are references, which a lookup never returns.
	const declare = (pattern: unknown) => {
		if (isSyntaxNode(pattern))
			visitSyntax(pattern, (node) => {
				if (node.type === "Identifier") declarations.add(node);
			});
	};
	for (const statement of Array.isArray(program.body)
		? (program.body as unknown[])
		: []) {
		if (!isSyntaxNode(statement)) continue;
		const declaration =
			statement.type === "ExportNamedDeclaration" ||
			statement.type === "ExportDefaultDeclaration"
				? statement.declaration
				: statement;
		if (!isSyntaxNode(declaration)) continue;
		if (
			declaration.type === "FunctionDeclaration" ||
			declaration.type === "ClassDeclaration"
		)
			declare(declaration.id);
		if (
			declaration.type === "VariableDeclaration" &&
			Array.isArray(declaration.declarations)
		)
			for (const declarator of declaration.declarations as unknown[])
				if (isSyntaxNode(declarator)) declare(declarator.id);
	}
	return declarations;
}

/** A member call's static property name; `x[getURL]` reads a variable, not `getURL`. */
function getterName(callee: SyntaxNode): string | undefined {
	if (!isSyntaxNode(callee.property)) return undefined;
	return callee.computed
		? getStaticString(callee.property)
		: typeof callee.property.name === "string"
			? callee.property.name
			: undefined;
}

/** Indexes a module's top-level variable declarators by name. */
function moduleDeclarations(
	syntax: SyntaxNode,
): Map<string, SyntaxNode> {
	const declarations = new Map<string, SyntaxNode>();
	if (Array.isArray(syntax.body)) {
		for (const statement of syntax.body as unknown[]) {
			if (!isSyntaxNode(statement)) continue;
			const declaration =
				statement.type === "ExportNamedDeclaration"
					? statement.declaration
					: statement;
			if (
				!isSyntaxNode(declaration) ||
				declaration.type !== "VariableDeclaration" ||
				!Array.isArray(declaration.declarations)
			)
				continue;
			for (const node of declaration.declarations as unknown[]) {
				if (
					isSyntaxNode(node) &&
					node.type === "VariableDeclarator" &&
					isSyntaxNode(node.id) &&
					typeof node.id.name === "string"
				) {
					// `var a; var a = x` declares one binding; the initializer
					// carries its value, and a later bare `var a` does not reset it.
					const earlier = declarations.get(node.id.name);
					if (!earlier || (!earlier.init && node.init))
						declarations.set(node.id.name, node);
				}
			}
		}
	}
	return declarations;
}
