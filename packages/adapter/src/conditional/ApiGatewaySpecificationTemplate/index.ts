import { createHash } from "node:crypto";

import type { DeploymentManifestV1 } from "../../mandatory/DeploymentManifest/Schema.ts";
import {
	hasFileExtension,
	routeTrailingSlash,
	type RoutePlan,
} from "../../mandatory/ArtifactGeneration/RouteRequirements";

interface GatewayVariable {
	default: string;
	description: string;
}

interface GatewayOperation {
	responses: Record<
		string,
		{ description: string; "x-yc-status-mapping"?: number }
	>;
	parameters?: Array<{
		name: string;
		in: "path";
		required: true;
		schema: { type: "string" };
	}>;
	"x-yc-apigateway-integration": Record<string, unknown>;
}

interface GatewayRoute {
	path: string;
	source: string;
	artifactId: string;
	priority: number;
	operation: GatewayOperation;
	methods: readonly string[];
	/** False for a spelling Astro only redirects, so it never competes for a request. */
	matchedByAstro: boolean;
	/** Astro's route regex, matched against the pathname without `base`. */
	astroPattern: RegExp;
}

type Segment = {
	kind: "literal" | "parameter" | "rest";
	value: string;
};

/** Converts supported Astro segments without broadening a compound parameter. */
function gatewayPattern(pattern: string): string {
	// Astro allows a repeated name such as `/[id]/copy/[id]`; OpenAPI needs each
	// path parameter once, so a repeat gets a distinct Gateway name. Astro also
	// accepts names such as `$id`; the capture name does not change which
	// segment matches, so it becomes a Gateway-safe identifier.
	const names = new Set<string>();
	return pattern
		.split("/")
		.map((segment) => {
			const dynamic = /^\[(\.\.\.)?([^[\]{}/]+)\]$/.exec(
				segment,
			);
			if (dynamic) {
				let name = dynamic[2]!.replace(/[^A-Za-z0-9_]/g, "_");
				if (!/^[A-Za-z_]/.test(name)) name = `_${name}`;
				while (names.has(name)) name += "_";
				names.add(name);
				return `{${name}${dynamic[1] ? "+" : ""}}`;
			}
			if (/[[\]{}]/.test(segment)) {
				throw new Error(
					`API Gateway cannot faithfully represent Astro route ${pattern}: compound or invalid parameter segments are unsupported. Use a whole-segment parameter, a static route, or your own compatible router.`,
				);
			}
			return segment;
		})
		.join("/");
}

/** Reads the finite segment grammar used by Yandex path matching. */
function segments(path: string): Segment[] {
	return path
		.split("/")
		.slice(1)
		.map((segment) => {
			const parameter = /^\{([^{}+]+)(\+)?\}$/.exec(segment);
			return parameter
				? {
						kind: parameter[2] ? "rest" : "parameter",
						value: parameter[1]!,
					}
				: { kind: "literal", value: segment };
		});
}

/** Finds an overlap witness using the product of two path-segment automata. */
function overlappingPath(
	first: string,
	second: string,
): string | undefined {
	const a = segments(first);
	const b = segments(second);
	const queue: Array<{ a: number; b: number; path: string[] }> =
		[{ a: 0, b: 0, path: [] }];
	const seen = new Set<string>();
	while (queue.length) {
		const state = queue.shift()!;
		const key = `${state.a}:${state.b}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if (state.a === a.length && state.b === b.length)
			return `/${state.path.join("/")}`;
		const left = a[state.a];
		const right = b[state.b];
		if (left?.kind === "rest")
			queue.push({ ...state, a: state.a + 1 });
		if (right?.kind === "rest")
			queue.push({ ...state, b: state.b + 1 });
		if (!left || !right) continue;
		if (
			left.kind === "literal" &&
			right.kind === "literal" &&
			left.value !== right.value
		)
			continue;
		const value =
			left.kind === "literal"
				? left.value
				: right.kind === "literal"
					? right.value
					: "gateway-value";
		if (
			value === "" &&
			(left.kind === "parameter" || right.kind === "parameter")
		)
			continue;
		queue.push({
			a: state.a + (left.kind === "rest" ? 0 : 1),
			b: state.b + (right.kind === "rest" ? 0 : 1),
			path: [...state.path, value],
		});
	}
	return undefined;
}

/** Implements Yandex's fixed, parameter, then greedy routing precedence. */
function gatewayPriority(first: string, second: string): number {
	const a = segments(first);
	const b = segments(second);
	const category = (items: Segment[]) =>
		items.some(({ kind }) => kind === "rest")
			? 2
			: items.some(({ kind }) => kind === "parameter")
				? 1
				: 0;
	const aCategory = category(a);
	const bCategory = category(b);
	if (aCategory !== bCategory) return aCategory - bCategory;
	if (aCategory === 1) {
		for (
			let index = 0;
			index < Math.min(a.length, b.length);
			index++
		) {
			const aFixed = a[index]!.kind === "literal";
			const bFixed = b[index]!.kind === "literal";
			if (aFixed !== bFixed) return aFixed ? -1 : 1;
		}
	}
	return second.length - first.length;
}

/** Whether Astro's route accepts a Gateway request URL, after removing `base` as Astro does. */
function astroMatches(
	route: GatewayRoute,
	url: string,
	base: string,
): boolean {
	const path =
		base === "/"
			? url
			: url === base
				? "/"
				: url.startsWith(`${base}/`)
					? url.slice(base.length)
					: undefined;
	if (path === undefined) return false;
	let decoded = path;
	try {
		decoded = decodeURI(path);
	} catch {
		// Astro matches an undecodable path as it is.
	}
	// With a base, Astro's root pattern can match the empty pathname.
	return (
		route.astroPattern.test(decoded) ||
		(decoded === "/" && route.astroPattern.test(""))
	);
}

/**
 * Two paths whose leading literal segments disagree before either reaches a
 * parameter or greedy segment never overlap. A tree of those literal prefixes
 * yields, for a path, only the routes whose prefix is a prefix of its own or
 * extends it; a shared base such as `/docs` then does not pair `/docs/pages/1`
 * with `/docs/api/{id}`.
 */
interface PrefixNode<Route> {
	routes: Route[];
	children: Map<string, PrefixNode<Route>>;
}

function literalPrefix(path: string): string[] {
	const prefix: string[] = [];
	for (const segment of segments(path)) {
		if (segment.kind !== "literal") break;
		prefix.push(segment.value);
	}
	return prefix;
}

function prefixIndex<Route extends { path: string }>(
	routes: readonly Route[],
): PrefixNode<Route> {
	const root: PrefixNode<Route> = {
		routes: [],
		children: new Map(),
	};
	for (const route of routes) {
		let node = root;
		for (const value of literalPrefix(route.path)) {
			let child = node.children.get(value);
			if (!child) {
				child = { routes: [], children: new Map() };
				node.children.set(value, child);
			}
			node = child;
		}
		node.routes.push(route);
	}
	return root;
}

/** The indexed routes that can overlap `path`. */
function overlapCandidates<Route>(
	path: string,
	root: PrefixNode<Route>,
): Route[] {
	// Loops, not spreads: a bucket can exceed the argument limit.
	const found: Route[] = [];
	let node: PrefixNode<Route> | undefined = root;
	for (const value of literalPrefix(path)) {
		for (const route of node.routes) found.push(route);
		node = node.children.get(value);
		if (!node) return found;
	}
	// Every route at or below the full prefix can meet the path's first
	// parameter or greedy segment, or its end.
	const pending = [node];
	for (let next = pending.pop(); next; next = pending.pop()) {
		for (const route of next.routes) found.push(route);
		for (const child of next.children.values())
			pending.push(child);
	}
	return found;
}

/**
 * Fixed paths indexed by segment count and by the literal at each position.
 * A templated path without a greedy segment overlaps a fixed path only with
 * the same segment count and the same literal at each of its literal
 * positions, so `/posts/{id}/section1` never meets `/posts/p1/summary`.
 */
type SegmentIndex = Map<
	number,
	Map<number, Map<string, GatewayRoute[]>>
>;

function segmentIndex(
	routes: readonly GatewayRoute[],
): SegmentIndex {
	const index: SegmentIndex = new Map();
	for (const route of routes) {
		const parts = segments(route.path);
		let positions = index.get(parts.length);
		if (!positions) {
			positions = new Map();
			index.set(parts.length, positions);
		}
		for (const [position, { value }] of parts.entries()) {
			let literals = positions.get(position);
			if (!literals) {
				literals = new Map();
				positions.set(position, literals);
			}
			const bucket = literals.get(value) ?? [];
			bucket.push(route);
			literals.set(value, bucket);
		}
	}
	return index;
}

/** The fixed paths that can overlap `path`. */
function fixedCandidates(
	path: string,
	bySegments: SegmentIndex,
	byPrefix: PrefixNode<GatewayRoute>,
): readonly GatewayRoute[] {
	const parts = segments(path);
	// A greedy segment can absorb any number of segments.
	if (parts.some(({ kind }) => kind === "rest"))
		return overlapCandidates(path, byPrefix);
	const positions = bySegments.get(parts.length);
	if (!positions) return [];
	let smallest: readonly GatewayRoute[] | undefined;
	for (const [position, { kind, value }] of parts.entries()) {
		if (kind !== "literal") continue;
		const bucket = positions.get(position)?.get(value) ?? [];
		if (!smallest || bucket.length < smallest.length)
			smallest = bucket;
		if (!smallest.length) return [];
	}
	if (smallest) return smallest;
	// Only parameters: every fixed path of that length is a candidate.
	const all: GatewayRoute[] = [];
	for (const route of positions.get(0)?.values() ?? [])
		for (const item of route) all.push(item);
	return all;
}

/**
 * Requires every overlap between different Serving Artifacts to keep Astro's
 * winner. Their order matters only for a URL Astro can match with both routes.
 */
function validatePriorities(
	routes: GatewayRoute[],
	base: string,
): void {
	// Paths are unique here, so two fixed paths never overlap. Comparing each
	// templated path with every other path keeps the work linear in fixed paths.
	// Routes of one Serving Artifact never conflict, so each templated route is
	// compared only with routes of other artifacts.
	const templated = new Map<string, GatewayRoute[]>();
	const fixed: GatewayRoute[] = [];
	for (const route of routes)
		if (!route.path.includes("{")) fixed.push(route);
		else {
			const group = templated.get(route.artifactId) ?? [];
			group.push(route);
			templated.set(route.artifactId, group);
		}
	const groups = [...templated.values()];
	const indexedGroups = groups.map(prefixIndex);
	const indexedFixed = prefixIndex(fixed);
	const fixedBySegments = segmentIndex(fixed);
	for (const [groupIndex, group] of groups.entries()) {
		const later = indexedGroups.slice(groupIndex + 1);
		for (const a of group)
			for (const b of [
				...later.flatMap((root) =>
					overlapCandidates(a.path, root),
				),
				...fixedCandidates(
					a.path,
					fixedBySegments,
					indexedFixed,
				),
			]) {
				if (a.artifactId === b.artifactId) continue;
				if (!a.matchedByAstro || !b.matchedByAstro) continue;
				const witness = overlappingPath(a.path, b.path);
				if (
					!witness ||
					!astroMatches(a, witness, base) ||
					!astroMatches(b, witness, base)
				)
					continue;
				const gateway = gatewayPriority(a.path, b.path);
				const astro = a.priority - b.priority;
				if (
					!gateway ||
					!astro ||
					Math.sign(gateway) !== Math.sign(astro)
				) {
					throw new Error(
						`API Gateway cannot preserve Astro route priority between ${a.source} and ${b.source} at ${witness}. Use one shared Function Artifact for overlapping on-demand routes, remove the overlap, or supply a compatible user-owned router.`,
					);
				}
			}
	}
}

/** Generates the empty-rest alias required by Astro's optional spread parameters. */
function emptyRestPattern(path: string): string | undefined {
	const parts = path.split("/");
	const rests = parts.filter((part) =>
		/^\{[^{}]+\+\}$/.test(part),
	);
	if (rests.length > 1) {
		throw new Error(
			`API Gateway cannot faithfully represent ${path}: more than one rest parameter is ambiguous. Use a single rest segment or your own compatible router.`,
		);
	}
	if (!rests.length) return undefined;
	return (
		parts.filter((part) => part !== rests[0]).join("/") || "/"
	);
}

/**
 * Tells whether Astro can match a Gateway spelling of an on-demand route.
 * Under "always", every route pattern ends in a slash, so a slashless
 * spelling only reaches the trailing-slash redirect. Under "never", a pattern
 * forbids the slash unless a spread captures it, which an internal `/_` path
 * can reach because Astro does not redirect it.
 */
function matchesTrailingSlash(
	path: string,
	pattern: string,
	policy: RoutePlan["trailingSlash"],
): boolean {
	if (policy === "ignore" || path === "/") return true;
	const greedy = (value: string) =>
		segments(value).some(({ kind }) => kind === "rest");
	return policy === "always"
		? path.endsWith("/") || greedy(path)
		: !path.endsWith("/") || greedy(pattern);
}

/** Keeps literal braces in a concrete URL from reading as Gateway path parameters. */
function literalGatewayPath(url: string): string {
	return url.replaceAll("{", "%7B").replaceAll("}", "%7D");
}

/** The recursive 404 fallback path below a scope, with literal braces encoded. */
function fallbackPath(scope: string, name: string): string {
	return `${scope === "/" ? "" : literalGatewayPath(scope)}/{${name}+}`;
}

/**
 * Yandex substitutes `${var.name}` specification variables anywhere in the
 * template and documents no escape, so an object key containing `${` would read
 * another object after substitution.
 */
function literalObjectKey(
	objectKey: string,
	url: string,
): string {
	if (objectKey.includes("${"))
		throw new Error(
			`API Gateway cannot serve ${url}: its Object Storage key ${objectKey} contains "\${", which API Gateway substitutes as a specification variable. Rename the page or parameter value, or use a compatible user-owned router.`,
		);
	return objectKey;
}

/**
 * The fallback capture name for a 404 object key. Yandex substitutes path
 * parameters into `object`, so the name must not occur there as a token.
 */
function fallbackName(objectKey: string): string {
	let name = "_";
	while (
		objectKey.includes(`{${name}}`) ||
		objectKey.includes(`{${name}+}`)
	)
		name += "_";
	return name;
}

/** Keeps a function path ahead of overlapping 404 fallbacks at the Gateway. */
function prioritizeGreedyPath(
	path: string,
	fallbacks: PrefixNode<{ path: string }>,
): string {
	const rest = /\{([^{}+]+)\+\}/.exec(path);
	if (!rest) return path;
	let longest = path.length - 1;
	for (const { path: fallback } of overlapCandidates(
		path,
		fallbacks,
	))
		if (
			fallback.length > longest &&
			overlappingPath(path, fallback) !== undefined
		)
			longest = fallback.length;
	if (longest < path.length) return path;

	// Yandex compares competing greedy paths by textual length. Extending the
	// name preserves the match, and the bridge dispatches by the original URL.
	const captures = new Set(
		segments(path)
			.filter(({ kind }) => kind === "parameter")
			.map(({ value }) => value),
	);
	let name = rest[1]! + "_".repeat(longest - path.length + 1);
	while (captures.has(name)) name += "_";
	return path.replace(rest[0], `{${name}+}`);
}

/** Declares one stable pair of resource variables for each actual Function Artifact. */
function functionVariables(
	template: ApiGatewaySpecificationTemplate,
	artifactId: string,
): { function_id: string; service_account_id: string } {
	const key = `function_${createHash("sha256").update(artifactId).digest("hex").slice(0, 16)}`;
	template["x-yc-apigateway"].variables[key] = {
		default: "REPLACE_ME_INVALID_FUNCTION_ID",
		description: `Cloud Function ID for Manifest artifact ${artifactId}.`,
	};
	template["x-yc-apigateway"].variables[
		`${key}_service_account_id`
	] = {
		default: "REPLACE_ME_INVALID_FUNCTION_SERVICE_ACCOUNT_ID",
		description: `Service account authorized to invoke Manifest artifact ${artifactId}.`,
	};
	return {
		function_id: `\${var.${key}}`,
		service_account_id: `\${var.${key}_service_account_id}`,
	};
}

/** The customizable OpenAPI artifact, without allocated cloud resources. */
export interface ApiGatewaySpecificationTemplate {
	openapi: "3.0.0";
	info: { title: string; version: string; description: string };
	paths: Record<string, Record<string, GatewayOperation>>;
	"x-yc-apigateway": {
		ignoreTrailingSlashes: false;
		variables: Record<string, GatewayVariable>;
	};
}

/** Derives page and endpoint routing from the same completed build as the Manifest. */
export function generateApiGatewaySpecificationTemplate(
	manifest: DeploymentManifestV1,
	routePlan: RoutePlan,
): ApiGatewaySpecificationTemplate {
	const template: ApiGatewaySpecificationTemplate = {
		openapi: "3.0.0",
		info: {
			title: "Astro application Gateway template",
			version: manifest.adapter.version,
			description:
				"Supply resource variables before deployment. Asset delivery remains application-owned. Strict trailing-slash settings expose only canonical static page URLs; customize Request Routing for redirects. Yandex API Gateway limits request and response bodies to 2.5 MB and specifications to 3.5 MB.",
		},
		paths: {},
		"x-yc-apigateway": {
			ignoreTrailingSlashes: false,
			variables: {},
		},
	};
	if (manifest.routes.prerendered.length) {
		template["x-yc-apigateway"].variables.bucket = {
			default: "REPLACE_ME_INVALID_BUCKET",
			description:
				"Object Storage bucket receiving the Client Artifact.",
		};
		template[
			"x-yc-apigateway"
		].variables.storage_service_account_id = {
			default: "REPLACE_ME_INVALID_STORAGE_SERVICE_ACCOUNT_ID",
			description:
				"Service account authorized to read the Client Artifact.",
		};
	}
	const routes: GatewayRoute[] = [];
	const recursive404 = manifest.modifiers.recursive404 === true;
	const fallbacks = recursive404
		? manifest.routes.notFound.map((scope) => {
				const name = fallbackName(scope.objectKey);
				return {
					...scope,
					name,
					path: fallbackPath(scope.scope, name),
				};
			})
		: [];
	const fallbackIndex = prefixIndex(fallbacks);
	// Indexes the plan once; a large prerendered route must not be searched per Manifest record.
	const plannedByPattern = new Map<
		string,
		RoutePlan["routes"][number]
	>();
	const plannedByUrl = new Map<
		string,
		RoutePlan["routes"][number]
	>();
	for (const candidate of routePlan.routes) {
		// Only on-demand records are looked up by pattern: a prerendered endpoint
		// sharing `/posts/[id]` with an on-demand page must not lend it its priority.
		if (candidate.kind === "on-demand") {
			if (!plannedByPattern.has(candidate.pattern))
				plannedByPattern.set(candidate.pattern, candidate);
		} else
			for (const { url } of candidate.paths)
				if (!plannedByUrl.has(url))
					plannedByUrl.set(url, candidate);
	}
	const plannedRoute = (
		pattern: string,
		url?: string,
	): RoutePlan["routes"][number] => {
		const planned =
			plannedByPattern.get(pattern) ??
			(url === undefined ? undefined : plannedByUrl.get(url));
		if (!planned)
			throw new Error(
				`API Gateway route ${url ?? pattern} has no completed-build route evidence.`,
			);
		return planned;
	};
	const notFoundUrls = new Set(
		manifest.routes.notFound.map(({ url }) => url),
	);
	for (const route of manifest.routes.prerendered) {
		const operation: GatewayOperation = {
			responses: {
				"200": {
					description: "Prerendered response.",
					...(notFoundUrls.has(route.url)
						? { "x-yc-status-mapping": 404 }
						: {}),
				},
			},
			"x-yc-apigateway-integration": {
				type: "object_storage",
				bucket: "${var.bucket}",
				object: literalObjectKey(route.objectKey, route.url),
				service_account_id: "${var.storage_service_account_id}",
			},
		};
		const path = literalGatewayPath(route.url);
		const planned = plannedRoute("", route.url);
		const astroPattern = new RegExp(planned.patternRegex);
		routes.push({
			path,
			source: route.url,
			artifactId: `${route.artifactId}:${route.objectKey}`,
			priority: planned.priority,
			operation,
			methods: ["get", "head"],
			matchedByAstro: true,
			astroPattern,
		});
		// Astro matches both spellings when the route definition's effective policy is "ignore".
		if (
			route.url !== "/" &&
			(routeTrailingSlash(
				route.kind,
				planned.pattern,
				routePlan.trailingSlash,
			) === "ignore" ||
				operation.responses["200"]?.["x-yc-status-mapping"] ===
					404)
		) {
			const alias = path.endsWith("/")
				? path.slice(0, -1)
				: `${path}/`;
			routes.push({
				path: alias,
				source: route.url,
				artifactId: `${route.artifactId}:${route.objectKey}`,
				priority: planned.priority,
				operation,
				methods: ["get", "head"],
				matchedByAstro: true,
				astroPattern,
			});
		}
	}
	for (const route of manifest.routes.onDemand) {
		// The deployment base is literal even when it looks like a parameter
		// (`/[region]`); only Astro's route below it is converted.
		const base = manifest.base;
		const pattern =
			base !== "/" &&
			(route.pattern === base ||
				route.pattern.startsWith(`${base}/`))
				? `${literalGatewayPath(base)}${gatewayPattern(route.pattern.slice(base.length))}`
				: gatewayPattern(route.pattern);
		const planned = plannedRoute(route.pattern);
		const policy = routeTrailingSlash(
			route.kind,
			route.pattern,
			routePlan.trailingSlash,
			planned.kind === "on-demand" ? planned.origin : undefined,
		);
		const astroPattern = new RegExp(planned.patternRegex);
		const empty = emptyRestPattern(pattern);
		const paths = new Set([pattern, ...(empty ? [empty] : [])]);
		for (const path of [...paths]) {
			if (path !== "/")
				paths.add(
					path.endsWith("/") ? path.slice(0, -1) : `${path}/`,
				);
		}
		for (const spelling of paths) {
			const path = fallbacks.length
				? prioritizeGreedyPath(spelling, fallbackIndex)
				: spelling;
			const parameters = segments(path)
				.filter(({ kind }) => kind !== "literal")
				.map(({ value }) => ({
					name: value,
					in: "path" as const,
					required: true as const,
					schema: { type: "string" as const },
				}));
			routes.push({
				path,
				source: route.pattern,
				artifactId: route.artifactId,
				priority: planned.priority,
				operation: {
					responses: {
						default: {
							description:
								"Astro handles method selection and the response.",
						},
					},
					...(parameters.length ? { parameters } : {}),
					"x-yc-apigateway-integration": {
						type: "cloud_functions",
						...functionVariables(template, route.artifactId),
						payload_format_version: "0.1",
					},
				},
				methods: ["x-yc-apigateway-any-method"],
				matchedByAstro: matchesTrailingSlash(
					path,
					pattern,
					policy,
				),
				astroPattern,
			});
		}
	}
	// The last route written at a path wins it. An Astro-matched route outranks a
	// spelling Astro only redirects; otherwise Astro's priority decides.
	// OpenAPI treats paths that differ only in parameter names as one path.
	const pathShape = (path: string) =>
		path.replace(/\{[^{}+]+(\+)?\}/g, "{$1}");
	const routesByPath = new Map<string, GatewayRoute>();
	for (const route of routes.sort(
		(a, b) =>
			Number(a.matchedByAstro) - Number(b.matchedByAstro) ||
			b.priority - a.priority,
	))
		routesByPath.set(pathShape(route.path), route);
	const selectedRoutes = [...routesByPath.values()];
	validatePriorities(selectedRoutes, routePlan.base);
	for (const route of selectedRoutes) {
		template.paths[route.path] = Object.fromEntries(
			route.methods.map((method) => [method, route.operation]),
		);
	}
	if (recursive404) {
		// A scope alias is a fixed path: it overlaps a fixed route only at the same
		// path, so only templated routes need the overlap search.
		const fixedPaths = new Set(
			routes
				.filter(({ path }) => !path.includes("{"))
				.map(({ path }) => path),
		);
		const templatedRoutes = prefixIndex(
			routes.filter(({ path }) => path.includes("{")),
		);
		for (const { name, path, objectKey, url } of fallbacks) {
			const root = path.slice(0, -`/{${name}+}`.length);
			const operation: GatewayOperation = {
				parameters: [
					{
						name,
						in: "path",
						required: true,
						schema: { type: "string" },
					},
				],
				responses: {
					"200": {
						description: "Nearest custom 404 page.",
						"x-yc-status-mapping": 404,
					},
				},
				"x-yc-apigateway-integration": {
					type: "object_storage",
					bucket: "${var.bucket}",
					object: literalObjectKey(objectKey, url),
					service_account_id:
						"${var.storage_service_account_id}",
				},
			};
			// A greedy route at the fallback's shape, such as an on-demand
			// `/[...slug]` beside a root 404, answers every URL the fallback
			// would, and OpenAPI allows only one path of that shape. Greedy
			// spellings always reach Astro (`matchesTrailingSlash`).
			if (!routesByPath.has(pathShape(path)))
				template.paths[path] = {
					"x-yc-apigateway-any-method": operation,
				};
			for (const alias of new Set([root || "/", `${root}/`])) {
				// An on-demand route takes the alias only where Astro matches it or
				// redirects it to its other slash spelling; Astro never redirects a
				// path with a file extension (`/help/data.xml` under "always").
				const other = alias.endsWith("/")
					? alias.slice(0, -1)
					: `${alias}/`;
				if (
					!fixedPaths.has(alias) &&
					!overlapCandidates(alias, templatedRoutes).some(
						(route) =>
							overlappingPath(alias, route.path) !== undefined &&
							(astroMatches(route, alias, routePlan.base) ||
								(!hasFileExtension(alias) &&
									astroMatches(route, other, routePlan.base))),
					)
				) {
					const exactOperation = { ...operation };
					delete exactOperation.parameters;
					template.paths[alias] = {
						"x-yc-apigateway-any-method": exactOperation,
					};
				}
			}
		}
	}
	const bytes = Buffer.byteLength(
		`${JSON.stringify(template, null, 2)}\n`,
	);
	if (bytes > 3_500_000) {
		throw new Error(
			`The generated API Gateway specification is ${bytes} bytes, exceeding the 3.5 MB limit. Reduce the prerendered route count or use a compatible user-owned router.`,
		);
	}
	return template;
}
