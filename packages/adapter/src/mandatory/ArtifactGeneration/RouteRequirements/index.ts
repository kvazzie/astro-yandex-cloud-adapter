import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
	html,
	parse,
	type DefaultTreeAdapterTypes,
} from "parse5";

import type { IntegrationResolvedRoute } from "astro";
import type * as Brand from "effect/Brand";

import type {
	DeploymentManifestV1,
	OnDemandRouteRequirement,
	PrerenderedRouteRequirement,
} from "../../DeploymentManifest/Schema.ts";

type ArtifactId<K extends "client" | "function"> = string &
	Brand.Brand<K>;
const clientId = "client:primary" as ArtifactId<"client">;
const functionId = "function:shared" as ArtifactId<"function">;

export type PlannedRoute =
	| {
			kind: "prerendered";
			routeKind: "page" | "endpoint";
			pattern: string;
			priority: number;
			patternRegex: string;
			paths: Array<{
				url: string;
				objectKey: string;
				artifactId: ArtifactId<"client">;
			}>;
	  }
	| {
			kind: "on-demand";
			routeKind: "page" | "endpoint";
			pattern: string;
			artifactId: ArtifactId<"function">;
			priority: number;
			patternRegex: string;
			origin: string;
	  };

export interface RoutePlan {
	routes: PlannedRoute[];
	base: string;
	trailingSlash: "always" | "never" | "ignore";
}

/** An emitted HTML file with the public URLs a browser can request it by. */
export interface ClientDocument {
	/** Relative references in the HTML resolve against each of these URLs. */
	urls: readonly string[];
	html: string;
	/** For a recursive 404 page, the scope below which it answers every missing URL. */
	fallbackScope?: string;
	/** Exact 404 URLs that each conditional route would replace if enabled. */
	conditionalAliases?: ReadonlyMap<
		IntegrationResolvedRoute,
		ReadonlySet<string>
	>;
}

interface RouteEvidence {
	base: string;
	/** Astro's `site`; absolute URLs on its origin are requests to the application. */
	site?: string | undefined;
	clientDirectory: URL;
	clientFiles: readonly string[];
	/** The contents of each emitted HTML Client Artifact file, by file. */
	clientHtml: ReadonlyMap<string, string>;
	pages: readonly { pathname: string }[];
	resolvedRoutes: readonly IntegrationResolvedRoute[];
	emittedAssets: ReadonlyMap<string, readonly URL[]>;
	hasFunction: boolean;
	trailingSlash: "always" | "never" | "ignore";
	/** Astro's `build.format`, which decides whether `/x/` is `x.html` or `x/index.html`. */
	buildFormat?: "file" | "directory" | "preserve" | undefined;
	/** Whether the Manifest maps 404 pages below the base scope too. */
	recursive404?: boolean | undefined;
	hasServerIslands: boolean;
	hasRuntimeImages: boolean;
	imageEndpoint: string;
}

/** Preliminary route compatibility before Astro emits build artifacts. */
export function registeredOnDemandRoutes(
	routes: readonly IntegrationResolvedRoute[],
): IntegrationResolvedRoute[] {
	return routes.filter(
		(route) =>
			(route.type === "page" || route.type === "endpoint") &&
			!route.isPrerendered &&
			route.origin !== "internal",
	);
}

function withBase(base: string, urlPath: string): string {
	const suffix = `/${urlPath.replace(/^\/+/, "")}`;
	if (base === "/") return suffix;
	return suffix === "/" ? `${base}/` : `${base}${suffix}`;
}

function objectKey(base: string, path: string): string {
	return base === "/" ? path : `${base.slice(1)}/${path}`;
}

/**
 * The files Astro can write for the page at `url`, most likely first. Astro
 * 7.1.6 (`getOutFile`) writes exactly `x.html` under "file" and `x/index.html`
 * under "directory", except `404.html` and `500.html` for the exact pathnames
 * `/404` and `/500`. Its page list spells a generated `/500/` and `/500` alike
 * (`500/`), so a status name keeps both candidates and the emitter evidence
 * decides; neither file can belong to another page. "preserve", which follows
 * the source file, and an unknown format also leave two candidates.
 */
function pageFileCandidates(
	url: string,
	format: RouteEvidence["buildFormat"],
): string[] {
	const pathname = url.replace(/^\/+|\/+$/g, "");
	if (!pathname) return ["index.html"];
	const fileName = `${pathname}.html`;
	const indexName = `${pathname}/index.html`;
	const statusPage = pathname === "404" || pathname === "500";
	if (format === "file") return [fileName];
	if (format === "directory")
		return statusPage ? [fileName, indexName] : [indexName];
	return url.endsWith("/")
		? [indexName, fileName]
		: [fileName, indexName];
}

type PageEmitters = ReadonlyMap<
	string,
	ReadonlySet<IntegrationResolvedRoute>
>;

/**
 * Whether an Astro page regex accepts a page URL from Astro's page list. The
 * regex holds NFC literals while the list keeps the file's spelling
 * (`cafe\u0301`), and a parameter value can itself start with a combining
 * mark (`/e[id]` with `\u0301`), so both the raw and the NFC spelling count.
 */
function matchesPageUrl(pattern: RegExp, url: string): boolean {
	return pattern.test(url) || pattern.test(url.normalize());
}

/**
 * Whether Astro wrote `candidate` for the page at `url`, by the emitter
 * evidence. Under "preserve", an index source file writes `x/index.html` and
 * any other source file writes `x.html`, whatever the URL's slash spelling, so
 * a non-index catch-all's `guide/index.html` belongs to `/guide/index/`, never
 * to `/guide/`. The other formats leave one owner per candidate file.
 */
function writesPageFile(
	url: string,
	format: RouteEvidence["buildFormat"],
	candidate: string,
	pageEmitters: PageEmitters,
): boolean {
	const emitters = pageEmitters.get(candidate);
	if (!emitters) return false;
	// With an unknown format a candidate can be another page's output
	// (`guide/index.html` for `/guide/index`), so only an emitter whose route
	// matches the URL owns it (`matchesPageUrl`).
	if (format === undefined)
		return [...emitters].some(({ patternRegex }) =>
			matchesPageUrl(patternRegex, url),
		);
	const pathname = url.replace(/^\/+|\/+$/g, "");
	if (format !== "preserve" || !pathname) return true;
	return [...emitters].some(
		// Astro marks only project routes from an index source file as index
		// routes; injected routes never are.
		({ entrypoint, origin }) =>
			(origin === "project" &&
				/(?:^|\/)index\.[^/.]+$/.test(entrypoint)) ===
			(candidate === `${pathname}/index.html`),
	);
}

/** Whether Astro reported writing a file for the page at `url`. */
function reportsPageFile(
	url: string,
	format: RouteEvidence["buildFormat"],
	pageEmitters: PageEmitters,
): boolean {
	return pageFileCandidates(url, format).some((candidate) =>
		writesPageFile(url, format, candidate, pageEmitters),
	);
}

/**
 * Prefers page-owned output; other files remain candidates only for diagnostics.
 * Another page's file is never borrowed: for a bodyless `/guide/` beside a
 * written `/guide/index/`, Astro writes only `guide/index.html`, and that file
 * belongs to the child page.
 */
function pageFile(
	url: string,
	format: RouteEvidence["buildFormat"],
	files: ReadonlySet<string>,
	pageEmitters: PageEmitters,
): string | undefined {
	const existing = pageFileCandidates(url, format).filter(
		(candidate) => files.has(candidate),
	);
	// With an unknown format, `/guide/` and `/guide/index/` can emit `guide.html`
	// and `guide/index.html`; the file whose page route matches the URL owns it.
	const owned =
		format === "preserve"
			? existing.find((candidate) =>
					writesPageFile(url, format, candidate, pageEmitters),
				)
			: (existing.find((candidate) =>
					[...(pageEmitters.get(candidate) ?? [])].some(
						({ patternRegex }) =>
							matchesPageUrl(patternRegex, url),
					),
				) ??
				existing.find((candidate) =>
					writesPageFile(url, format, candidate, pageEmitters),
				));
	if (owned) return owned;
	// A file Astro reported for this page but missing from the Client Artifact
	// is not replaced by a public file at the other candidate path; the caller
	// reports it. Without a reported file, a public file at a candidate path is
	// what the static host serves.
	if (reportsPageFile(url, format, pageEmitters))
		return undefined;
	return existing.find(
		(candidate) => !pageEmitters.has(candidate),
	);
}

/** Indexes the prerendered page routes that emitted each Client Artifact file. */
function pageEmitterIndex(
	evidence: Pick<
		RouteEvidence,
		"clientDirectory" | "resolvedRoutes" | "emittedAssets"
	>,
): Map<string, Set<IntegrationResolvedRoute>> {
	const pageEmitters = new Map<
		string,
		Set<IntegrationResolvedRoute>
	>();
	for (const route of evidence.resolvedRoutes) {
		if (route.type !== "page" || !route.isPrerendered) continue;
		for (const asset of evidence.emittedAssets.get(
			route.pattern,
		) ?? []) {
			const file = clientFile(evidence.clientDirectory, asset);
			const emitters = pageEmitters.get(file) ?? new Set();
			emitters.add(route);
			pageEmitters.set(file, emitters);
		}
	}
	return pageEmitters;
}

/** Astro's `pages` pathname as the public URL path of the prerendered page. */
function pageUrl(pathname: string): string {
	return pathname ? `/${pathname.replace(/^\/+/, "")}` : "/";
}

// Without `site`, a reserved origin stands in for the application's origin.
const unknownOrigin = "https://application.invalid";
const unknownHttpOrigin = "http://application.invalid";

/** Percent-encodes spaces and C0 controls, which the URL parser strips or drops. */
function encodeControls(path: string): string {
	let encoded = "";
	for (const character of path)
		encoded +=
			character <= " "
				? `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`
				: character;
	return encoded;
}

/**
 * Spells a page path whose only escapes are `%23` and `%3F` as its canonical
 * URL path, as the Manifest requires; a bare `%` is encoded. Spaces and C0
 * controls are encoded before parsing, because the URL parser strips them at
 * the ends of its input (`api/report ` would lose its space) and removes tabs
 * and newlines anywhere.
 */
function canonicalUrlPath(path: string): string {
	return new URL(
		encodeControls(path)
			.replace(/%(?![0-9A-Fa-f]{2})/g, "%25")
			.replaceAll("\\", "%5C")
			.replaceAll("?", "%3F")
			.replaceAll("#", "%23"),
		unknownOrigin,
	).pathname;
}

/**
 * Astro 7.1.6 escapes only `#` and `?` in a parameter (`%23`, `%3F`) and keeps
 * every other `%` literally: the slug `rate%AB` writes `api/rate%AB.txt`, which
 * is served at `/api/rate%25AB.txt`. Other `%` signs are therefore literal.
 */
function literalPercents(path: string): string {
	return path.replace(/%(?!23|3F)/g, "%25");
}

function publicPageUrl(
	evidence: Pick<RouteEvidence, "base" | "trailingSlash">,
	url: string,
): string {
	return url === "/" &&
		evidence.base !== "/" &&
		evidence.trailingSlash === "never"
		? evidence.base
		: canonicalUrlPath(
				withBase(evidence.base, literalPercents(url)),
			);
}

/** A Client Artifact file's path relative to the client directory, with forward slashes. */
function clientFile(clientDirectory: URL, asset: URL): string {
	return relative(
		fileURLToPath(clientDirectory),
		fileURLToPath(asset),
	)
		.split(sep)
		.join("/");
}

/**
 * The URL a prerendered endpoint serves an emitted file at, before `base`.
 * Astro 7.1.6 applies the slash policy of the route definition: a probe build
 * with `base: "/docs"` and `trailingSlash: "always"` renders `/[page]` with
 * `page: "guide.html"` at `/docs/guide.html/`, while `/feed.xml` stays slashless.
 */
function endpointUrl(
	route: IntegrationResolvedRoute,
	file: string,
	trailingSlash: RoutePlan["trailingSlash"],
): string {
	// Astro already escaped `#` and `?` in the emitted name; `publicPageUrl`
	// keeps those escapes and encodes every other `%`.
	const url = `/${file}`;
	return routeTrailingSlash(
		"endpoint",
		route.pattern,
		trailingSlash,
	) === "always"
		? `${url}/`
		: url;
}

/** The scope of a 404 page at `url`: the path above its final `404` segment. */
function notFoundScope(url: string): string {
	return url.replace(/\/404\/?$/, "") || "/";
}

/**
 * Whether a route plan pattern names a 404 page. Astro classifies the route
 * below the base, so a base ending in `/404` is not itself a 404 page.
 */
export function isNotFoundRoute(
	base: string,
	pattern: string,
): boolean {
	return /\/404\/?$/.test(
		base === "/" ? pattern : pattern.slice(base.length) || "/",
	);
}

/** Whether the Manifest maps a page of this route at `url` as a 404 page. */
function isNotFoundPage(
	evidence: Pick<RouteEvidence, "base" | "recursive404">,
	pattern: string,
	url: string,
): boolean {
	return (
		/\/404\/?$/.test(pattern) &&
		(evidence.recursive404 === true ||
			notFoundScope(url) === evidence.base)
	);
}

/**
 * Pairs each emitted HTML file with the URLs it is served at, as the Gateway
 * template serves them: a prerendered page's or endpoint's public URL, plus the
 * other slash spelling where its route accepts both or it is a Manifest 404
 * page, or the object URL of any other HTML file.
 */
export function clientDocuments(
	evidence: RouteEvidence,
): ClientDocument[] {
	const files = new Set(evidence.clientFiles);
	const pageEmitters = pageEmitterIndex(evidence);
	const urls = new Map<string, string[]>();
	const fallbackScopes = new Map<string, string>();
	// Every URL a prerendered route serves, which a 404 scope alias cannot take.
	const servedByRoutes = new Set<string>();
	const add = (
		file: string,
		publicUrl: string,
		alias: boolean,
	) => {
		const fileUrls = urls.get(file) ?? [];
		fileUrls.push(publicUrl);
		servedByRoutes.add(publicUrl);
		if (alias && publicUrl !== "/") {
			const other = publicUrl.endsWith("/")
				? publicUrl.slice(0, -1)
				: `${publicUrl}/`;
			fileUrls.push(other);
			servedByRoutes.add(other);
		}
		urls.set(file, fileUrls);
	};
	for (const { pathname } of evidence.pages) {
		const url = pageUrl(pathname);
		// An unmatched page fails route reconciliation with its own diagnostic.
		const file = pageFile(
			url,
			evidence.buildFormat,
			files,
			pageEmitters,
		);
		if (!file) continue;
		const publicUrl = publicPageUrl(evidence, url);
		const owner = pageOwner(
			[...(pageEmitters.get(file) ?? [])],
			evidence.resolvedRoutes,
			url,
		);
		const notFound =
			owner !== undefined &&
			isNotFoundPage(evidence, owner.pattern, publicUrl);
		if (notFound && evidence.recursive404 === true)
			fallbackScopes.set(file, notFoundScope(publicUrl));
		add(
			file,
			publicUrl,
			evidence.trailingSlash === "ignore" || notFound,
		);
	}
	for (const route of evidence.resolvedRoutes) {
		if (route.type !== "endpoint" || !route.isPrerendered)
			continue;
		for (const asset of evidence.emittedAssets.get(
			route.pattern,
		) ?? []) {
			const file = clientFile(evidence.clientDirectory, asset);
			const publicUrl = publicPageUrl(
				evidence,
				endpointUrl(route, file, evidence.trailingSlash),
			);
			const alias =
				routeTrailingSlash(
					"endpoint",
					route.pattern,
					evidence.trailingSlash,
				) === "ignore";
			if (evidence.clientHtml.has(file))
				add(file, publicUrl, alias);
			else {
				// The Gateway serves a non-HTML endpoint at both spellings too.
				servedByRoutes.add(publicUrl);
				if (alias && publicUrl !== "/")
					servedByRoutes.add(
						publicUrl.endsWith("/")
							? publicUrl.slice(0, -1)
							: `${publicUrl}/`,
					);
			}
		}
	}
	// The Gateway also serves a recursive 404 page at its scope's own URLs when no
	// route takes them.
	const onDemand = routeIndex(
		evidence.resolvedRoutes.filter(
			(route) =>
				(route.type === "page" || route.type === "endpoint") &&
				!route.isPrerendered &&
				route.patternRegex !== undefined,
		),
	);
	const internalAliases = new Map<
		IntegrationResolvedRoute,
		Set<string>
	>();
	for (const [file, scope] of fallbackScopes)
		for (const alias of new Set([
			scope,
			scope === "/" ? "/" : `${scope}/`,
		])) {
			if (servedByRoutes.has(alias)) continue;
			// Astro also reserves the other slash spelling when it can redirect.
			const spellings = [alias];
			if (!hasFileExtension(alias))
				spellings.push(
					alias.endsWith("/") ? alias.slice(0, -1) : `${alias}/`,
				);
			const owners = spellings.flatMap((spelling) =>
				routeCandidates(
					spelling,
					evidence.base,
					onDemand,
				).filter((route) =>
					matchesRoute(
						spelling,
						evidence.base,
						route.patternRegex,
					),
				),
			);
			if (owners.some((route) => route.origin !== "internal"))
				continue;
			urls.get(file)?.push(alias);
			for (const owner of owners) {
				const aliases =
					internalAliases.get(owner) ?? new Set<string>();
				aliases.add(alias);
				internalAliases.set(owner, aliases);
			}
		}
	let documents = [...evidence.clientHtml].map<ClientDocument>(
		([file, html]) => {
			const fallbackScope = fallbackScopes.get(file);
			return {
				urls: urls.get(file) ?? [
					withBase(
						evidence.base,
						file.split("/").map(encodeURIComponent).join("/"),
					),
				],
				html,
				...(fallbackScope === undefined
					? {}
					: { fallbackScope }),
			};
		},
	);
	// A conditional route can take a 404 alias only if its runtime requirement
	// survives taking the alias away, including any routes already given aliases.
	const active: IntegrationResolvedRoute[] = [];
	for (const [route, aliases] of internalAliases) {
		const visible = documents.map((document) =>
			document.urls.some((url) => aliases.has(url))
				? {
						...document,
						urls: document.urls.filter(
							(url) => !aliases.has(url),
						),
					}
				: document,
		);
		const available = { ...evidence, clientDocuments: visible };
		if (
			[...active, route].every((owner) =>
				isActiveInternalRoute(owner, available),
			)
		) {
			active.push(route);
			documents = visible;
		}
	}
	if (!internalAliases.size) return documents;
	const aliases = new Set<string>();
	for (const urls of internalAliases.values())
		for (const url of urls) aliases.add(url);
	return documents.map((document) =>
		document.urls.some((url) => aliases.has(url))
			? { ...document, conditionalAliases: internalAliases }
			: document,
	);
}

interface BasePolicy {
	sources: readonly string[];
	engine?: "standard" | "chromium";
}

function baseUriSources(content: string): string[] | undefined {
	for (const directive of content.split(";")) {
		const [name, ...sources] = directive
			.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "")
			.split(htmlWhitespace);
		// The first valid declaration in a policy wins.
		if (
			name?.toLowerCase() === "base-uri" &&
			/^[\t\n\f\r\x20-\x7e]*$/.test(directive)
		)
			return sources;
	}
	return undefined;
}

interface DocumentBase {
	href: string;
	policies: readonly BasePolicy[];
}

interface InlineDocument {
	source: string;
	policies: readonly BasePolicy[];
	scriptsAllowed: boolean;
}

/** What a browser reads from an emitted document: its base and the URLs it requests. */
interface DocumentReferences {
	/**
	 * The `href` of the first `<base>` element of each document from the page
	 * down to this one: a srcdoc document's fallback base URL is its parent's
	 * base, so the hrefs resolve in order, each against the one before.
	 */
	bases: readonly DocumentBase[];
	/** URL attribute values and CSS `url()` references, with character references decoded. */
	urls: string[];
	/** `<link href>` values and `fetch("…")` targets in scripts. */
	requests: string[];
}

/** The `<script type>` values a browser runs: none, a JavaScript MIME type, or `module`. */
const executableScriptType =
	/^(?:|module|(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/(?:jscript|livescript)|text\/javascript1\.[0-5])$/i;

/** SVG presentation attributes whose value can be a CSS `url()` reference. */
const svgUrlAttribute =
	/^(?:mask|clip-path|filter|fill|stroke|marker|marker-start|marker-mid|marker-end|cursor)$/;

// Resource attributes, plus `data-src`, the common lazy-loading source.
const urlAttribute = /^(?:src|href|poster|content|data-src)$/;
const cssWhitespace = /[\t\n\f\r ]/;
const htmlWhitespace = /[\t\n\f\r ]+/;
const fetchedLinkRelations = new Set([
	"apple-touch-icon",
	"apple-touch-icon-precomposed",
	"compression-dictionary",
	"icon",
	"manifest",
	"mask-icon",
	"modulepreload",
	"pingback",
	"prefetch",
	"preload",
	"stylesheet",
]);

/**
 * The URLs that CSS `url()` functions request, read as the CSS tokenizer reads
 * them: escapes decoded, and comments and strings outside `url()` skipped.
 */
function cssUrls(css: string): string[] {
	const urls: string[] = [];
	let position = 0;
	// Reads the escape after a backslash: up to six hex digits and one
	// whitespace, or the next character itself.
	const escape = (): string => {
		let hex = "";
		while (
			hex.length < 6 &&
			/[0-9A-Fa-f]/.test(css[position] ?? "")
		)
			hex += css[position++];
		if (!hex)
			return position < css.length ? css[position++]! : "\uFFFD";
		if (css.startsWith("\r\n", position)) position += 2;
		else if (cssWhitespace.test(css[position] ?? "")) position++;
		const code = Number.parseInt(hex, 16);
		return code === 0 ||
			(code >= 0xd800 && code <= 0xdfff) ||
			code > 0x10ffff
			? "\uFFFD"
			: String.fromCodePoint(code);
	};
	const string = (quote: string): string => {
		let value = "";
		while (position < css.length) {
			const character = css[position++]!;
			if (character === quote || character === "\n") break;
			if (character !== "\\") value += character;
			// A backslash before a newline continues the string.
			else if (css.startsWith("\r\n", position)) position += 2;
			else if (/[\n\f\r]/.test(css[position] ?? "")) position++;
			else value += escape();
		}
		return value;
	};
	const identifierCharacter = (at: number) =>
		/[-\w\u0080-\uffff]/.test(css[at] ?? "") ||
		(css[at] === "\\" && !/[\n\f\r]/.test(css[at + 1] ?? ""));
	// Reads an identifier with its escapes decoded, as the function name `u\72l` is `url`.
	const identifier = (): string => {
		let name = "";
		while (
			position < css.length &&
			identifierCharacter(position)
		) {
			const character = css[position++]!;
			name += character === "\\" ? escape() : character;
		}
		return name;
	};
	// Skips the rest of a bad URL token, through its closing parenthesis.
	const skipBadUrl = () => {
		while (position < css.length && css[position] !== ")") {
			const character = css[position++]!;
			if (
				character === "\\" &&
				!/[\n\f\r]/.test(css[position] ?? "")
			)
				escape();
		}
		position++;
	};
	// Parenthesis depth, and the depths at which an image-set() is open: a
	// string directly inside image-set() is an image URL, other strings are not.
	let depth = 0;
	const imageSets: number[] = [];
	while (position < css.length) {
		if (css.startsWith("/*", position)) {
			const end = css.indexOf("*/", position + 2);
			position = end === -1 ? css.length : end + 2;
			continue;
		}
		const character = css[position]!;
		if (character === '"' || character === "'") {
			position++;
			const value = string(character);
			if (imageSets.at(-1) === depth) urls.push(value);
			continue;
		}
		if (character === "(" || character === ")") {
			position++;
			if (character === "(") depth++;
			else {
				if (imageSets.at(-1) === depth) imageSets.pop();
				depth = Math.max(0, depth - 1);
			}
			continue;
		}
		if (!identifierCharacter(position)) {
			position++;
			continue;
		}
		const name = identifier().toLowerCase();
		if (css[position] !== "(") continue;
		if (name === "image-set" || name === "-webkit-image-set") {
			position++;
			depth++;
			imageSets.push(depth);
			continue;
		}
		if (name !== "url") continue;
		position++;
		while (cssWhitespace.test(css[position] ?? "")) position++;
		const quote = css[position];
		if (quote === '"' || quote === "'") {
			// url("...") is a function; its closing parenthesis follows the string.
			position++;
			depth++;
			urls.push(string(quote));
			continue;
		}
		// An unquoted URL ends at `)`; whitespace may only precede it, and a
		// quote, parenthesis or bad escape makes the whole token a bad URL.
		let value = "";
		let bad = false;
		while (position < css.length && css[position] !== ")") {
			const next = css[position]!;
			if (cssWhitespace.test(next)) {
				while (cssWhitespace.test(css[position] ?? ""))
					position++;
				bad = position < css.length && css[position] !== ")";
				break;
			}
			if (next === '"' || next === "'" || next === "(") {
				bad = true;
				break;
			}
			position++;
			if (next !== "\\") value += next;
			else if (/[\n\f\r]/.test(css[position] ?? "")) {
				bad = true;
				break;
			} else value += escape();
		}
		if (bad) skipBadUrl();
		else {
			position++;
			urls.push(value);
		}
	}
	return urls;
}

function attribute(
	element: DefaultTreeAdapterTypes.Element,
	name: string,
): string | undefined {
	return element.attrs.find(
		(candidate) => candidate.name === name,
	)?.value;
}

const asciiWhitespace = /[\t\n\f\r ]/;

/**
 * Whether a `srcset` candidate's descriptors are valid, as the HTML standard
 * parses them: at most one positive width or one non-negative density, and a
 * positive height only beside a width. A browser drops an invalid candidate.
 */
function validDescriptors(descriptors: string): boolean {
	let width: number | undefined;
	let density: number | undefined;
	let height: number | undefined;
	for (const descriptor of descriptors
		.split(/[\t\n\f\r ]+/)
		.filter(Boolean)) {
		const value = descriptor.slice(0, -1);
		const unit = descriptor.slice(-1);
		if ((unit === "w" || unit === "h") && /^\d+$/.test(value)) {
			const number = Number(value);
			if (number === 0) return false;
			if (unit === "w") {
				if (width !== undefined || density !== undefined)
					return false;
				width = number;
			} else {
				if (height !== undefined) return false;
				height = number;
			}
		} else if (
			unit === "x" &&
			/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)
		) {
			const number = Number(value);
			if (
				number < 0 ||
				width !== undefined ||
				density !== undefined
			)
				return false;
			density = number;
		} else return false;
	}
	return height === undefined || width !== undefined;
}

/**
 * The image candidate URLs of a `srcset`, split by the HTML parsing rules: a URL
 * ends at whitespace, and descriptors run to the next comma outside parentheses.
 */
function srcsetUrls(value: string): string[] {
	const urls: string[] = [];
	let position = 0;
	while (position < value.length) {
		while (
			position < value.length &&
			(asciiWhitespace.test(value[position]!) ||
				value[position] === ",")
		)
			position++;
		let end = position;
		while (
			end < value.length &&
			!asciiWhitespace.test(value[end]!)
		)
			end++;
		let url = value.slice(position, end);
		position = end;
		let descriptors = "";
		if (url.endsWith(",")) url = url.replace(/,+$/, "");
		else {
			let parenthesized = false;
			while (position < value.length) {
				const character = value[position++]!;
				if (character === "(") parenthesized = true;
				else if (character === ")") parenthesized = false;
				else if (character === "," && !parenthesized) break;
				descriptors += character;
			}
		}
		if (url && validDescriptors(descriptors)) urls.push(url);
	}
	return urls;
}

function textContent(
	element: DefaultTreeAdapterTypes.Element,
): string {
	return element.childNodes
		.map((child) => ("value" in child ? child.value : ""))
		.join("");
}

// Keyed by document; the HTML is stored too, so a changed document is parsed again.
const parsedDocuments = new WeakMap<
	ClientDocument,
	{ html: string; references: readonly DocumentReferences[] }
>();

/**
 * What a browser reads from a document in each scripting mode, each with its
 * own base. `<noscript>` content, including a `<base>` inside it, applies only
 * without scripting, so a document that has `<noscript>` is parsed both ways.
 */
function documentReferences(
	document: ClientDocument,
): readonly DocumentReferences[] {
	const cached = parsedDocuments.get(document);
	if (cached?.html === document.html) return cached.references;
	// An iframe `srcdoc` is a document of its own that the browser loads too.
	// Its fallback base URL is the parent's base, so its own `<base>` is
	// resolved against that, and without one it takes the parent's. Scripting
	// starts as one setting for the page, so a `<noscript>` in any document
	// parses the whole tree both ways; a sandboxed frame without
	// `allow-scripts` then runs its srcdoc with scripting disabled.
	const parseTree = (scriptingEnabled: boolean) => {
		const tree: DocumentReferences[] = [];
		let noscript = false;
		const pending: {
			source: string;
			inherited: readonly DocumentBase[];
			policies: readonly BasePolicy[];
			scriptingEnabled: boolean;
		}[] = [
			{
				source: document.html,
				inherited: [],
				policies: [],
				scriptingEnabled,
			},
		];
		for (let next = pending.pop(); next; next = pending.pop()) {
			noscript ||= /<noscript/i.test(next.source);
			const { references: parsed, srcdocs } = parseReferences(
				next.source,
				next.scriptingEnabled,
				next.inherited,
				next.policies,
			);
			tree.push(parsed);
			for (const { source, scriptsAllowed, policies } of srcdocs)
				pending.push({
					source,
					inherited: parsed.bases,
					policies,
					scriptingEnabled:
						next.scriptingEnabled && scriptsAllowed,
				});
		}
		return { tree, noscript };
	};
	// The scripting-enabled parse is the page as a browser runs it; the
	// scripting-disabled one adds what `<noscript>` declares.
	const withScripting = parseTree(true);
	const references = withScripting.noscript
		? [...withScripting.tree, ...parseTree(false).tree]
		: withScripting.tree;
	parsedDocuments.set(document, {
		html: document.html,
		references,
	});
	return references;
}

/**
 * Parses a document as the HTML standard does. Comments and text are not
 * elements, and template contents are a separate fragment outside the
 * document tree.
 */
function parseReferences(
	source: string,
	scriptingEnabled: boolean,
	inheritedBases: readonly DocumentBase[],
	inheritedPolicies: readonly BasePolicy[],
): {
	references: DocumentReferences;
	/** Each iframe srcdoc, and whether its sandbox, if any, allows scripts. */
	srcdocs: InlineDocument[];
} {
	const references: DocumentReferences = {
		bases: inheritedBases,
		urls: [],
		requests: [],
	};
	let base: DocumentBase | undefined;
	const basePolicies = [...inheritedPolicies];
	let policySnapshot = inheritedPolicies;
	const currentPolicies = () => {
		if (policySnapshot.length !== basePolicies.length)
			policySnapshot = [...basePolicies];
		return policySnapshot;
	};
	const srcdocs: InlineDocument[] = [];
	// Walks in tree order without recursion, so deep markup cannot exhaust the stack.
	const pending = [
		...parse(source, { scriptingEnabled }).childNodes,
	].reverse();
	for (let node = pending.pop(); node; node = pending.pop()) {
		if (!("tagName" in node)) continue;
		const isBase =
			node.tagName === "base" &&
			node.namespaceURI === html.NS.HTML;
		const isLink =
			node.tagName === "link" &&
			node.namespaceURI === html.NS.HTML;
		const linkRelations = isLink
			? (attribute(node, "rel") ?? "")
					.toLowerCase()
					.split(htmlWhitespace)
			: [];
		for (const { name, value } of node.attrs) {
			// A base URL only resolves other references; it is not itself a request.
			if (
				name === "srcset" ||
				name === "imagesrcset" ||
				name === "data-srcset"
			)
				// A loop, not a spread: a generated srcset can exceed the argument limit.
				for (const url of srcsetUrls(value))
					references.urls.push(url);
			else if (
				(urlAttribute.test(name) &&
					!(
						name === "href" &&
						(isBase ||
							(linkRelations.includes("canonical") &&
								!linkRelations.some((relation) =>
									fetchedLinkRelations.has(relation),
								)))
					) &&
					// An iframe with `srcdoc` loads it instead of its `src`.
					!(
						name === "src" &&
						node.tagName === "iframe" &&
						node.namespaceURI === html.NS.HTML &&
						attribute(node, "srcdoc") !== undefined
					)) ||
				// `<object data>` loads its resource; `data` elsewhere does not.
				(name === "data" &&
					node.tagName === "object" &&
					node.namespaceURI === html.NS.HTML)
			)
				references.urls.push(value);
			if (
				name === "style" ||
				// SVG presentation attributes that take a CSS `url()` resource.
				(node.namespaceURI === html.NS.SVG &&
					svgUrlAttribute.test(name))
			)
				for (const url of cssUrls(value))
					references.urls.push(url);
		}
		// An inline SVG `<style>` is a style sheet too (SVG 2 §6.3).
		if (
			node.tagName === "style" &&
			(node.namespaceURI === html.NS.HTML ||
				node.namespaceURI === html.NS.SVG)
		)
			for (const url of cssUrls(textContent(node)))
				references.urls.push(url);
		if (node.namespaceURI === html.NS.HTML) {
			const href = node.attrs.find(
				({ name }) => name === "href",
			)?.value;
			if (
				node.tagName === "meta" &&
				node.parentNode &&
				"tagName" in node.parentNode &&
				node.parentNode.tagName === "head" &&
				attribute(node, "http-equiv")?.toLowerCase() ===
					"content-security-policy"
			) {
				const content = attribute(node, "content") ?? "";
				const sources = baseUriSources(content);
				if (content.includes(",")) {
					// HTML specifies one meta policy. Chromium also accepts a list.
					// Record the two interpretations without mixing their policies.
					if (sources)
						basePolicies.push({ sources, engine: "standard" });
					for (const entry of content.split(",")) {
						const listSources = baseUriSources(entry);
						if (listSources)
							basePolicies.push({
								sources: listSources,
								engine: "chromium",
							});
					}
				} else if (sources) basePolicies.push({ sources });
			}
			if (isBase && href !== undefined)
				base ??= { href, policies: currentPolicies() };
			// Astro preloads an island with `<link rel="preload" as="fetch">`.
			if (
				isLink &&
				href !== undefined &&
				linkRelations.includes("preload") &&
				attribute(node, "as")?.toLowerCase() === "fetch"
			)
				references.requests.push(href);
			if (node.tagName === "iframe") {
				const srcdoc = attribute(node, "srcdoc");
				const sandbox = attribute(node, "sandbox");
				if (srcdoc !== undefined)
					srcdocs.push({
						source: srcdoc,
						// A srcdoc inherits the policies in force when it is created.
						policies: currentPolicies(),
						scriptsAllowed:
							sandbox === undefined ||
							sandbox
								.toLowerCase()
								.split(/[\t\n\f\r ]+/)
								.includes("allow-scripts"),
					});
			}
			// A data block such as `type="text/plain"` never runs; Astro's island
			// script is a module.
			// A script with `src` runs the external file, not its text, and no
			// script runs where scripting is disabled (a sandboxed frame).
			if (
				scriptingEnabled &&
				node.tagName === "script" &&
				attribute(node, "src") === undefined &&
				executableScriptType.test(
					attribute(node, "type")?.trim() ?? "",
				)
			)
				for (const [, literal = ""] of textContent(
					node,
				).matchAll(/\bfetch\(\s*"((?:[^"\\]|\\.)*)"/g))
					try {
						// Astro writes the fetch URL as a JSON string.
						references.requests.push(
							JSON.parse(`"${literal}"`) as string,
						);
					} catch {
						// Not a JSON string, so not Astro's island request.
					}
		}
		for (
			let index = node.childNodes.length - 1;
			index >= 0;
			index--
		)
			pending.push(node.childNodes[index]!);
	}
	if (
		base &&
		!base.policies.some(
			({ sources, engine }) =>
				engine === undefined &&
				sources.every(
					(source) => source.toLowerCase() === "'none'",
				),
		)
	)
		references.bases = [...inheritedBases, base];
	return { references, srcdocs };
}

const cspHostSource =
	/^(?:([a-z][a-z\d+.-]*:)\/\/)?(\*|(?:\*\.)?[a-z\d.-]+)(?::(\*|\d+))?(\/[^?#]*)?$/i;

function parseCspHostSource(
	source: string,
	chromium: boolean,
): RegExpExecArray | null {
	const exact = cspHostSource.exec(source);
	if (exact || !chromium) return exact;
	// Chromium drops query and fragment text only after it has parsed a host
	// source with a path.
	const hostWithPath = cspHostSource.exec(
		source.split(/[?#]/, 1)[0]!,
	);
	return hostWithPath?.[4] ? hostWithPath : null;
}

// Decode each segment without turning a percent-encoded slash into a separator.
const decodeCspSegment = (value: string) =>
	value.replace(/%([\da-f]{2})/gi, (_, hex: string) =>
		String.fromCharCode(Number.parseInt(hex, 16)),
	);

function matchesBaseSource(
	source: string,
	url: URL,
	origin: URL,
	ignorePath = false,
	chromium = false,
): boolean {
	const keyword = source.toLowerCase();
	if (keyword === "*")
		return (
			/^https?:$/.test(url.protocol) ||
			url.protocol === origin.protocol
		);
	if (keyword === "'self'") {
		if (url.protocol === "blob:") return false;
		return (
			url.origin === origin.origin ||
			(url.hostname === origin.hostname &&
				url.port === origin.port &&
				(url.protocol === "https:" ||
					url.protocol === "wss:" ||
					(origin.protocol === "http:" &&
						url.protocol === "ws:")))
		);
	}
	const matchesScheme = (scheme: string) =>
		scheme === url.protocol ||
		(scheme === "http:" && url.protocol === "https:") ||
		(scheme === "ws:" &&
			(url.protocol === "wss:" ||
				(!chromium && /^https?:$/.test(url.protocol)))) ||
		(!chromium &&
			scheme === "wss:" &&
			url.protocol === "https:");
	if (/^[a-z][a-z\d+.-]*:$/.test(keyword))
		return matchesScheme(keyword);
	const hostSource = parseCspHostSource(source, chromium);
	if (!hostSource) return false;
	const [, scheme, host, port, path] = hostSource;
	const hostname = host!.toLowerCase();
	const sourceScheme = scheme?.toLowerCase() ?? origin.protocol;
	if (!matchesScheme(sourceScheme) || !url.hostname)
		return false;
	if (
		hostname !== "*" &&
		(hostname.startsWith("*.")
			? !url.hostname.endsWith(hostname.slice(1))
			: url.hostname !== hostname)
	)
		return false;
	const defaultPort = /^(?:https|wss):$/.test(url.protocol)
		? 443
		: /^(?:http|ws):$/.test(url.protocol)
			? 80
			: url.protocol === "ftp:"
				? 21
				: undefined;
	const actualPort = url.port ? Number(url.port) : defaultPort;
	// Chromium also permits an HTTP default port to upgrade with the scheme.
	const upgradedPort =
		chromium &&
		((sourceScheme === "http:" && url.protocol === "https:") ||
			(sourceScheme === "ws:" && url.protocol === "wss:")) &&
		actualPort === 443 &&
		(Number(port) === 80 ||
			(sourceScheme === "http:" && Number(port) === 443));
	if (
		chromium &&
		sourceScheme !== url.protocol &&
		port !== undefined &&
		port !== "*" &&
		!upgradedPort
	)
		return false;
	if (
		port === undefined
			? url.port !== ""
			: port !== "*" &&
				Number(port) !== actualPort &&
				!upgradedPort
	)
		return false;
	if (ignorePath || !path || path === "/") return true;
	if (chromium) {
		const actual = decodeCspSegment(url.pathname);
		const expected = decodeCspSegment(path);
		return expected.endsWith("/")
			? actual.startsWith(expected)
			: actual === expected;
	}
	const actual = url.pathname.split("/");
	const expected = path.split("/");
	const prefix = path.endsWith("/");
	if (prefix) expected.pop();
	return (
		(prefix
			? actual.length >= expected.length + 1
			: actual.length === expected.length) &&
		expected.every(
			(part, index) =>
				decodeCspSegment(part) ===
				decodeCspSegment(actual[index]!),
		)
	);
}

/** A synthetic 404 path can leave the policy's path match indeterminate. */
function basePolicyDecision(
	policy: BasePolicy,
	url: URL,
	origin: URL,
	fixedSegments: number | undefined,
	chromium: boolean,
): boolean | undefined {
	let possible = false;
	for (const source of policy.sources) {
		const sourcePath = parseCspHostSource(source, chromium)?.[4];
		if (
			fixedSegments !== undefined &&
			sourcePath &&
			sourcePath !== "/" &&
			matchesBaseSource(source, url, origin, true, chromium)
		) {
			const expectedPath = chromium
				? decodeCspSegment(sourcePath)
				: sourcePath;
			const expected = expectedPath.slice(1).split("/");
			const isPrefix = expectedPath.endsWith("/");
			if (isPrefix) expected.pop();
			const fixedPath = url.pathname
				.split("/")
				.slice(1, fixedSegments + 1);
			const fixed = chromium
				? fixedPath.flatMap((part) =>
						decodeCspSegment(part).split("/"),
					)
				: fixedPath;
			if (
				expected.some(
					(part, index) =>
						index < fixed.length &&
						(chromium
							? part !== fixed[index]
							: decodeCspSegment(part) !==
								decodeCspSegment(fixed[index]!)),
				)
			)
				continue;
			if (isPrefix && expected.length <= fixed.length)
				return true;
			possible = true;
		} else if (
			matchesBaseSource(source, url, origin, false, chromium)
		)
			return true;
	}
	return possible ? undefined : false;
}

const cspOriginSamples = new WeakMap<
	readonly DocumentBase[],
	readonly (URL | undefined)[]
>();

/** A fixed deployment origin must be used for every policy in a base chain. */
function policyOrigins(
	hrefs: readonly DocumentBase[],
	placeholder: URL,
): readonly (URL | undefined)[] {
	const cached = cspOriginSamples.get(hrefs);
	if (cached) return cached;
	const hosts = new Set([placeholder.hostname]);
	const wildcardSuffixes = new Set<string>();
	const ports = new Set(["", "80", "443"]);
	for (const { href, policies } of hrefs) {
		// A literal base can match 'self' when the deployment uses its origin.
		if (URL.canParse(href, placeholder)) {
			const base = new URL(href, placeholder);
			if (base.hostname) hosts.add(base.hostname);
			ports.add(base.port);
		}
		for (const { sources } of policies)
			for (const source of sources) {
				const host = parseCspHostSource(source, true);
				if (!host) continue;
				const hostname = host[2]!.toLowerCase();
				if (hostname.startsWith("*."))
					wildcardSuffixes.add(hostname.slice(1));
				else if (hostname !== "*") hosts.add(hostname);
				if (host[3] && host[3] !== "*")
					ports.add(String(Number(host[3])));
			}
	}
	// One new label represents the hosts matching a suffix without matching
	// narrower suffixes or a separately listed host.
	let label = "csp";
	while (
		[...hosts, ...wildcardSuffixes].some((host) =>
			host.split(".").includes(label),
		)
	)
		label += "-x";
	for (const suffix of wildcardSuffixes)
		hosts.add(`${label}${suffix}`);
	let unlistedPort = 49152;
	while (
		unlistedPort <= 65535 &&
		ports.has(String(unlistedPort))
	)
		unlistedPort++;
	if (unlistedPort <= 65535) ports.add(String(unlistedPort));
	// A large allowlist can imply a quadratic number of origin combinations.
	// The undefined sample keeps indeterminate evidence without allocating them.
	if (hosts.size * ports.size * 2 > maxBaseCandidates) {
		const samples = [placeholder, undefined];
		cspOriginSamples.set(hrefs, samples);
		return samples;
	}
	const origins = new Map<string, URL>();
	for (const hostname of hosts)
		for (const port of ports)
			for (const scheme of ["http", "https"]) {
				const value = `${scheme}://${hostname}${port ? `:${port}` : ""}`;
				if (!URL.canParse(value)) continue;
				const url = new URL(value);
				origins.set(url.origin, url);
			}
	const result = [...origins.values()];
	cspOriginSamples.set(hrefs, result);
	return result;
}

/**
 * The URLs that relative references in a document resolve against: each public
 * document URL, or the first `<base href>` resolved against it, as in a browser.
 * The browser falls back to the document URL for a `data:` or `javascript:` base.
 */
function* documentBases(
	urls: readonly (string | undefined)[],
	hrefs: readonly DocumentBase[],
	origin: string,
	document: ClientDocument,
	originKnown: boolean,
): Iterable<string | undefined> {
	if (!hrefs.length) {
		for (const url of urls) {
			yield url === undefined ? undefined : `${origin}${url}`;
			if (url !== undefined && !originKnown)
				yield `${unknownHttpOrigin}${url}`;
		}
		return;
	}
	const appOrigin = new URL(origin);
	const direct =
		document.fallbackScope === undefined
			? undefined
			: new Set(document.urls);
	const policies = hrefs.flatMap(({ policies }) => policies);
	const origins = originKnown
		? [appOrigin]
		: policies.length
			? policyOrigins(hrefs, appOrigin)
			: [appOrigin, new URL(unknownHttpOrigin)];
	const hasEncodedSlash =
		hrefs.some(({ href }) => /%2f/i.test(href)) ||
		urls.some((url) => url !== undefined && /%2f/i.test(url));
	const browserModes = policies.some(
		({ sources, engine }) =>
			engine !== undefined ||
			sources.some((source) => {
				if (/^wss?:$/i.test(source)) return true;
				const host = parseCspHostSource(source, true);
				if (!host) return false;
				const scheme = host[1]?.toLowerCase();
				return (
					scheme === "http:" ||
					scheme === "ws:" ||
					scheme === "wss:" ||
					/[?#]/.test(source) ||
					(Boolean(host[4]) &&
						(hasEncodedSlash || /%2f/i.test(host[4]!))) ||
					(scheme === undefined &&
						(!originKnown || appOrigin.protocol === "http:"))
				);
			}),
	)
		? [false, true]
		: [false];
	for (const url of urls) {
		if (url === undefined) {
			yield undefined;
			continue;
		}
		const results = new Set<string | undefined>();
		for (const policyOrigin of origins) {
			if (!policyOrigin) {
				results.add(undefined);
				continue;
			}
			const resolutionOrigin = originKnown
				? appOrigin
				: new URL(appOrigin);
			if (!originKnown)
				resolutionOrigin.protocol = policyOrigin.protocol;
			for (const chromium of browserModes)
				for (const resolved of resolveDocumentBases(
					url,
					hrefs,
					resolutionOrigin,
					policyOrigin,
					direct !== undefined && !direct.has(url)
						? document.fallbackScope === "/"
							? 0
							: document.fallbackScope!.split("/").length - 1
						: undefined,
					chromium,
				))
					results.add(resolved);
		}
		yield* results;
	}
}

/** Counts the segments shared by every pathname represented by a 404 sample. */
function resolvedPathPrefix(
	base: string,
	href: string,
	next: URL,
	fixedSegments: number | undefined,
): number | undefined {
	if (fixedSegments === undefined) return undefined;
	const alternate = new URL(base);
	if (pathIndependent(href, alternate.protocol))
		return undefined;
	const parts = alternate.pathname.split("/");
	for (
		let index = fixedSegments + 1;
		index < parts.length;
		index++
	)
		if (parts[index])
			parts[index] = parts[index] === "~" ? "~other~" : "~";
	alternate.pathname = parts.join("/");
	const other = new URL(href, alternate);
	if (next.pathname === other.pathname) return undefined;
	const actual = next.pathname.slice(1).split("/");
	const varied = other.pathname.slice(1).split("/");
	let count = 0;
	while (
		count < actual.length &&
		actual[count] === varied[count]
	)
		count++;
	return count;
}

// Bound unresolved base-chain exploration on hypothetical 404 URLs.
const maxBaseCandidates = 256;

function resolveDocumentBases(
	url: string,
	hrefs: readonly DocumentBase[],
	appOrigin: URL,
	policyOrigin: URL,
	fixedSegments: number | undefined,
	chromium: boolean,
): Iterable<string | undefined> {
	let bases = new Map([
		[`${appOrigin.origin}${url}`, fixedSegments],
	]);
	for (const { href, policies } of hrefs) {
		const updated = new Map<string, number | undefined>();
		const keep = (base: string, fixed: number | undefined) => {
			const existing = updated.get(base);
			updated.set(
				base,
				existing === undefined
					? fixed
					: Math.min(existing, fixed ?? existing),
			);
		};
		for (const [base, fixed] of bases) {
			const next = URL.canParse(href, base)
				? new URL(href, base)
				: undefined;
			// The browser retains the fallback for unusable base URLs.
			if (
				!next ||
				next.protocol === "data:" ||
				next.protocol === "javascript:"
			) {
				keep(base, fixed);
				continue;
			}
			const nextFixed = resolvedPathPrefix(
				base,
				href,
				next,
				fixed,
			);
			let allowed = true;
			let blocked = false;
			let policyTarget = next;
			if (
				next.origin === appOrigin.origin &&
				policyOrigin.origin !== appOrigin.origin
			) {
				policyTarget = new URL(policyOrigin);
				policyTarget.pathname = next.pathname;
			}
			for (const policy of policies) {
				if (
					policy.engine &&
					(policy.engine === "chromium") !== chromium
				)
					continue;
				const result = basePolicyDecision(
					policy,
					policyTarget,
					policyOrigin,
					nextFixed,
					chromium,
				);
				allowed &&= result !== false;
				blocked ||= result !== true;
			}
			// Preserve both branches while a policy decision is indeterminate.
			if (allowed) keep(next.href, nextFixed);
			if (blocked) keep(base, fixed);
			if (updated.size > maxBaseCandidates) return [undefined];
		}
		bases = updated;
	}
	return bases.keys();
}

/**
 * Astro routes indexed by the literal segments their pattern starts with, so a
 * concrete path is matched only against routes whose literal prefix it can
 * meet: `/docs/s1/` never reaches `/api/r1/[id]`. Only segments that every
 * spelling leaves unchanged are indexed, and a case-insensitive pattern keeps
 * no prefix.
 */
interface RouteIndexNode {
	routes: IntegrationResolvedRoute[];
	children: Map<string, RouteIndexNode>;
}

function routeIndex(
	routes: readonly IntegrationResolvedRoute[],
): RouteIndexNode {
	const root: RouteIndexNode = {
		routes: [],
		children: new Map(),
	};
	for (const route of routes) {
		let node = root;
		if (!route.patternRegex.flags.includes("i"))
			for (const segment of route.pattern.split("/").slice(1)) {
				// Astro escapes some literal characters in its regex (`#` as
				// `%23`); a segment of other characters is left unindexed.
				if (!/^[A-Za-z0-9._~!$&'()*+,;=:@-]*$/.test(segment))
					break;
				let child = node.children.get(segment);
				if (!child) {
					child = { routes: [], children: new Map() };
					node.children.set(segment, child);
				}
				node = child;
			}
		node.routes.push(route);
	}
	return root;
}

/** The indexed routes that can match `pathname`, after removing `base` as Astro does. */
function routeCandidates(
	pathname: string,
	appBase: string,
	root: RouteIndexNode,
): IntegrationResolvedRoute[] {
	const path =
		appBase === "/"
			? pathname
			: pathname === appBase
				? "/"
				: pathname.startsWith(`${appBase}/`)
					? pathname.slice(appBase.length)
					: undefined;
	if (path === undefined) return [];
	// Loops, not spreads: a bucket can exceed the argument limit.
	const found: IntegrationResolvedRoute[] = [];
	let node: RouteIndexNode | undefined = root;
	for (const segment of path.split("/").slice(1)) {
		for (const route of node.routes) found.push(route);
		let decoded = segment;
		try {
			// As `matchesRoute` decodes: `%2F` stays escaped.
			decoded = decodeURI(segment);
		} catch {
			// Astro matches an undecodable segment as it is.
		}
		node = node.children.get(decoded);
		if (!node) return found;
	}
	const pending = [node];
	for (let next = pending.pop(); next; next = pending.pop()) {
		for (const route of next.routes) found.push(route);
		for (const child of next.children.values())
			pending.push(child);
	}
	return found;
}

/**
 * Whether Astro's route regex accepts a request pathname, matched as Astro
 * matches it: below `base` and decoded. Under "ignore" it accepts both slash
 * spellings of the endpoint.
 */
function matchesRoute(
	pathname: string,
	appBase: string,
	routePattern: RegExp | undefined,
): boolean {
	if (!routePattern) return false;
	const path =
		appBase === "/"
			? pathname
			: pathname === appBase
				? "/"
				: pathname.startsWith(`${appBase}/`)
					? pathname.slice(appBase.length)
					: undefined;
	if (path === undefined) return false;
	try {
		return routePattern.test(decodeURI(path));
	} catch {
		return routePattern.test(path);
	}
}

/**
 * A URL as the URL parser reads it: without leading and trailing C0 controls
 * and spaces, and without any tab or newline. Unlike `trim()`, it keeps other
 * whitespace such as U+00A0, which the parser encodes as part of the path.
 */
function urlInput(value: string): string {
	let start = 0;
	let end = value.length;
	while (start < end && value.charCodeAt(start) <= 0x20) start++;
	while (end > start && value.charCodeAt(end - 1) <= 0x20) end--;
	return value.slice(start, end).replace(/[\t\n\r]/g, "");
}

// Root-relative URLs and absolute URLs with an authority or another scheme
// do not depend on the document path. Same-scheme `https:x` is still relative.
function pathIndependent(
	value: string,
	protocol: string,
): boolean {
	const trimmed = urlInput(value);
	if (/^[\\/]/.test(trimmed)) return true;
	const scheme = /^([A-Za-z][A-Za-z\d+.-]*):(.*)$/s.exec(
		trimmed,
	);
	return (
		scheme !== null &&
		(`${scheme[1]!.toLowerCase()}:` !== protocol ||
			/^[\\/]/.test(scheme[2]!))
	);
}

/**
 * The URLs a document answers when resolving `reference`. A recursive 404 page
 * also answers every missing URL below its scope, so a relative reference can
 * resolve from any depth there. One URL per depth that the reference and the
 * document's base can climb out of covers every distinct result.
 */
function servedUrls(
	document: ClientDocument,
	reference: string,
	hrefs: readonly DocumentBase[],
	origin: string,
	endpoint?: string,
): readonly (string | undefined)[] {
	if (document.fallbackScope === undefined) return document.urls;
	const { protocol } = new URL(origin);
	const samplesHttp = origin === unknownOrigin;
	const independent = (value: string) =>
		pathIndependent(value, protocol) &&
		(!samplesHttp || pathIndependent(value, "http:"));
	// A browser ignores a data:, javascript: or unparsable base and keeps the
	// one it had, so such a base neither fixes the depth nor climbs. Any base in
	// the chain that does not depend on the page path fixes every later one.
	const validBases = hrefs.filter(
		({ href }) =>
			!/^(?:data|javascript):/i.test(urlInput(href)) &&
			(URL.canParse(href, origin) ||
				(samplesHttp && URL.canParse(href, unknownHttpOrigin))),
	);
	const unrestricted = validBases.filter(
		({ policies }) => policies.length === 0,
	);
	if (
		independent(reference) ||
		unrestricted.some(({ href }) => independent(href))
	)
		return document.urls;
	const relative = validBases.filter(
		({ href }) => !independent(href),
	);
	const scope =
		document.fallbackScope === "/" ? "" : document.fallbackScope;
	// The reference and a relative <base href> can each climb path segments.
	// Only `..` segments (also spelled `%2e`) remove a segment from the path the
	// reference resolves against; `./` and named segments never climb, so a long
	// reference of them adds no depth. URL parsing treats a backslash as a path
	// separator for HTTP(S) URLs, and separators in a query or fragment do not
	// navigate.
	// Tabs and newlines the URL parser drops can hide a `..` segment, and so
	// can the document's own scheme, which keeps `https:../` relative (any
	// other scheme was already treated as path-independent).
	const pathSegments = (value: string) =>
		(
			urlInput(value)
				.replace(/^[A-Za-z][A-Za-z\d+.-]*:/, "")
				.split(/[?#]/, 1)[0] ?? ""
		).split(/[\\/]/);
	const isUp = (segment: string) =>
		/^(?:\.|%2e){2}$/i.test(segment);
	// Each relative URL removes some directory segments and then adds others.
	const pathEffect = (value: string) => {
		let climb = 0;
		let named = 0;
		const segments = pathSegments(value);
		for (const [index, segment] of segments.entries()) {
			if (isUp(segment)) {
				if (named > 0) named--;
				else climb++;
			} else if (
				index < segments.length - 1 &&
				!/^(?:\.|%2e)$/i.test(segment)
			)
				// A final named segment is a file name, not a new directory.
				named++;
		}
		return { climb, named };
	};
	// Collapse base chains with the same effect on the document path. A base
	// subject to CSP can be skipped independently of the other base elements.
	let states = new Map([["0:0", { climb: 0, named: 0 }]]);
	for (const { href, policies } of relative) {
		const effect = pathEffect(href);
		const next = policies.length
			? new Map(states)
			: new Map<string, typeof effect>();
		for (const state of states.values()) {
			const climb =
				state.climb + Math.max(0, effect.climb - state.named);
			const named =
				effect.named + Math.max(0, state.named - effect.climb);
			next.set(`${climb}:${named}`, { climb, named });
			if (next.size > maxBaseCandidates)
				return [...document.urls, undefined];
		}
		states = next;
	}
	const final = pathEffect(reference);
	const climbs = new Set(
		[...states.values()].map(
			({ climb, named }) =>
				climb + Math.max(0, final.climb - named),
		),
	);
	// A reference reaches the endpoint from a document in the endpoint's own
	// directory or any of its ancestors inside the scope, after climbing out of
	// the segments below it; segment names do not matter once climbed. A
	// document below the endpoint's own path also reaches its slash spelling
	// (`./?href=x` from `/docs/_image/missing`), so that path is sampled too.
	const directories = new Set([scope]);
	if (endpoint !== undefined) {
		const parts = endpoint.split("/").slice(1);
		for (let length = parts.length; length >= 0; length--) {
			const directory = parts.slice(0, length).join("/");
			const path = directory ? `/${directory}` : "";
			if (path === scope || path.startsWith(`${scope}/`))
				directories.add(path);
		}
	}
	// From a document `depth` segments below a directory, the chain lands at or
	// above that directory only when `depth` is within the directory's own
	// depth of its net climb; a landing below it stays inside the sampled `_`
	// segments, which name no endpoint. Only those depths are sampled, so a
	// reference with 30,000 `../` adds a few paths, not 30,000.
	const urls = new Set(document.urls);
	// Account for path characters before materializing large depth samples.
	let sampledCharacters = 0;
	for (const directory of directories) {
		const directoryDepth = directory.split("/").length - 1;
		for (const netClimb of climbs)
			for (
				let depth = Math.max(0, netClimb - directoryDepth - 1);
				depth < netClimb + 2;
				depth++
			) {
				sampledCharacters += directory.length + 2 * depth + 2;
				if (sampledCharacters > 1024 * 1024)
					return [...document.urls, undefined];
				urls.add(`${directory}/${"_/".repeat(depth)}_`);
			}
	}
	return [...urls];
}

function referenceBaseUrls(
	document: ClientDocument,
	hrefs: readonly DocumentBase[],
	origin: string,
	originKnown: boolean,
) {
	if (document.fallbackScope === undefined) {
		let bases: (string | undefined)[] | undefined;
		return () =>
			(bases ??= [
				...documentBases(
					document.urls,
					hrefs,
					origin,
					document,
					originKnown,
				),
			]);
	}
	// The path and climb of each reference determine the recursive 404 samples.
	return (reference: string, endpoints: readonly string[]) =>
		documentBases(
			[
				...new Set(
					endpoints.flatMap((endpoint) =>
						servedUrls(
							document,
							reference,
							hrefs,
							origin,
							endpoint,
						),
					),
				),
			],
			hrefs,
			origin,
			document,
			originKnown,
		);
}

/**
 * Matches a request to the application's endpoint in a URL attribute, a
 * `srcset` candidate or CSS url(), not in text, a comment or a URL on another
 * origin such as a CDN. Each reference resolves against the document base as a
 * browser resolves it, and a request has a query. Without `site`, the
 * application's origin is unknown, so every absolute or protocol-relative URL
 * counts as another origin: an absolute same-origin request needs `site`.
 * This also applies to absolute base URLs. CSP samples do not identify the
 * application's actual deployment host.
 * Astro's `<Image>` and `getImage()` emit root-relative endpoint URLs.
 */
function requestsEndpoint(
	documents: readonly ClientDocument[],
	endpoints: readonly string[],
	site: string | undefined,
	appBase: string,
	routePattern: RegExp | undefined,
): boolean {
	const origin = site ? new URL(site).origin : unknownOrigin;
	for (const document of documents) {
		for (const references of documentReferences(document)) {
			const basesFor = referenceBaseUrls(
				document,
				references.bases,
				origin,
				Boolean(site),
			);
			for (const reference of references.urls)
				for (const base of basesFor(reference, endpoints)) {
					const fallbackBase = base ?? origin;
					const resolved = URL.canParse(reference, fallbackBase)
						? new URL(reference, fallbackBase)
						: undefined;
					if (
						base === undefined &&
						resolved &&
						!pathIndependent(reference, resolved.protocol) &&
						(resolved.search !== "" ||
							/^[#?]|^$/.test(urlInput(reference)))
					)
						return true;
					if (
						resolved &&
						(resolved.origin === origin ||
							(!site &&
								resolved.origin === unknownHttpOrigin)) &&
						resolved.search !== "" &&
						(endpoints.includes(resolved.pathname) ||
							matchesRoute(
								resolved.pathname,
								appBase,
								routePattern,
							))
					)
						return true;
				}
		}
	}
	return false;
}

/**
 * Matches Astro's generated island preload link or fetch call to the
 * application's island endpoint, not page text, a comment or another origin.
 */
function requestsServerIsland(
	documents: readonly ClientDocument[],
	base: string,
	site: string | undefined,
	routePattern: RegExp | undefined,
): boolean {
	// Astro 7.1.6 registers `/_server-islands/[name]`: one segment below it.
	const pattern =
		routePattern ?? /^\/_server-islands\/([^/]+?)\/?$/;
	const origin = site ? new URL(site).origin : unknownOrigin;
	const prefix = withBase(base, "/_server-islands/");
	const endpoints = [withBase(base, "/_server-islands")];
	for (const document of documents) {
		for (const references of documentReferences(document)) {
			const basesFor = referenceBaseUrls(
				document,
				references.bases,
				origin,
				Boolean(site),
			);
			for (const target of references.requests)
				for (const documentBase of basesFor(target, endpoints)) {
					const fallbackBase = documentBase ?? origin;
					const resolved = URL.canParse(target, fallbackBase)
						? new URL(target, fallbackBase)
						: undefined;
					if (
						documentBase === undefined &&
						resolved &&
						!pathIndependent(target, resolved.protocol)
					)
						return true;
					if (
						resolved &&
						(resolved.origin === origin ||
							(!site &&
								resolved.origin === unknownHttpOrigin)) &&
						resolved.pathname.startsWith(prefix) &&
						matchesRoute(resolved.pathname, base, pattern)
					)
						return true;
				}
		}
	}
	return false;
}

type RequirementEvidence = Pick<
	RouteEvidence,
	| "base"
	| "site"
	| "resolvedRoutes"
	| "hasServerIslands"
	| "hasRuntimeImages"
	| "imageEndpoint"
> & { clientDocuments: readonly ClientDocument[] };

function isActiveInternalRoute(
	route: IntegrationResolvedRoute,
	evidence: RequirementEvidence,
): boolean {
	const { imageEndpoint } = evidence;
	if (route.origin !== "internal") return true;
	// Astro 7.1.6 registers these exact patterns; a configured image endpoint
	// such as `/_server-islands/media/resize` is a different route.
	if (route.pattern === "/_actions/[...path]") return true;
	// A 404 alias can still serve its document when the route is inactive,
	// but its HTML is not evidence for the endpoint that would take that URL.
	const clientDocuments = evidence.clientDocuments.map(
		(document) => {
			const aliases = document.conditionalAliases?.get(route);
			return aliases &&
				document.urls.some((url) => aliases.has(url))
				? {
						...document,
						urls: document.urls.filter(
							(url) => !aliases.has(url),
						),
					}
				: document;
		},
	);
	if (route.pattern === "/_server-islands/[name]")
		return (
			evidence.hasServerIslands ||
			requestsServerIsland(
				clientDocuments,
				evidence.base,
				evidence.site,
				route.patternRegex,
			)
		);
	// Astro 7.1.6 registers two internal endpoints, actions and the image
	// endpoint, whose pattern `parseRoute` derives from `image.endpoint.route`
	// with the configured page extensions (`/media/resize.ts` registers
	// `/media/resize`); its internal `/404` and island routes are pages.
	if (route.type === "endpoint")
		return (
			evidence.hasRuntimeImages ||
			requestsEndpoint(
				clientDocuments,
				// Astro builds image URLs as `joinPaths(BASE_URL, endpoint.route)`;
				// the registered path also answers, so both are sampled.
				[
					withBase(evidence.base, imageEndpoint),
					withBase(evidence.base, route.pattern),
				],
				evidence.site,
				evidence.base,
				route.patternRegex,
			)
		);
	return false;
}

/** Runtime requirements are independent of whether Astro emitted a valid handler. */
export function requiredOnDemandRoutes(
	evidence: RequirementEvidence,
): IntegrationResolvedRoute[] {
	return evidence.resolvedRoutes.filter(
		(route) =>
			(route.type === "page" || route.type === "endpoint") &&
			!route.isPrerendered &&
			isActiveInternalRoute(route, evidence),
	);
}

/**
 * The page route that owns a page's file: its one emitter, or, for a file no
 * page reported writing, the route whose pattern matches the URL. Such a file
 * is a public file at the page's output path (`public/empty/index.html` beside
 * a bodyless `/empty/`), which the static host serves there, as the merge-base
 * planner identified it. Conflicting emitters own nothing.
 */
function pageOwner(
	emitters: readonly IntegrationResolvedRoute[],
	routes: readonly IntegrationResolvedRoute[],
	url: string,
): IntegrationResolvedRoute | undefined {
	if (emitters.length === 1) return emitters[0];
	return emitters.length === 0
		? publicFileRoute(routes, url)
		: undefined;
}

/** The prerendered page route that owns a URL by its pattern alone. */
function publicFileRoute(
	routes: readonly IntegrationResolvedRoute[],
	url: string,
): IntegrationResolvedRoute | undefined {
	const pages = routes.filter(
		(route) => route.type === "page" && route.isPrerendered,
	);
	// A route that accepts the URL as Astro spelled it outranks one that only
	// accepts its NFC spelling: `e\u0301/` from `/e[id]` is not the page `/é`.
	const raw = pages.filter((route) =>
		route.patternRegex.test(url),
	);
	const matches = raw.length
		? raw
		: pages.filter((route) =>
				matchesPageUrl(route.patternRegex, url),
			);
	const exact = matches.find(
		(route) =>
			route.pattern.replace(/\/$/, "") ===
			url.replace(/\/$/, ""),
	);
	// The resolved routes are already in Astro's precedence order.
	return exact ?? matches[0];
}

function compareCodeUnits(a: string, b: string): number {
	if (a < b) return -1;
	return a > b ? 1 : 0;
}

/** Reconciles Astro patterns with actual emitted Client Artifact files. */
export function reconcileRoutes(
	evidence: RouteEvidence,
): RoutePlan {
	const {
		base,
		clientDirectory,
		pages,
		resolvedRoutes,
		emittedAssets,
		hasFunction,
	} = evidence;
	const files = new Set(evidence.clientFiles);
	// Astro's route order, indexed once: `indexOf` per route is quadratic.
	const priorities = new Map(
		resolvedRoutes.map((route, index) => [route, index]),
	);
	const prerenderedRoutes = new Map<
		string,
		Extract<PlannedRoute, { kind: "prerendered" }>
	>();
	const seenUrls = new Set<string>();
	const addPrerendered = (
		route: IntegrationResolvedRoute,
		url: string,
		file: string,
	) => {
		if (!files.has(file))
			throw new Error(
				`Prerendered Route ${url} has no emitted Client Artifact file ${file}.`,
			);
		const publicUrl = publicPageUrl(evidence, url);
		if (seenUrls.has(publicUrl))
			throw new Error(
				`Ambiguous Prerendered Route ${publicUrl}.`,
			);
		seenUrls.add(publicUrl);
		let planned = prerenderedRoutes.get(route.pattern);
		if (!planned) {
			planned = {
				kind: "prerendered",
				routeKind: route.type as "page" | "endpoint",
				pattern: withBase(base, route.pattern),
				priority: priorities.get(route) ?? -1,
				patternRegex: route.patternRegex.source,
				paths: [],
			};
			prerenderedRoutes.set(route.pattern, planned);
		}
		planned.paths.push({
			url: publicUrl,
			objectKey: objectKey(base, file),
			artifactId: clientId,
		});
	};

	const pageEmitters = pageEmitterIndex(evidence);

	for (const { pathname } of pages) {
		const url = pageUrl(pathname);
		const file = pageFile(
			url,
			evidence.buildFormat,
			files,
			pageEmitters,
		);
		if (!file) {
			// Astro lists a page before rendering it and writes no file for a
			// bodyless response; only a file it reports writing must exist.
			if (
				reportsPageFile(url, evidence.buildFormat, pageEmitters)
			)
				throw new Error(
					`Could not match the Prerendered Route ${url} to a Client Artifact file.`,
				);
			continue;
		}
		const emitters = [...(pageEmitters.get(file) ?? [])];
		const route = pageOwner(emitters, resolvedRoutes, url);
		if (!route)
			throw new Error(
				emitters.length === 0
					? `Missing Astro page emitter evidence for ${url} (Client Artifact file ${file}) in completed-build assets.`
					: `Conflicting Astro page emitter evidence for ${url} (Client Artifact file ${file}) in completed-build assets: ${emitters.map((emitter) => emitter.pattern).join(", ")}.`,
			);
		addPrerendered(route, url, file);
	}

	for (const route of resolvedRoutes) {
		if (route.type !== "endpoint" || !route.isPrerendered)
			continue;
		for (const asset of emittedAssets.get(route.pattern) ?? []) {
			const file = clientFile(clientDirectory, asset);
			if (!files.has(file)) continue;
			addPrerendered(
				route,
				endpointUrl(route, file, evidence.trailingSlash),
				file,
			);
		}
	}

	const onDemand: PlannedRoute[] = hasFunction
		? requiredOnDemandRoutes({
				...evidence,
				clientDocuments: clientDocuments(evidence),
			}).map((route) => ({
				kind: "on-demand" as const,
				routeKind: route.type as "page" | "endpoint",
				// Literal segments such as `café` take their canonical spelling;
				// `[id]` and `[...rest]` tokens are not encoded by the URL parser.
				// Astro normalizes literal segments to NFC in its regex, so `cafe\u0301`
				// is matched as `café`; parameter tokens keep their spelling.
				pattern: canonicalUrlPath(
					withBase(
						base,
						route.pattern
							.split("/")
							.map((segment) =>
								// Astro matches literal text after decoding the
								// pathname, so a `%` in it is a literal `%`, except
								// Astro's own `%5B` and `%5D` escapes for literal
								// brackets (`getPattern`); a `[param]` token keeps its
								// spelling, also inside a mixed segment.
								segment.replace(/\[[^\]]*\]|[^[]+/g, (part) =>
									part.startsWith("[")
										? part
										: part
												.normalize()
												.replace(/%(?!5B|5D)/g, "%25"),
								),
							)
							.join("/"),
					),
				),
				artifactId: functionId,
				priority: priorities.get(route) ?? -1,
				patternRegex: route.patternRegex.source,
				origin: route.origin,
			}))
		: [];
	for (const route of prerenderedRoutes.values())
		route.paths.sort((a, b) => compareCodeUnits(a.url, b.url));
	return {
		base,
		trailingSlash: evidence.trailingSlash,
		routes: [...prerenderedRoutes.values(), ...onDemand].sort(
			(a, b) => compareCodeUnits(a.pattern, b.pattern),
		),
	};
}

/** Projects the route plan into the portable Manifest contract. */
export function manifestRoutes(
	plan: RoutePlan,
	recursive404 = false,
): {
	prerendered: PrerenderedRouteRequirement[];
	onDemand: OnDemandRouteRequirement[];
	notFound: DeploymentManifestV1["routes"]["notFound"];
} {
	const prerendered: PrerenderedRouteRequirement[] = [];
	const onDemand: OnDemandRouteRequirement[] = [];
	const notFound: Array<
		DeploymentManifestV1["routes"]["notFound"][number]
	> = [];
	for (const route of plan.routes) {
		if (route.kind === "prerendered") {
			// Appending one by one keeps a large route below the engine's argument limit.
			for (const path of route.paths)
				prerendered.push({ kind: route.routeKind, ...path });
			if (route.routeKind === "page")
				for (const path of route.paths)
					if (
						isNotFoundRoute(plan.base, route.pattern) &&
						(recursive404 ||
							notFoundScope(path.url) === plan.base)
					)
						notFound.push({
							scope: notFoundScope(path.url),
							...path,
						});
		} else {
			onDemand.push({
				kind: route.routeKind,
				pattern: route.pattern,
				artifactId: route.artifactId,
			});
		}
	}
	prerendered.sort((a, b) => compareCodeUnits(a.url, b.url));
	onDemand.sort((a, b) =>
		compareCodeUnits(a.pattern, b.pattern),
	);
	notFound.sort((a, b) => compareCodeUnits(a.scope, b.scope));
	return { prerendered, onDemand, notFound };
}

/** Astro 7's endpoint extension rule: a final segment ending in `.` and word characters. */
export function hasFileExtension(pathname: string): boolean {
	return /\/[^/]+\.\w+$/.test(pathname);
}

/**
 * Astro 7 decides an endpoint's slash policy from its route definition, so a
 * dotted value substituted for `[slug]` keeps the configured policy.
 */
export function routeTrailingSlash(
	routeKind: "page" | "endpoint",
	pattern: string,
	trailingSlash: RoutePlan["trailingSlash"],
	origin?: string,
): RoutePlan["trailingSlash"] {
	// Astro 7.1.6 builds its internal routes (the image endpoint and server
	// islands) with `getPattern(…, config.trailingSlash)`, without the
	// file-extension rule, so `/media/resize.png` takes the configured policy.
	return origin !== "internal" &&
		routeKind === "endpoint" &&
		hasFileExtension(pattern)
		? "never"
		: trailingSlash;
}
