import { constants } from "node:buffer";
import { readFile, stat } from "node:fs/promises";
import {
	basename,
	extname,
	join,
	relative,
	sep,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Comment } from "acorn";
import { glob } from "tinyglobby";
import type { RoutePlan } from "../../mandatory/ArtifactGeneration/RouteRequirements";
import type {
	FunctionArtifactBuild,
	FunctionArtifactDescriptor,
	FunctionArtifactPolicy,
	PlannedFile,
} from "./.types.ts";
import {
	isSyntaxNode,
	parseModule,
	visitSyntax,
	type SyntaxNode,
} from "../../.emittedModules.ts";

/** Keeps the complete native App; per-route pruning was retired in ADR 0013. */
export async function readFunctionOutput(
	build: FunctionArtifactBuild,
	routePlan: RoutePlan,
): Promise<
	| {
			artifact: FunctionArtifactDescriptor;
			files: PlannedFile[];
	  }
	| undefined
> {
	if (
		!routePlan.routes.some((route) => route.kind === "on-demand")
	)
		return undefined;
	const directory = build.config.build.server;
	const files: PlannedFile[] = [];
	for (const path of await glob(["**/*"], {
		cwd: fileURLToPath(directory),
		dot: true,
		onlyFiles: true,
	})) {
		const from = pathToFileURL(
			join(fileURLToPath(directory), path),
		);
		// An extensionless file may be a module, but one longer than a string can
		// hold is not one Node can load, so it stays an asset.
		const readable =
			extname(path) !== "" ||
			(await stat(from)).size <= constants.MAX_STRING_LENGTH;
		files.push(
			(/\.m?js$/.test(path) ||
				extname(path) === "" ||
				basename(path) === "package.json") &&
				readable
				? { path, from, contents: await readFile(from, "utf8") }
				: { path, from },
		);
	}
	if (!files.some((file) => file.path === "index.js"))
		throw new Error(
			"Astro did not emit the expected Function Artifact entrypoint index.js.",
		);
	return {
		artifact: {
			id: "function:shared",
			path: relative(
				fileURLToPath(build.config.outDir),
				fileURLToPath(directory),
			)
				.split(sep)
				.join("/"),
			directory,
			runtime: "nodejs22",
			entrypoint: "index.handler",
		},
		files,
	};
}

const wrapperMarker =
	"/* @astro-yandex-cloud/adapter: 404 policy wrapper */";

/** Reads an export or import name spelled as an identifier or a string literal. */
function moduleExportName(node: unknown): string | undefined {
	if (!isSyntaxNode(node)) return undefined;
	if (
		node.type === "Identifier" &&
		typeof node.name === "string"
	)
		return node.name;
	if (node.type === "Literal" && typeof node.value === "string")
		return node.value;
	return undefined;
}

/** Names the bindings a declaration pattern declares, skipping defaults and computed keys. */
function patternBindings(pattern: unknown): string[] {
	if (!isSyntaxNode(pattern)) return [];
	switch (pattern.type) {
		case "Identifier":
			return typeof pattern.name === "string"
				? [pattern.name]
				: [];
		case "AssignmentPattern":
			return patternBindings(pattern.left);
		case "RestElement":
			return patternBindings(pattern.argument);
		case "ArrayPattern":
			return Array.isArray(pattern.elements)
				? pattern.elements.flatMap(patternBindings)
				: [];
		case "ObjectPattern":
			return Array.isArray(pattern.properties)
				? pattern.properties.flatMap((property: unknown) =>
						isSyntaxNode(property)
							? patternBindings(
									property.type === "RestElement"
										? property.argument
										: property.value,
								)
							: [],
					)
				: [];
		default:
			return [];
	}
}

/** Computes a wrapped handler without changing the emitted file. */
export function wrapFunctionPolicy(
	source: string,
	policy: Omit<FunctionArtifactPolicy, "artifactDirectory">,
	/** The artifact root relative to the wrapped module, ending in `/`. */
	artifactDirectory = "./",
): string {
	const comments: Comment[] = [];
	const program = parseModule(source, "module", comments);
	// A prepared entrypoint carries the marker comment; a binding name or the
	// same text inside a string literal proves nothing.
	if (
		comments.some(
			(comment) =>
				comment.type === "Block" &&
				`/*${comment.value}*/` === wrapperMarker,
		)
	)
		throw new Error(
			"The emitted handler export is missing or already wrapped.",
		);
	let handlerName: string | undefined;
	// A function declaration or import is readable before the module runs; a
	// variable or class handler is not, and its wrapper must not be either.
	let initializedLate = false;
	// Where the original handler's declaring statement ends.
	let initializedAt: number | undefined;
	// Identifiers may use escapes, so compare decoded names as well as source text.
	const identifiers = new Set<string>();
	visitSyntax(program, (node) => {
		if (
			node.type === "Identifier" &&
			typeof node.name === "string"
		)
			identifiers.add(node.name);
	});
	const unusedName = (base: string) => {
		let name = base;
		while (source.includes(name) || identifiers.has(name))
			name += "_";
		return name;
	};
	const wrapperName = unusedName("__yandexArtifactHandler");
	const urlName = unusedName("__yandexArtifactURL");
	// One generated rest parameter cannot shadow the original handler binding.
	const argumentsName = unusedName("__yandexArtifactArguments");
	const edits: Array<{
		start: number;
		end: number;
		value: string;
	}> = [];
	const trailingExports: string[] = [];
	visitSyntax(program, (node) => {
		if (node.type !== "ExportNamedDeclaration") return;
		// An inline declaration stays local, and the wrapper takes its export name.
		const declaration = node.declaration;
		if (isSyntaxNode(declaration)) {
			const names: string[] = [];
			if (
				declaration.type === "FunctionDeclaration" ||
				declaration.type === "ClassDeclaration"
			) {
				if (isSyntaxNode(declaration.id))
					names.push(String(declaration.id.name));
			} else if (
				declaration.type === "VariableDeclaration" &&
				Array.isArray(declaration.declarations)
			)
				for (const declarator of declaration.declarations as unknown[])
					if (isSyntaxNode(declarator))
						names.push(...patternBindings(declarator.id));
			if (!names.includes("handler")) return;
			handlerName = "handler";
			initializedLate =
				declaration.type !== "FunctionDeclaration";
			initializedAt = node.end;
			edits.push({
				start: node.start,
				end: declaration.start,
				value: "",
			});
			const others = names.filter((name) => name !== "handler");
			if (others.length)
				trailingExports.push(`export { ${others.join(", ")} };`);
			trailingExports.push(
				`export { ${wrapperName} as handler };`,
			);
			return;
		}
		if (!Array.isArray(node.specifiers)) return;
		for (const specifier of node.specifiers as unknown[]) {
			if (
				isSyntaxNode(specifier) &&
				moduleExportName(specifier.exported) === "handler" &&
				isSyntaxNode(specifier.local) &&
				moduleExportName(specifier.local) !== undefined
			) {
				// A string-literal local name appears only in a re-export, which is renamed below.
				handlerName = moduleExportName(specifier.local);
				if (isSyntaxNode(node.source)) {
					handlerName = unusedName("__yandexOriginalHandler");
					const imported = source.slice(
						specifier.local.start,
						specifier.local.end,
					);
					const moduleSource = source.slice(
						node.source.start,
						node.source.end,
					);
					const suffix = source.slice(node.source.end, node.end);
					const others = (node.specifiers as unknown[]).flatMap(
						(other) =>
							isSyntaxNode(other) && other !== specifier
								? [source.slice(other.start, other.end)]
								: [],
					);
					edits.push({
						start: node.start,
						end: node.end,
						value:
							`import { ${imported} as ${handlerName} } from ${moduleSource}${suffix}\n` +
							(others.length
								? `export { ${others.join(", ")} } from ${moduleSource}${suffix}\n`
								: "") +
							`export { ${wrapperName} as handler };`,
					});
					continue;
				}
				edits.push({
					start: specifier.start,
					end: specifier.end,
					value: `${wrapperName} as handler`,
				});
				initializedLate = !hoistedBinding(
					program,
					handlerName ?? "",
				);
				initializedAt = declaringStatementEnd(
					program,
					handlerName ?? "",
				);
			}
		}
	});
	if (!handlerName)
		throw new Error(
			"The emitted handler export is missing or already wrapped.",
		);
	const serialized = JSON.stringify(policy);
	// A hoisted declaration is initialized at link time, so cyclic importers can
	// read the export early, as they can the original function. A variable
	// handler's wrapper is assigned right after the statement that initializes
	// the original, so code that runs later already sees it, and the export is
	// undefined only while the original is not yet initialized either.
	const call =
		`(...${argumentsName}) { return ` +
		`${handlerName}(${argumentsName}[0], ${argumentsName}[1], ${argumentsName}[2], {...${serialized}, artifactDirectory: new ${urlName}(${JSON.stringify(artifactDirectory)}, import.meta.url)}); }`;
	if (initializedLate)
		edits.push({
			start: initializedAt ?? source.length,
			end: initializedAt ?? source.length,
			value: `\n${wrapperName} = function ${call};`,
		});
	const wrapper =
		`\n${wrapperMarker}\nimport { URL as ${urlName} } from "node:url";\n` +
		(initializedLate
			? `var ${wrapperName};\n`
			: `function ${wrapperName}${call}\n`);
	return (
		applyEdits(source, edits) +
		wrapper +
		trailingExports.map((line) => `${line}\n`).join("")
	);
}

/** Applies non-overlapping AST edits from the end to preserve original offsets. */
function applyEdits(
	source: string,
	edits: Array<{ start: number; end: number; value: string }>,
): string {
	for (const edit of edits.sort((a, b) => b.start - a.start)) {
		source =
			source.slice(0, edit.start) +
			edit.value +
			source.slice(edit.end);
	}
	return source;
}

/** Whether a module-level name is a function declaration or an import, both readable before the module runs. */
function hoistedBinding(
	program: SyntaxNode,
	name: string,
): boolean {
	for (const statement of Array.isArray(program.body)
		? (program.body as unknown[])
		: []) {
		if (!isSyntaxNode(statement)) continue;
		const node =
			statement.type === "ExportNamedDeclaration" ||
			statement.type === "ExportDefaultDeclaration"
				? statement.declaration
				: statement;
		if (
			isSyntaxNode(node) &&
			node.type === "FunctionDeclaration" &&
			isSyntaxNode(node.id) &&
			node.id.name === name
		)
			return true;
		if (
			statement.type === "ImportDeclaration" &&
			Array.isArray(statement.specifiers) &&
			(statement.specifiers as unknown[]).some(
				(specifier) =>
					isSyntaxNode(specifier) &&
					isSyntaxNode(specifier.local) &&
					specifier.local.name === name,
			)
		)
			return true;
	}
	return false;
}

/** The end of the module-level statement that declares `name`, if one does. */
function declaringStatementEnd(
	program: SyntaxNode,
	name: string,
): number | undefined {
	for (const statement of Array.isArray(program.body)
		? (program.body as unknown[])
		: []) {
		if (!isSyntaxNode(statement)) continue;
		const node =
			statement.type === "ExportNamedDeclaration"
				? statement.declaration
				: statement;
		if (!isSyntaxNode(node)) continue;
		const declared =
			node.type === "ClassDeclaration"
				? [isSyntaxNode(node.id) ? node.id.name : undefined]
				: node.type === "VariableDeclaration" &&
					  Array.isArray(node.declarations)
					? (node.declarations as unknown[]).flatMap(
							(declarator) =>
								isSyntaxNode(declarator)
									? patternBindings(declarator.id)
									: [],
						)
					: [];
		if (declared.includes(name)) return statement.end;
	}
	return undefined;
}
