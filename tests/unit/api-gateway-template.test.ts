import { describe, expect, it } from "vitest";
import { Targets } from "@astro-yandex-cloud/targets";

import { generateApiGatewaySpecificationTemplate } from "../../packages/adapter/src/conditional/ApiGatewaySpecificationTemplate";
import {
	defineDeploymentManifest,
	encodeDeploymentManifest,
} from "../../packages/adapter/src/mandatory/DeploymentManifest";
import {
	clientDocuments,
	manifestRoutes,
	reconcileRoutes,
	requiredOnDemandRoutes,
	type RoutePlan,
} from "../../packages/adapter/src/mandatory/ArtifactGeneration/RouteRequirements";
import type { IntegrationResolvedRoute } from "astro";
import { pathToFileURL } from "node:url";

function templateFor(
	staticUrl: string,
	runtimePattern: string,
	staticPriority: number,
	runtimePriority: number,
	{
		recursive404 = false,
		staticKind = "page",
		staticPattern = staticUrl,
		trailingSlash = "ignore",
		staticRegex = "^.*$",
		runtimeRegex = "^.*$",
		notFoundScope = "/",
	}: {
		recursive404?: boolean;
		staticKind?: "page" | "endpoint";
		staticPattern?: string;
		trailingSlash?: RoutePlan["trailingSlash"];
		/** Astro's regex for each route; the default matches every URL. */
		staticRegex?: string;
		runtimeRegex?: string;
		notFoundScope?: string;
	} = {},
) {
	const notFoundUrl = `${notFoundScope === "/" ? "" : notFoundScope}/404`;
	const manifest = defineDeploymentManifest({
		schemaVersion: 1,
		adapter: { version: "0.1.0-beta.0" },
		target: Targets.ObjectStorageCloudFunctionsTarget,
		modifiers: {
			apiGateway: true,
			...(recursive404 ? { recursive404 } : {}),
		},
		gatewayTemplate: { path: "api-gateway.yaml" },
		base: "/",
		artifacts: {
			client: { id: "client:primary", path: "client" },
			functions: [
				{
					id: "function:shared",
					path: "function",
					runtime: "nodejs22",
					entrypoint: "index.handler",
				},
			],
		},
		routes: {
			prerendered: [
				{
					kind: staticKind,
					url: staticUrl,
					objectKey: "page.html",
					artifactId: "client:primary",
				},
				// The root 404 scope must name a prerendered page.
				...(recursive404
					? [
							{
								kind: "page" as const,
								url: notFoundUrl,
								objectKey: "404.html",
								artifactId: "client:primary",
							},
						]
					: []),
			],
			onDemand: [
				{
					kind: "page",
					pattern: runtimePattern,
					artifactId: "function:shared",
					priority: runtimePriority,
					patternRegex: "^.*$",
				},
			],
			notFound: recursive404
				? [
						{
							scope: notFoundScope,
							url: notFoundUrl,
							objectKey: "404.html",
							artifactId: "client:primary",
						},
					]
				: [],
		},
	});
	// Astro ranks the static 404 page ahead of dynamic routes.
	const notFoundRoutes: RoutePlan["routes"] = recursive404
		? [
				{
					kind: "prerendered",
					routeKind: "page",
					pattern: notFoundUrl,
					priority: -1,
					patternRegex: "^/404/?$",
					paths: [
						{
							url: notFoundUrl,
							objectKey: "404.html",
							artifactId: manifest.artifacts.client
								.id as Extract<
								RoutePlan["routes"][number],
								{ kind: "prerendered" }
							>["paths"][number]["artifactId"],
						},
					],
				},
			]
		: [];
	const routePlan: RoutePlan = {
		base: "/",
		trailingSlash,
		routes: [
			{
				kind: "prerendered",
				routeKind: staticKind,
				pattern: staticPattern,
				priority: staticPriority,
				patternRegex: staticRegex,
				paths: manifest.routes.prerendered
					.filter(({ url }) => url === staticUrl)
					.map(({ url, objectKey, artifactId }) => ({
						url,
						objectKey,
						artifactId: artifactId as Extract<
							RoutePlan["routes"][number],
							{ kind: "prerendered" }
						>["paths"][number]["artifactId"],
					})),
			},
			...notFoundRoutes,
			{
				kind: "on-demand",
				routeKind: "page",
				pattern: runtimePattern,
				priority: runtimePriority,
				patternRegex: runtimeRegex,
				origin: "project",
				artifactId: manifest.artifacts.functions[0]!
					.id as Extract<
					RoutePlan["routes"][number],
					{ kind: "on-demand" }
				>["artifactId"],
			},
		],
	};
	// The production writer validates the Manifest before Gateway generation;
	// a scope with literal braces exercises the generator on its own.
	if (recursive404 && notFoundScope === "/")
		encodeDeploymentManifest(manifest);
	return generateApiGatewaySpecificationTemplate(
		manifest,
		routePlan,
	);
}

describe("API Gateway template route precedence", () => {
	it("keeps a static parent separate from a required child parameter", () => {
		const template = templateFor("/posts/", "/posts/[id]", 1, 0);
		expect(
			template.paths["/posts/"]?.get?.[
				"x-yc-apigateway-integration"
			],
		).toMatchObject({ type: "object_storage" });
		expect(
			template.paths["/posts/{id}"]?.[
				"x-yc-apigateway-any-method"
			]?.["x-yc-apigateway-integration"],
		).toMatchObject({ type: "cloud_functions" });
	});

	it("keeps the static homepage ahead of an empty catch-all alias", () => {
		const template = templateFor("/", "/[...slug]", 0, 1);
		expect(
			template.paths["/"]?.get?.["x-yc-apigateway-integration"],
		).toMatchObject({
			type: "object_storage",
			object: "page.html",
		});
		expect(
			template.paths["/{slug+}"]?.[
				"x-yc-apigateway-any-method"
			]?.["x-yc-apigateway-integration"],
		).toMatchObject({ type: "cloud_functions" });
	});

	it.each([
		["/api/status", ["/api/status", "/api/status/"]],
		["/api/report.v-1", ["/api/report.v-1", "/api/report.v-1/"]],
		["/feed.xml", ["/feed.xml"]],
	])(
		"serves both slash spellings of an extensionless prerendered endpoint under ignore: %s",
		(url, paths) => {
			const template = templateFor(url, "/runtime/[id]", 1, 0, {
				staticKind: "endpoint",
			});
			const literal = Object.keys(template.paths).filter(
				(path) => !path.startsWith("/runtime"),
			);
			expect(literal.sort()).toEqual([...paths].sort());
			for (const path of paths)
				expect(
					template.paths[path]?.get?.[
						"x-yc-apigateway-integration"
					],
				).toMatchObject({ object: "page.html" });
		},
	);

	it.each([
		{
			trailingSlash: "ignore",
			url: "/api/report.xml",
			paths: ["/api/report.xml", "/api/report.xml/"],
		},
		{
			trailingSlash: "always",
			url: "/api/report.xml/",
			paths: ["/api/report.xml/"],
		},
	] as const)(
		"derives Gateway aliases of a dotted parameter value from its route under $trailingSlash",
		({ trailingSlash, url, paths }) => {
			const template = templateFor(url, "/runtime/[id]", 1, 0, {
				staticKind: "endpoint",
				staticPattern: "/api/[slug]",
				trailingSlash,
			});
			const literal = Object.keys(template.paths).filter(
				(path) => !path.startsWith("/runtime"),
			);
			expect(literal.sort()).toEqual([...paths].sort());
		},
	);

	// Astro ranks /en/[name] ahead of /[lang]/feed.xml because its first
	// segment is static, while Gateway prefers the literal /en/feed.xml.
	it.each([
		{ trailingSlash: "always", conflict: false },
		{ trailingSlash: "ignore", conflict: true },
		{ trailingSlash: "never", conflict: true },
	] as const)(
		"compares an on-demand page with a prerendered endpoint only at spellings Astro matches under $trailingSlash",
		({ trailingSlash, conflict }) => {
			const generate = () =>
				templateFor("/en/feed.xml", "/en/[name]", 1, 0, {
					staticKind: "endpoint",
					staticPattern: "/[lang]/feed.xml",
					trailingSlash,
				});
			if (conflict) {
				expect(generate).toThrow(
					/cannot preserve Astro route priority/,
				);
				return;
			}
			const template = generate();
			expect(
				template.paths["/en/feed.xml"]?.get?.[
					"x-yc-apigateway-integration"
				],
			).toMatchObject({ type: "object_storage" });
			// The slashless spelling still reaches Astro, which redirects it.
			for (const path of ["/en/{name}/", "/en/{name}"])
				expect(
					template.paths[path]?.["x-yc-apigateway-any-method"]?.[
						"x-yc-apigateway-integration"
					],
					path,
				).toMatchObject({ type: "cloud_functions" });
		},
	);

	it("encodes literal braces in a prerendered Gateway path", () => {
		const template = templateFor(
			"/docs/{example}",
			"/api/[id]",
			1,
			0,
		);
		for (const path of [
			"/docs/%7Bexample%7D",
			"/docs/%7Bexample%7D/",
		])
			expect(
				template.paths[path]?.get?.[
					"x-yc-apigateway-integration"
				],
			).toMatchObject({
				type: "object_storage",
				object: "page.html",
			});
		expect(Object.keys(template.paths)).not.toContain(
			"/docs/{example}",
		);
	});

	it("encodes literal braces in a recursive 404 scope", () => {
		const template = templateFor("/", "/api/[id]", 1, 0, {
			recursive404: true,
			notFoundScope: "/docs/{example}",
		});
		for (const path of [
			"/docs/%7Bexample%7D/{_+}",
			"/docs/%7Bexample%7D",
			"/docs/%7Bexample%7D/",
		])
			expect(
				template.paths[path]?.["x-yc-apigateway-any-method"]?.[
					"x-yc-apigateway-integration"
				],
				path,
			).toMatchObject({
				type: "object_storage",
				object: "404.html",
			});
		expect(
			Object.keys(template.paths).filter((path) =>
				path.includes("{example}"),
			),
		).toEqual([]);
	});

	// Astro 7.1.6 regexes for these routes under each trailingSlash policy.
	const catchAllPage = {
		always: String.raw`^\/en(?:\/(.*?))?\/$`,
		ignore: String.raw`^\/en(?:\/(.*?))?\/?$`,
	};
	const feedEndpoint = String.raw`^\/([^/]+?)\/feed\.xml$`;

	it("accepts a literal endpoint that a slash-bound catch-all page cannot match", () => {
		const template = templateFor(
			"/en/feed.xml",
			"/en/[...name]",
			1,
			0,
			{
				staticKind: "endpoint",
				staticPattern: "/[lang]/feed.xml",
				trailingSlash: "always",
				staticRegex: feedEndpoint,
				runtimeRegex: catchAllPage.always,
			},
		);
		expect(
			template.paths["/en/feed.xml"]?.get?.[
				"x-yc-apigateway-integration"
			],
		).toMatchObject({ type: "object_storage" });
		expect(
			template.paths["/en/{name+}"]?.[
				"x-yc-apigateway-any-method"
			]?.["x-yc-apigateway-integration"],
		).toMatchObject({ type: "cloud_functions" });
	});

	it("rejects the same overlap when Astro matches the URL with both routes", () => {
		expect(() =>
			templateFor("/en/feed.xml", "/en/[...name]", 1, 0, {
				staticKind: "endpoint",
				staticPattern: "/[lang]/feed.xml",
				trailingSlash: "ignore",
				staticRegex: feedEndpoint,
				runtimeRegex: catchAllPage.ignore,
			}),
		).toThrow(/cannot preserve Astro route priority/);
	});

	it("lets a stored endpoint keep a path that a slash-bound empty-rest alias shares", () => {
		const template = templateFor(
			"/en/feed.xml",
			"/en/feed.xml/[...tail]",
			1,
			0,
			{
				staticKind: "endpoint",
				trailingSlash: "always",
				staticRegex: String.raw`^\/en\/feed\.xml$`,
				runtimeRegex: String.raw`^\/en\/feed\.xml(?:\/(.*?))?\/$`,
			},
		);
		expect(
			template.paths["/en/feed.xml"]?.get?.[
				"x-yc-apigateway-integration"
			],
		).toMatchObject({ type: "object_storage" });
		expect(
			template.paths["/en/feed.xml/"]?.[
				"x-yc-apigateway-any-method"
			]?.["x-yc-apigateway-integration"],
		).toMatchObject({ type: "cloud_functions" });
	});

	it("keeps a padded greedy parameter distinct from a fixed capture", () => {
		const template = templateFor(
			"/",
			"/[id______]/[...id]",
			1,
			0,
			{
				recursive404: true,
				notFoundScope: "/docs/abcdefghijk",
			},
		);
		for (const [path, item] of Object.entries(template.paths)) {
			const names = Object.values(item).flatMap(
				(operation) =>
					operation.parameters?.map(({ name }) => name) ?? [],
			);
			expect(new Set(names).size, path).toBe(names.length);
			for (const name of names)
				expect(path, name).toContain(`{${name}`);
		}
		expect(Object.keys(template.paths)).toContain(
			"/{id______}/{id_______+}",
		);
	});

	it("keeps disjoint catch-alls within the Gateway specification size limit", () => {
		// Keep the 404 object's key below 1024 bytes and each directory name
		// short enough for the Client Artifact's filesystem.
		const scope = `/docs/en/reference${`/${"x".repeat(180)}`.repeat(5)}`;
		const url = `${scope}/404/`;
		const plan: RoutePlan = {
			base: "/",
			trailingSlash: "always",
			routes: [
				{
					kind: "prerendered",
					routeKind: "page",
					pattern: `${scope}/404`,
					priority: 0,
					patternRegex: `^${url}$`,
					paths: [
						{
							url,
							objectKey: `${url.slice(1)}index.html`,
							artifactId: "client:primary" as Extract<
								RoutePlan["routes"][number],
								{ kind: "prerendered" }
							>["paths"][number]["artifactId"],
						},
					],
				},
				...Array.from({ length: 900 }, (_, index) => {
					const stem = `/api/v${index}`;
					return {
						kind: "on-demand" as const,
						routeKind: "page" as const,
						pattern: `${stem}/[...tail]`,
						priority: index + 1,
						patternRegex: `^${stem}(?:/(.*?))?/$`,
						origin: "project" as const,
						artifactId: "function:shared" as Extract<
							RoutePlan["routes"][number],
							{ kind: "on-demand" }
						>["artifactId"],
					};
				}),
			],
		};
		const manifest = defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true, recursive404: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: manifestRoutes(plan, true),
		});
		encodeDeploymentManifest(manifest);
		const template = generateApiGatewaySpecificationTemplate(
			manifest,
			plan,
		);
		expect(template.paths["/api/v899/{tail+}"]).toBeDefined();
		expect(template.paths["/api/v899/{tail+}/"]).toBeDefined();
		expect(template.paths[`${scope}/{_+}`]).toBeDefined();
	});
});

describe("completed-build route requirements", () => {
	const imageRoute = {
		type: "endpoint",
		origin: "internal",
		pattern: "/_image",
		isPrerendered: false,
	} as IntegrationResolvedRoute;
	it.each<{
		html: string;
		required: boolean;
		base?: string;
		site?: string;
		/** The public URL the document is served at. */
		url?: string;
	}>([
		{
			html: '<img src="/_image?href=%2Fa.png&w=1">',
			required: true,
		},
		{
			html: "<img srcset='/a.png 1x, /_image?href=b 2x'>",
			required: true,
		},
		{
			html: '<div style="background:url(/_image?href=c)"></div>',
			required: true,
		},
		{
			html: "<p>Request /_image?href=x to resize.</p>",
			required: false,
		},
		{
			html: "<pre><code>&lt;img src=&quot;/_image?href=x&quot;&gt;</code></pre>",
			required: false,
		},
		{
			html: '<img src="https://cdn.example/_image?w=320">',
			required: false,
		},
		{
			html: '<link rel="canonical" href="/_image?href=x">',
			required: false,
		},
		{
			html: '<link rel="canonical PRELOAD" as="image" href="/_image?href=x">',
			required: true,
		},
		{
			html: '<link rel="compression-dictionary" href="/_image?href=x">',
			required: true,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri https://app.example">
				<base href="/"><img src="_image?href=x">`,
			url: "/docs/page/",
			required: true,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri *">
				<base href="/docs/"><img src="_image?href=x">`,
			required: false,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri https://cdn.example; img-src *, base-uri 'none'">
				<base href="https://cdn.example/"><img src="/_image?href=x">`,
			required: true,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri 'self'">
				<base href="http:/"><img src="_image?href=x">`,
			url: "/docs/page/",
			required: true,
		},
		{
			html: '<img src="http:_image?href=x">',
			url: "/index.html",
			required: true,
		},
		{
			html: '<base href="http:/"><img src="_image?href=x">',
			url: "/docs/page/",
			required: true,
		},
		{
			html: '<img src="http:_image?href=x">',
			url: "/index.html",
			site: "https://app.example/",
			required: false,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri ws:">
				<base href="https://cdn.example/"><img src="/_image?href=x">`,
			site: "https://app.example/",
			required: true,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri https://app.example/a/b/">
				<base href="/a%2Fb/"><img src="../_image?href=x">`,
			url: "/docs/page/",
			site: "https://app.example/",
			required: true,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri http://cdn.example:8443">
				<base href="https://cdn.example:8443/"><img src="/_image?href=x">`,
			required: true,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri https://cdn.example:8443">
				<base href="https://cdn.example:8443/"><img src="/_image?href=x">`,
			required: false,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri https://bücher.example">
				<base href="/"><img src="_image?href=x">`,
			url: "/docs/page/",
			required: true,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri">
				<base href="/"><img src="_image?href=x">`,
			url: "/docs/page/",
			required: false,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri 'self'">
				<base href="https://app.example/"><img src="_image?href=x">`,
			url: "/docs/page/",
			required: false,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri 'self'">
				<base href="https://app.example/"><img src="_image?href=x">`,
			url: "/docs/page/",
			site: "https://app.example/",
			required: true,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri http://app.example:80">
				<base href="/"><img src="_image?href=x">`,
			url: "/docs/page/",
			site: "https://app.example/",
			required: true,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri http://app.example:81">
				<base href="/"><img src="_image?href=x">`,
			url: "/docs/page/",
			site: "https://app.example/",
			required: false,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri 'none'">
				<base href="https://cdn.example/"><img src="/_image?href=x">`,
			required: true,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri 'self'">
				<base href="https://cdn.example/"><img src="/_image?href=x">`,
			site: "https://app.example/",
			required: true,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri https://cdn.example">
				<base href="https://cdn.example/"><img src="/_image?href=x">`,
			required: false,
		},
		{
			html: `<base href="https://cdn.example/">
				<meta http-equiv="Content-Security-Policy" content="base-uri 'none'">
				<img src="/_image?href=x">`,
			required: false,
		},
		{
			html: `<meta http-equiv="Content-Security-Policy" content="base-uri 'none'">
				<iframe srcdoc='<base href="https://cdn.example/"><img src="/_image?href=xx">'></iframe>`,
			required: true,
		},
		{
			html: '<img src="//cdn.example/_image?w=320">',
			required: false,
		},
		{
			html: '<img src="/blog/_image?w=320">',
			required: false,
		},
		{
			html: '<img srcset="/a.png 1x, /docs/_image?href=b 2x">',
			base: "/docs",
			required: true,
		},
		{
			html: '<img src="/_image?href=x">',
			base: "/docs",
			required: false,
		},
		{
			html: '<meta property="og:image" content="https://example.com/docs/_image?href=x">',
			base: "/docs",
			site: "https://example.com/docs/",
			required: true,
		},
		{
			html: '<img src="//example.com/docs/_image?href=x">',
			base: "/docs",
			site: "https://example.com/docs/",
			required: true,
		},
		{
			html: '<img src="//cdn.example/docs/_image?href=x">',
			base: "/docs",
			site: "https://example.com/docs/",
			required: false,
		},
		{
			html: '<meta property="og:image" content="https://cdn.example/docs/_image?href=x">',
			base: "/docs",
			site: "https://example.com/docs/",
			required: false,
		},
		{
			html: '<img src="_image?href=x">',
			required: true,
		},
		{
			html: '<img src="./_image?href=x">',
			url: "/blog/",
			required: false,
		},
		{
			html: '<img src="../_image?href=x">',
			url: "/blog/",
			required: true,
		},
		{
			html: '<img src="_image?href=x">',
			url: "/blog",
			required: true,
		},
		{
			html: "<img srcset='a.png 1x, _image?href=b 2x'>",
			base: "/docs",
			required: true,
		},
		{
			html: '<img src="_image?href=x">',
			base: "/docs",
			url: "/docs/guide/",
			required: false,
		},
		{
			html: '<img src="_image#top?href=x">',
			required: false,
		},
		{
			html: '<!-- <img src="/_image?href=x"> -->',
			required: false,
		},
		{
			html: '<!-- an image follows --><img src="/_image?href=x">',
			required: true,
		},
		{
			html: '<img alt="<!--" src="/_image?href=x">',
			required: true,
		},
		{
			html: '<script>if (a <!--b) {}</script><img src="/_image?href=x">',
			required: true,
		},
		{
			html: '<base href="/docs/"><img src="_image?href=x">',
			base: "/docs",
			url: "/docs/guide/",
			required: true,
		},
		{
			html: '<base href="https://cdn.example/"><img src="_image?href=x">',
			required: false,
		},
		{
			html: '<!-- <base href="https://cdn.example/"> --><img src="_image?href=x">',
			required: true,
		},
		{
			html: '<textarea><base href="https://cdn.example/"></textarea><img src="_image?href=x">',
			required: true,
		},
		{
			html: '<img alt=\'<base href="https://cdn.example/">\' src="_image?href=x">',
			required: true,
		},
		{
			html: '<base data-note=" href=https://cdn.example/" href="/"><img src="_image?href=x">',
			required: true,
		},
		{
			html: '<BASE HREF="https://cdn.example/"><img src="_image?href=x">',
			required: false,
		},
		{
			html: '<template><base href="https://cdn.example/"></template><img src="/_image?href=x">',
			required: true,
		},
		{
			html: '<img src="/_image&#63;href=x">',
			required: true,
		},
		{
			html: '<noscript><img src="/_image?href=x"></noscript>',
			required: true,
		},
		{
			html: '<noscript><base href="https://cdn.example/"></noscript><img src="/_image?href=x">',
			required: true,
		},
		{
			html: '<base href="/_image?href=x"><p>Text</p>',
			required: false,
		},
		{
			html: '<base href="data:text/plain,test"><img src="_image?href=x">',
			required: true,
		},
		{
			html: '<base href="javascript:void(0)"><img src="_image?href=x">',
			required: true,
		},
		{
			html: '<img srcset="https://cdn.example/a.png?x=1,/_image?href=x 1x">',
			required: false,
		},
		{
			html: '<img src="/_image&#9;?href=x">',
			required: true,
		},
		{
			html: '<img srcset="/_image?href=x 0w">',
			required: false,
		},
		{
			html: '<img srcset="/_image?href=x 100w 2x">',
			required: false,
		},
		{
			html: '<img srcset="/_image?href=x 100w 50h">',
			required: true,
		},
		{
			html: '<template><style-card></style-card></template><base href="/"><img src="_image?href=x">',
			url: "/guide/",
			required: true,
		},
		{
			html: '<style>a{}</style ><base href="/"><img src="_image?href=x">',
			url: "/guide/",
			required: true,
		},
	])(
		"requires the image endpoint only for an actual image request: $html at $url",
		({ html, required, base = "/", site, url }) => {
			expect(
				requiredOnDemandRoutes({
					base,
					site,
					resolvedRoutes: [imageRoute],
					clientDocuments: [
						{
							urls: [url ?? (base === "/" ? "/" : `${base}/`)],
							html,
						},
					],
					hasServerIslands: false,
					hasRuntimeImages: false,
					imageEndpoint: "/_image",
				}),
			).toEqual(required ? [imageRoute] : []);
		},
	);

	const islandRoute = {
		type: "page",
		origin: "internal",
		pattern: "/_server-islands/[name]",
		isPrerendered: false,
	} as IntegrationResolvedRoute;
	it.each([
		{
			name: "page text",
			html: "<p>Astro serves islands from /_server-islands/.</p>",
			hasServerIslands: false,
			required: false,
		},
		{
			name: "escaped example code",
			html: "<pre><code>fetch(&quot;/_server-islands/Card&quot;)</code></pre>",
			hasServerIslands: false,
			required: false,
		},
		{
			name: "generated GET preload",
			html: '<link rel="preload" as="fetch" href="/docs/_server-islands/Card?e=x&amp;p=&amp;s=" crossorigin="anonymous">',
			base: "/docs",
			hasServerIslands: false,
			required: true,
		},
		{
			name: "a preload outside the base",
			html: '<link rel="preload" as="fetch" href="/_server-islands/Card" crossorigin="anonymous">',
			base: "/docs",
			hasServerIslands: false,
			required: false,
		},
		{
			name: "a preload on another origin",
			html: '<link rel="preload" as="fetch" href="https://cdn.example/_server-islands/Card" crossorigin="anonymous">',
			hasServerIslands: false,
			required: false,
		},
		{
			name: "a preload on the site origin",
			html: '<link rel="preload" as="fetch" href="https://example.com/_server-islands/Card" crossorigin="anonymous">',
			site: "https://example.com/",
			hasServerIslands: false,
			required: true,
		},
		{
			name: "a request to another origin",
			html: '<script type="module">let response = await fetch("https://cdn.example/_server-islands/Card/", { method: \'POST\' });</script>',
			hasServerIslands: false,
			required: false,
		},
		{
			name: "a canonical link",
			html: '<link rel="canonical" href="/_server-islands/Card">',
			hasServerIslands: false,
			required: false,
		},
		{
			name: "a custom element named like a link",
			html: '<link-card href="/_server-islands/Card"></link-card>',
			hasServerIslands: false,
			required: false,
		},
		{
			name: "a commented-out preload",
			html: '<!-- <link rel="preload" as="fetch" href="/_server-islands/Card"> -->',
			hasServerIslands: false,
			required: false,
		},
		{
			name: "generated POST request",
			html: '<script type="module" data-astro-rerun data-island-id="a1">let data = {}; let response = await fetch("/_server-islands/Card/", { method: \'POST\' });replaceServerIsland("a1", response);</script>',
			hasServerIslands: false,
			required: true,
		},
		{
			name: "emitted island entries",
			html: "",
			hasServerIslands: true,
			required: true,
		},
	] as Array<{
		name: string;
		html: string;
		base?: string;
		site?: string;
		hasServerIslands: boolean;
		required: boolean;
	}>)(
		"requires the server-island endpoint only with island evidence: $name",
		({ html, base = "/", site, hasServerIslands, required }) => {
			expect(
				requiredOnDemandRoutes({
					base,
					site,
					resolvedRoutes: [islandRoute],
					clientDocuments: [
						{ urls: [base === "/" ? "/" : `${base}/`], html },
					],
					hasServerIslands,
					hasRuntimeImages: false,
					imageEndpoint: "/_image",
				}),
			).toEqual(required ? [islandRoute] : []);
		},
	);

	it.each([
		{
			file: "api/status",
			trailingSlash: "always",
			url: "/api/status/",
		},
		{
			file: "api/status",
			trailingSlash: "never",
			url: "/api/status",
		},
		{
			file: "feed.xml",
			trailingSlash: "always",
			url: "/feed.xml",
		},
		{
			file: "api/report.v-1",
			trailingSlash: "always",
			url: "/api/report.v-1/",
		},
		{
			file: ".well-known/.env",
			trailingSlash: "always",
			url: "/.well-known/.env/",
		},
		{
			file: "api/report.xml",
			pattern: "/api/[slug]",
			trailingSlash: "always",
			url: "/api/report.xml/",
		},
		{
			file: "api/report.xml",
			pattern: "/api/[slug]",
			trailingSlash: "ignore",
			url: "/api/report.xml",
		},
		{
			file: "feeds/main.xml",
			pattern: "/feeds/[name].xml",
			trailingSlash: "always",
			url: "/feeds/main.xml",
		},
		// An Astro 7.1.6 probe build renders this endpoint's request URL as `/guide.html/`.
		{
			file: "guide.html",
			pattern: "/[page]",
			trailingSlash: "always",
			url: "/guide.html/",
		},
		// Astro escapes `#` in the parameter of the request URL and the emitted name.
		{
			file: "api/a%23b.txt",
			pattern: "/api/[slug].txt",
			trailingSlash: "always",
			url: "/api/a%23b.txt",
		},
	] as const)(
		"projects a prerendered endpoint $file under trailingSlash $trailingSlash",
		(entry) => {
			const { file, trailingSlash, url } = entry;
			const clientDirectory = new URL("file:///build/client/");
			const route = {
				type: "endpoint",
				origin: "project",
				pattern: "pattern" in entry ? entry.pattern : `/${file}`,
				isPrerendered: true,
				patternRegex: /^.*$/,
			} as unknown as IntegrationResolvedRoute;
			const plan = reconcileRoutes({
				base: "/",
				clientDirectory,
				clientFiles: [file],
				clientHtml: new Map(),
				pages: [],
				resolvedRoutes: [route],
				emittedAssets: new Map([
					[
						route.pattern,
						[pathToFileURL(`/build/client/${file}`)],
					],
				]),
				hasFunction: false,
				trailingSlash,
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			});
			expect(plan.routes[0]).toMatchObject({
				kind: "prerendered",
				paths: [{ url, objectKey: file }],
			});
		},
	);

	it.each([
		{
			pathname: "docs/café/",
			file: "docs/café/index.html",
			url: "/docs/caf%C3%A9/",
		},
		// Astro escapes `#` in a parameter; the escape is kept, not doubled.
		{
			pathname: "docs/a%23b/",
			file: "docs/a%23b/index.html",
			url: "/docs/a%23b/",
		},
		{
			pathname: "docs/100%/",
			file: "docs/100%/index.html",
			url: "/docs/100%25/",
		},
	])(
		"publishes the canonical URL of the prerendered page $pathname",
		({ pathname, file, url }) => {
			const clientDirectory = new URL("file:///build/client/");
			const page = {
				type: "page",
				origin: "project",
				pattern: "/docs/[slug]",
				isPrerendered: true,
				patternRegex: /^\/docs\/([^/]+?)\/$/,
			} as unknown as IntegrationResolvedRoute;
			const plan = reconcileRoutes({
				base: "/",
				clientDirectory,
				clientFiles: [file],
				clientHtml: new Map(),
				pages: [{ pathname }],
				resolvedRoutes: [page],
				emittedAssets: new Map([
					[
						page.pattern,
						[pathToFileURL(`/build/client/${file}`)],
					],
				]),
				hasFunction: false,
				trailingSlash: "always",
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			});
			expect(plan.routes[0]).toMatchObject({
				kind: "prerendered",
				paths: [{ url, objectKey: file }],
			});
		},
	);

	it.each<{
		name: string;
		file: string;
		html: string;
		/** Astro's page pathname; absent for a public HTML file. */
		pathname?: string;
		trailingSlash: RoutePlan["trailingSlash"];
		required: boolean;
	}>([
		{
			name: "a directory page under trailingSlash never",
			file: "about/index.html",
			html: '<img src="_image?href=x">',
			pathname: "about",
			trailingSlash: "never",
			required: true,
		},
		{
			name: "a directory page under trailingSlash always",
			file: "about/index.html",
			html: '<img src="_image?href=x">',
			pathname: "about/",
			trailingSlash: "always",
			required: false,
		},
		{
			name: "the slashless alias of a page under trailingSlash ignore",
			file: "about/index.html",
			html: '<img src="_image?href=x">',
			pathname: "about/",
			trailingSlash: "ignore",
			required: true,
		},
		{
			name: "a public HTML file",
			file: "embed/widget.html",
			html: '<img src="../_image?href=x">',
			trailingSlash: "always",
			required: true,
		},
	])(
		"resolves a relative image request against $name",
		({ file, html, pathname, trailingSlash, required }) => {
			const clientDirectory = new URL("file:///build/client/");
			const page = {
				type: "page",
				origin: "project",
				pattern: "/about",
				isPrerendered: true,
				patternRegex: /^\/about\/?$/,
			} as unknown as IntegrationResolvedRoute;
			const image = {
				...imageRoute,
				patternRegex: /^\/_image\/?$/,
			} as IntegrationResolvedRoute;
			const plan = reconcileRoutes({
				base: "/",
				clientDirectory,
				clientFiles: [file],
				clientHtml: new Map([[file, html]]),
				pages: pathname === undefined ? [] : [{ pathname }],
				resolvedRoutes: [page, image],
				emittedAssets: new Map(
					pathname === undefined
						? []
						: [[page.pattern, [new URL(file, clientDirectory)]]],
				),
				hasFunction: true,
				trailingSlash,
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			});
			expect(
				plan.routes.some(
					(route) =>
						route.kind === "on-demand" &&
						route.pattern === "/_image",
				),
			).toBe(required);
		},
	);

	const scanInput = ({
		pattern,
		type = "page",
		file,
		pathname,
		html,
		base = "/",
		site,
		trailingSlash = "always",
		recursive404 = false,
	}: {
		pattern: string;
		type?: "page" | "endpoint";
		file: string;
		pathname?: string;
		html: string;
		base?: string;
		site?: string;
		trailingSlash?: RoutePlan["trailingSlash"];
		recursive404?: boolean;
	}) => {
		const clientDirectory = new URL("file:///build/client/");
		const route = {
			type,
			origin: "project",
			pattern,
			isPrerendered: true,
			patternRegex: /^.*$/,
		} as unknown as IntegrationResolvedRoute;
		return {
			base,
			site,
			clientDirectory,
			clientFiles: [file],
			clientHtml: new Map([[file, html]]),
			pages: pathname === undefined ? [] : [{ pathname }],
			resolvedRoutes: [route, imageRoute],
			emittedAssets: new Map([
				[pattern, [new URL(file, clientDirectory)]],
			]),
			hasFunction: true,
			trailingSlash,
			recursive404,
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		};
	};
	const scanEvidence = (
		input: Parameters<typeof scanInput>[0],
	) => {
		const evidence = scanInput(input);
		return requiredOnDemandRoutes({
			...evidence,
			clientDocuments: clientDocuments(evidence),
		}).includes(imageRoute);
	};

	it.each([false, true])(
		"requires independent evidence for an image route replacing 404 aliases (%s)",
		(independentEvidence) => {
			const evidence = scanInput({
				pattern: "/resize/404",
				file: "resize/404/index.html",
				pathname: "resize/404/",
				html:
					'<img src="?href=%2Flogo.png&w=120&q=80&f=webp">' +
					(independentEvidence
						? '<img src="/resize?href=%2Flogo.png&w=120&q=80&f=webp">'
						: ""),
				recursive404: true,
				trailingSlash: "ignore",
			});
			const plan = reconcileRoutes({
				...evidence,
				imageEndpoint: "/resize",
				resolvedRoutes: [
					evidence.resolvedRoutes[0]!,
					{
						...imageRoute,
						pattern: "/resize",
						patternRegex: /^\/resize\/?$/,
					},
				],
			});
			const routes = manifestRoutes(plan, true);
			const manifest = defineDeploymentManifest({
				schemaVersion: 1,
				adapter: { version: "0.1.0-beta.0" },
				target: Targets.ObjectStorageCloudFunctionsTarget,
				modifiers: { apiGateway: true, recursive404: true },
				gatewayTemplate: { path: "api-gateway.yaml" },
				base: "/",
				artifacts: {
					client: { id: "client:primary", path: "client" },
					functions: [
						{
							id: "function:shared",
							path: "function",
							runtime: "nodejs22",
							entrypoint: "index.handler",
						},
					],
				},
				routes,
			});
			const { paths } = generateApiGatewaySpecificationTemplate(
				manifest,
				plan,
			);
			for (const alias of ["/resize", "/resize/"])
				expect(
					paths[alias]?.["x-yc-apigateway-any-method"]?.[
						"x-yc-apigateway-integration"
					],
				).toMatchObject(
					independentEvidence
						? { type: "cloud_functions" }
						: {
								type: "object_storage",
								object: "resize/404/index.html",
							},
				);
			expect(routes.onDemand).toHaveLength(
				independentEvidence ? 1 : 0,
			);
		},
	);

	it("recognizes the path portion of a Chromium CSP source with a query", () => {
		expect(
			requiredOnDemandRoutes({
				base: "/",
				site: "https://app.example/",
				resolvedRoutes: [
					{
						...imageRoute,
						pattern: "/assets/_image",
						patternRegex: /^\/assets\/_image$/,
					},
				],
				imageEndpoint: "/assets/_image",
				hasServerIslands: false,
				hasRuntimeImages: false,
				clientDocuments: [
					{
						urls: ["/docs/page/"],
						html: `<meta http-equiv="Content-Security-Policy"
				content="base-uri https://app.example/assets/?v=1"><base href="/assets/"><img src="_image?href=x">`,
					},
				],
			}),
		).toHaveLength(1);
	});

	it.each([true, false])(
		"scans an island-shaped 404 alias only when the island route is inactive (%s)",
		(hasServerIslands) => {
			const scope = "/_server-islands/Card";
			const evidence = scanInput({
				pattern: `${scope}/404`,
				file: `${scope.slice(1)}/404/index.html`,
				pathname: `${scope.slice(1)}/404/`,
				html: '<img src="../_image?href=x">',
				recursive404: true,
			});
			const island = {
				type: "page",
				origin: "internal",
				isPrerendered: false,
				pattern: "/_server-islands/[name]",
				patternRegex: /^\/_server-islands\/[^/]+\/?$/,
			} as IntegrationResolvedRoute;
			const plan = reconcileRoutes({
				...evidence,
				hasServerIslands,
				resolvedRoutes: [
					evidence.resolvedRoutes[0]!,
					{ ...imageRoute, patternRegex: /^\/_image\/?$/ },
					island,
				],
			});
			expect(
				plan.routes
					.filter(({ kind }) => kind === "on-demand")
					.map(({ pattern }) => pattern),
			).toEqual([
				hasServerIslands ? island.pattern : imageRoute.pattern,
			]);
		},
	);

	it.each([
		{
			name: "a catch-all page emitted at a 404 path",
			pattern: "/[...slug]",
			recursive404: false,
			required: false,
		},
		{
			name: "a nested 404 page without recursive 404 scopes",
			pattern: "/help/404",
			recursive404: false,
			required: false,
		},
		{
			name: "a nested 404 page with recursive 404 scopes",
			pattern: "/help/404",
			recursive404: true,
			required: true,
		},
	])(
		"scans the slashless 404 spelling only where the Gateway serves it: $name",
		({ pattern, recursive404, required }) => {
			expect(
				scanEvidence({
					pattern,
					file: "help/404/index.html",
					pathname: "help/404/",
					html: '<img src="../_image?href=x">',
					recursive404,
				}),
			).toBe(required);
		},
	);

	it("resolves prerendered endpoint HTML against the URL its route serves", () => {
		expect(
			scanEvidence({
				pattern: "/[page]",
				type: "endpoint",
				file: "guide.html",
				html: '<img src="../_image?href=x">',
				base: "/docs",
			}),
		).toBe(true);
	});

	it("orders the route plan and Manifest by code units", () => {
		const clientDirectory = new URL("file:///build/client/");
		const sections = ["a", "Z"];
		const pages = sections.map((section) => `${section}/`);
		const statusPages = sections.map(
			(section) => `${section}/404/`,
		);
		const file = (pathname: string) => `${pathname}index.html`;
		const asset = (pathname: string) =>
			new URL(file(pathname), clientDirectory);
		const resolvedRoutes = [
			{
				pattern: "/[slug]",
				isPrerendered: true,
				patternRegex: /^\/(a|Z)\/$/,
			},
			...sections.flatMap((section) =>
				["404", "live"].map((name) => ({
					pattern: `/${section}/${name}`,
					isPrerendered: name === "404",
					patternRegex: new RegExp(`^/${section}/${name}/$`),
				})),
			),
		].map(
			(route) =>
				({
					...route,
					type: "page",
					origin: "project",
				}) as IntegrationResolvedRoute,
		);
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory,
			clientFiles: [...pages, ...statusPages].map(file),
			clientHtml: new Map(),
			pages: [...pages, ...statusPages].map((pathname) => ({
				pathname,
			})),
			resolvedRoutes,
			emittedAssets: new Map([
				["/[slug]", pages.map(asset)],
				["/a/404", [asset("a/404/")]],
				["/Z/404", [asset("Z/404/")]],
			]),
			hasFunction: true,
			trailingSlash: "always",
			buildFormat: "directory",
			recursive404: true,
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		const slug = plan.routes.find(
			(route) => route.pattern === "/[slug]",
		);
		expect(
			slug?.kind === "prerendered" &&
				slug.paths.map(({ url }) => url),
		).toEqual(["/Z/", "/a/"]);
		expect(plan.routes.map(({ pattern }) => pattern)).toEqual([
			"/Z/404",
			"/Z/live",
			"/[slug]",
			"/a/404",
			"/a/live",
		]);

		// Give the projection a different input order to exercise its own sorts.
		const routes = manifestRoutes(
			{ ...plan, routes: [...plan.routes].reverse() },
			true,
		);
		expect(routes.prerendered.map(({ url }) => url)).toEqual([
			"/Z/",
			"/Z/404/",
			"/a/",
			"/a/404/",
		]);
		expect(
			routes.onDemand.map(({ pattern }) => pattern),
		).toEqual(["/Z/live", "/a/live"]);
		expect(routes.notFound.map(({ scope }) => scope)).toEqual([
			"/Z",
			"/a",
		]);
	});

	it("appends every path of a large prerendered route to the Manifest projection", () => {
		const count = 500_000;
		const plan: RoutePlan = {
			base: "/",
			trailingSlash: "ignore",
			routes: [
				{
					kind: "prerendered",
					routeKind: "page",
					pattern: "/[id]",
					priority: 0,
					patternRegex: "^.*$",
					paths: Array.from({ length: count }, (_, index) => ({
						url: `/${index}`,
						objectKey: `${index}/index.html`,
						artifactId: "client:primary" as Extract<
							RoutePlan["routes"][number],
							{ kind: "prerendered" }
						>["paths"][number]["artifactId"],
					})),
				},
			],
		};
		expect(manifestRoutes(plan).prerendered).toHaveLength(count);
	});

	it("serves a reconciled plan under a base through the Manifest and Gateway template", () => {
		const clientDirectory = new URL("file:///build/client/");
		const page = {
			type: "page",
			origin: "project",
			pattern: "/about",
			isPrerendered: true,
			patternRegex: /^\/about\/$/,
		} as unknown as IntegrationResolvedRoute;
		const api = {
			type: "endpoint",
			origin: "project",
			pattern: "/api/[id]",
			isPrerendered: false,
			patternRegex: /^\/api\/([^/]+?)\/$/,
		} as unknown as IntegrationResolvedRoute;
		const plan = reconcileRoutes({
			base: "/docs",
			clientDirectory,
			clientFiles: ["about/index.html"],
			clientHtml: new Map([
				["about/index.html", "<p>About</p>"],
			]),
			pages: [{ pathname: "about/" }],
			resolvedRoutes: [page, api],
			emittedAssets: new Map([
				[
					page.pattern,
					[new URL("about/index.html", clientDirectory)],
				],
			]),
			hasFunction: true,
			trailingSlash: "always",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		const routes = manifestRoutes(plan);
		const manifest = defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/docs",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes,
		});
		encodeDeploymentManifest(manifest);
		const template = generateApiGatewaySpecificationTemplate(
			manifest,
			plan,
		);
		expect(
			template.paths["/docs/about/"]?.get?.[
				"x-yc-apigateway-integration"
			],
		).toMatchObject({
			type: "object_storage",
			object: "docs/about/index.html",
		});
		expect(
			template.paths["/docs/api/{id}/"]?.[
				"x-yc-apigateway-any-method"
			]?.["x-yc-apigateway-integration"],
		).toMatchObject({ type: "cloud_functions" });
	});

	it("parses a document again after its HTML changes", () => {
		const document = { urls: ["/"], html: "<p>No images</p>" };
		const required = () =>
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [imageRoute],
				clientDocuments: [document],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			}).length > 0;
		expect(required()).toBe(false);
		document.html = '<img src="/_image?href=x">';
		expect(required()).toBe(true);
	});

	it.each([
		{
			name: "a normal page at the base",
			pattern: "/",
			url: "/docs/404/",
			scopes: [],
		},
		{
			name: "a 404 page below the base",
			pattern: "/404",
			url: "/docs/404/404/",
			scopes: ["/docs/404"],
		},
	])(
		"classifies 404 pages below a base ending in /404: $name",
		({ pattern, url, scopes }) => {
			const plan: RoutePlan = {
				base: "/docs/404",
				trailingSlash: "always",
				routes: [
					{
						kind: "prerendered",
						routeKind: "page",
						pattern: `/docs/404${pattern === "/" ? "/" : pattern}`,
						priority: 0,
						patternRegex: "^.*$",
						paths: [
							{
								url,
								objectKey: "docs/404/index.html",
								artifactId: "client:primary" as Extract<
									RoutePlan["routes"][number],
									{ kind: "prerendered" }
								>["paths"][number]["artifactId"],
							},
						],
					},
				],
			};
			expect(
				manifestRoutes(plan, true).notFound.map(
					({ scope }) => scope,
				),
			).toEqual(scopes);
		},
	);

	it("rejects an oversized template without comparing every pair of stored paths", () => {
		const count = 40_000;
		const artifactId = "client:primary" as Extract<
			RoutePlan["routes"][number],
			{ kind: "prerendered" }
		>["paths"][number]["artifactId"];
		const paths = Array.from({ length: count }, (_, index) => ({
			url: `/p/${index}`,
			objectKey: `p/${index}/index.html`,
			artifactId,
		}));
		const manifest = defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: {
				prerendered: paths.map((path) => ({
					kind: "page",
					...path,
				})),
				onDemand: [
					{
						kind: "endpoint",
						pattern: "/api/[id]",
						artifactId: "function:shared",
					},
				],
				notFound: [],
			},
		});
		expect(() =>
			generateApiGatewaySpecificationTemplate(manifest, {
				base: "/",
				trailingSlash: "ignore",
				routes: [
					{
						kind: "prerendered",
						routeKind: "page",
						pattern: "/p/[id]",
						priority: 1,
						patternRegex: "^.*$",
						paths,
					},
					{
						kind: "on-demand",
						routeKind: "endpoint",
						pattern: "/api/[id]",
						priority: 0,
						patternRegex: "^.*$",
						origin: "project",
						artifactId: "function:shared" as Extract<
							RoutePlan["routes"][number],
							{ kind: "on-demand" }
						>["artifactId"],
					},
				],
			}),
		).toThrow(/exceeding the 3.5 MB limit/);
	}, 5_000);

	const recursive404Template = (count: number) => {
		const artifactId = "client:primary" as Extract<
			RoutePlan["routes"][number],
			{ kind: "prerendered" }
		>["paths"][number]["artifactId"];
		const pages = Array.from({ length: count }, (_, index) => ({
			url: `/b/${index}`,
			objectKey: `b/${index}/index.html`,
			artifactId,
		}));
		const notFoundPages = Array.from(
			{ length: count },
			(_, index) => ({
				url: `/b/${index}/404`,
				objectKey: `b/${index}/404/index.html`,
				artifactId,
			}),
		);
		const manifest = defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true, recursive404: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: {
				prerendered: [...pages, ...notFoundPages].map(
					(path) => ({
						kind: "page",
						...path,
					}),
				),
				onDemand: [
					{
						kind: "endpoint",
						pattern: "/api/[id]",
						artifactId: "function:shared",
					},
				],
				notFound: notFoundPages.map((path, index) => ({
					scope: `/b/${index}`,
					...path,
				})),
			},
		});
		return () =>
			generateApiGatewaySpecificationTemplate(manifest, {
				base: "/",
				trailingSlash: "ignore",
				routes: [
					{
						kind: "prerendered",
						routeKind: "page",
						pattern: "/b/[id]",
						priority: 2,
						patternRegex: "^.*$",
						paths: pages,
					},
					{
						kind: "prerendered",
						routeKind: "page",
						pattern: "/b/[id]/404",
						priority: 1,
						patternRegex: "^.*$",
						paths: notFoundPages,
					},
					{
						kind: "on-demand",
						routeKind: "endpoint",
						pattern: "/api/[id]",
						priority: 0,
						patternRegex: "^.*$",
						origin: "project",
						artifactId: "function:shared" as Extract<
							RoutePlan["routes"][number],
							{ kind: "on-demand" }
						>["artifactId"],
					},
				],
			});
	};

	it("rejects an oversized template with many recursive 404 scopes without comparing every scope with every route", () => {
		expect(recursive404Template(3_000)).toThrow(
			/exceeding the 3.5 MB limit/,
		);
	}, 5_000);

	it("keeps each recursive 404 scope's exact paths when no route takes them", () => {
		const template = recursive404Template(2)();
		for (const path of ["/b/0", "/b/0/"])
			expect(Object.keys(template.paths)).toContain(path);
		expect(
			template.paths["/b/0/{_+}"]?.[
				"x-yc-apigateway-any-method"
			]?.["x-yc-apigateway-integration"],
		).toMatchObject({ object: "b/0/404/index.html" });
		expect(
			template.paths["/b/0/404"]?.get?.responses["200"],
		).toMatchObject({ "x-yc-status-mapping": 404 });
	});

	it("serves both root spellings of a 404 scope without a page from the 404 object", () => {
		const artifactId = "client:primary" as Extract<
			RoutePlan["routes"][number],
			{ kind: "prerendered" }
		>["paths"][number]["artifactId"];
		const page = {
			url: "/b/0",
			objectKey: "b/0/index.html",
			artifactId,
		};
		const pageNotFound = {
			url: "/b/0/404",
			objectKey: "b/0/404/index.html",
			artifactId,
		};
		const orphanNotFound = {
			url: "/c/404",
			objectKey: "c/404/index.html",
			artifactId,
		};
		const manifest = defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true, recursive404: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: {
				prerendered: [page, pageNotFound, orphanNotFound].map(
					(path) => ({ kind: "page", ...path }),
				),
				onDemand: [],
				notFound: [
					{ scope: "/b/0", ...pageNotFound },
					{ scope: "/c", ...orphanNotFound },
				],
			},
		});
		const template = generateApiGatewaySpecificationTemplate(
			manifest,
			{
				base: "/",
				trailingSlash: "ignore",
				routes: [
					{
						kind: "prerendered",
						routeKind: "page",
						pattern: "/b/[id]",
						priority: 2,
						patternRegex: "^.*$",
						paths: [page],
					},
					{
						kind: "prerendered",
						routeKind: "page",
						pattern: "/[section]/404",
						priority: 1,
						patternRegex: "^.*$",
						paths: [pageNotFound, orphanNotFound],
					},
				],
			},
		);
		for (const path of ["/c", "/c/"]) {
			const operation =
				template.paths[path]?.["x-yc-apigateway-any-method"];
			expect(
				operation?.["x-yc-apigateway-integration"],
				path,
			).toMatchObject({
				object: "c/404/index.html",
			});
			expect(operation?.responses["200"], path).toMatchObject({
				"x-yc-status-mapping": 404,
			});
		}
		for (const path of ["/b/0", "/b/0/"])
			expect(
				template.paths[path]?.get?.[
					"x-yc-apigateway-integration"
				],
				path,
			).toMatchObject({ object: "b/0/index.html" });
	});

	it("measures the longest 404 fallback without passing every scope as an argument", () => {
		const count = 200_000;
		const artifactId = "client:primary" as Extract<
			RoutePlan["routes"][number],
			{ kind: "prerendered" }
		>["paths"][number]["artifactId"];
		const notFoundPages = Array.from(
			{ length: count },
			(_, index) => ({
				url: `/s/${index}/404`,
				objectKey: `s/${index}/404/index.html`,
				artifactId,
			}),
		);
		const manifest = defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true, recursive404: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: {
				prerendered: [],
				onDemand: [],
				notFound: notFoundPages.map((path, index) => ({
					scope: `/s/${index}`,
					...path,
				})),
			},
		});
		expect(() =>
			generateApiGatewaySpecificationTemplate(manifest, {
				base: "/",
				trailingSlash: "ignore",
				routes: [],
			}),
		).toThrow(/exceeding the 3.5 MB limit/);
	});

	it("counts a recursive 404 page's base element when bounding fallback depths", () => {
		expect(
			scanEvidence({
				pattern: "/404",
				file: "404/index.html",
				pathname: "404/",
				html: '<base href="../../../../"><img src="_image?href=x">',
				base: "/docs",
				recursive404: true,
			}),
		).toBe(true);
	});

	it.each([
		{ recursive404: true, required: true },
		{ recursive404: false, required: false },
	])(
		"resolves a recursive 404 page's relative image request from any missing URL below its scope: recursive404 $recursive404",
		({ recursive404, required }) => {
			expect(
				scanEvidence({
					pattern: "/404",
					file: "404/index.html",
					pathname: "404/",
					html: '<img src="../../_image?href=x">',
					base: "/docs",
					recursive404,
				}),
			).toBe(required);
		},
	);

	it.each([
		{
			name: "a nested 404 page with recursive 404 scopes",
			pattern: "/help/404",
			recursive404: true,
			// The Gateway also serves the page at its scope's own URLs.
			urls: ["/help/404/", "/help/404", "/help", "/help/"],
		},
		{
			name: "a nested 404 page without recursive 404 scopes",
			pattern: "/help/404",
			recursive404: false,
			urls: ["/help/404/"],
		},
		{
			name: "a catch-all page emitted at a 404 path",
			pattern: "/[...slug]",
			recursive404: true,
			urls: ["/help/404/"],
		},
	])(
		"pairs a 404 document with the URLs the Gateway serves directly: $name",
		({ pattern, recursive404, urls }) => {
			const [document] = clientDocuments(
				scanInput({
					pattern,
					file: "help/404/index.html",
					pathname: "help/404/",
					html: "<p>Not found</p>",
					recursive404,
				}),
			);
			expect(document?.urls).toEqual(urls);
		},
	);

	it("counts backslash separators when bounding recursive 404 fallback depths", () => {
		expect(
			scanEvidence({
				pattern: "/404",
				file: "404/index.html",
				pathname: "404/",
				html: '<img src="..\\..\\..\\_image?href=x">',
				base: "/docs",
				recursive404: true,
			}),
		).toBe(true);
	});

	it.each([
		{ patternRegex: /^\/_image\/?$/, required: true },
		{ patternRegex: /^\/_image$/, required: false },
	])(
		"accepts the image endpoint's slash spelling only where its route matches it: $patternRegex",
		({ patternRegex, required }) => {
			const route = {
				...imageRoute,
				patternRegex,
			} as IntegrationResolvedRoute;
			expect(
				requiredOnDemandRoutes({
					base: "/",
					resolvedRoutes: [route],
					clientDocuments: [
						{ urls: ["/"], html: '<img src="/_image/?href=x">' },
					],
					hasServerIslands: false,
					hasRuntimeImages: false,
					imageEndpoint: "/_image",
				}),
			).toEqual(required ? [route] : []);
		},
	);

	it("assigns each page the file whose route matches its URL under build.format file", () => {
		const clientDirectory = new URL("file:///build/client/");
		const guide = {
			type: "page",
			origin: "project",
			pattern: "/guide",
			isPrerendered: true,
			patternRegex: /^\/guide\/$/,
		} as unknown as IntegrationResolvedRoute;
		const guideIndex = {
			type: "page",
			origin: "project",
			pattern: "/guide/index",
			isPrerendered: true,
			patternRegex: /^\/guide\/index\/$/,
		} as unknown as IntegrationResolvedRoute;
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory,
			clientFiles: ["guide.html", "guide/index.html"],
			clientHtml: new Map(),
			pages: [
				{ pathname: "guide/" },
				{ pathname: "guide/index/" },
			],
			resolvedRoutes: [guide, guideIndex],
			emittedAssets: new Map([
				[
					guide.pattern,
					[new URL("guide.html", clientDirectory)],
				],
				[
					guideIndex.pattern,
					[new URL("guide/index.html", clientDirectory)],
				],
			]),
			hasFunction: false,
			trailingSlash: "always",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(
			plan.routes.flatMap((route) =>
				route.kind === "prerendered"
					? route.paths.map(({ url, objectKey }) => [
							url,
							objectKey,
						])
					: [],
			),
		).toEqual([
			["/guide/", "guide.html"],
			["/guide/index/", "guide/index.html"],
		]);
	});

	it("scans a recursive 404 page at its scope's own URLs when no route takes them", () => {
		expect(
			scanEvidence({
				pattern: "/help/404",
				file: "help/404/index.html",
				pathname: "help/404/",
				html: '<img src="_image?href=x">',
				base: "/docs",
				recursive404: true,
			}),
		).toBe(true);
	});

	const requiresImageAt = (
		html: string,
		urls: string[],
		fallbackScope?: string,
	) =>
		requiredOnDemandRoutes({
			base: "/docs",
			site: "https://app.example/",
			resolvedRoutes: [
				{ ...imageRoute, patternRegex: /^\/_image$/ },
			],
			imageEndpoint: "/_image",
			hasServerIslands: false,
			hasRuntimeImages: false,
			clientDocuments: [
				{
					html,
					urls,
					...(fallbackScope === undefined
						? {}
						: { fallbackScope }),
				},
			],
		}).length > 0;

	it("keeps evidence on recursive 404 paths that a path-specific CSP excludes", () => {
		const html = `<meta http-equiv="Content-Security-Policy"
				content="base-uri https://app.example/docs/_/assets/ https://app.example/docs/_image/assets/ https://app.example/docs/404/assets/">
			<base href="assets/"><img src="../_image?href=x">`;
		expect(requiresImageAt(html, ["/docs/404/"])).toBe(false);
		expect(requiresImageAt(html, ["/docs/help/missing"])).toBe(
			true,
		);
		expect(requiresImageAt(html, ["/docs/404/"], "/docs")).toBe(
			true,
		);
	});

	it("samples the climb remaining after CSP rejects one base in a srcdoc chain", () => {
		const html = `<meta http-equiv="Content-Security-Policy" content="base-uri 'self'">
			<base href="${"../".repeat(6)}">
			<iframe srcdoc='<meta http-equiv="Content-Security-Policy" content="base-uri https://cdn.example">
				<base href="${"../".repeat(8)}"><img src="_image?href=x">'></iframe>`;
		expect(requiresImageAt(html, ["/docs/404/"])).toBe(false);
		expect(
			requiresImageAt(html, ["/docs/a/b/c/d/e/f/missing"]),
		).toBe(true);
		expect(requiresImageAt(html, ["/docs/404/"], "/docs")).toBe(
			true,
		);
	});

	it("keeps a base that CSP permits on every descendant of a recursive 404 scope", () => {
		const html = `<meta http-equiv="Content-Security-Policy" content="base-uri https://app.example/docs/">
			<base href="assets/"><img src="_image?href=x">`;
		expect(requiresImageAt(html, ["/docs/404/"], "/docs")).toBe(
			false,
		);
	});

	it("bounds unresolved CSP branches without losing image evidence", () => {
		let html = '<img src="../_image?href=x">';
		for (let index = 0; index < 16; index++)
			html = `<base href="d${index}/"><iframe srcdoc="${html.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`;
		html =
			'<meta http-equiv="Content-Security-Policy" content="base-uri https://app.example/docs/_/">' +
			html;
		expect(requiresImageAt(html, ["/docs/404"])).toBe(false);
		expect(requiresImageAt(html, ["/docs/404"], "/docs")).toBe(
			true,
		);
	}, 3_000);

	it("keeps recursive 404 evidence when many CSP bases imply distinct depths", () => {
		let html = '<img src="../_image?href=x">';
		for (let index = 0; index < 10; index++)
			html = `<base href="${"../".repeat(2 ** index)}"><iframe srcdoc="${html.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`;
		html =
			'<meta http-equiv="Content-Security-Policy" content="base-uri \'self\'">' +
			html;
		expect(requiresImageAt(html, ["/docs/404"])).toBe(false);
		expect(requiresImageAt(html, ["/docs/404"], "/docs")).toBe(
			true,
		);
	}, 3_000);

	it("bounds unknown CSP origins while checking the configured site exactly", () => {
		const sources = Array.from(
			{ length: 24 },
			(_, index) => `https://a${index}.example:${8000 + index}`,
		);
		const html = `<meta http-equiv="Content-Security-Policy" content="base-uri ${sources.join(" ")}">
			<meta http-equiv="Content-Security-Policy" content="base-uri https://second.example">
			<base href="/"><img src="_image?href=x">`;
		const evidence = {
			base: "/",
			resolvedRoutes: [
				{ ...imageRoute, patternRegex: /^\/_image$/ },
			],
			imageEndpoint: "/_image",
			hasServerIslands: false,
			hasRuntimeImages: false,
			clientDocuments: [{ html, urls: ["/docs/page/"] }],
		};
		expect(requiredOnDemandRoutes(evidence)).toHaveLength(1);
		expect(
			requiredOnDemandRoutes({
				...evidence,
				site: "https://second.example/",
			}),
		).toEqual([]);
	});

	it("uses one deployment origin for inherited CSP decisions", () => {
		const html = `<meta http-equiv="Content-Security-Policy" content="base-uri https://app.example">
			<base href="/first/"><iframe srcdoc='<base href="second/"><img src="_image?href=x">'></iframe>`;
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [
					{
						...imageRoute,
						pattern: "/first/_image",
						patternRegex: /^\/first\/_image$/,
					},
				],
				imageEndpoint: "/first/_image",
				hasServerIslands: false,
				hasRuntimeImages: false,
				clientDocuments: [{ html, urls: ["/"] }],
			}),
		).toEqual([]);
	});

	it("leaves out a 404 scope URL that a prerendered page serves", () => {
		const clientDirectory = new URL("file:///build/client/");
		const page = (pattern: string) =>
			({
				type: "page",
				origin: "project",
				pattern,
				isPrerendered: true,
				patternRegex: /^.*$/,
			}) as unknown as IntegrationResolvedRoute;
		const help = page("/help");
		const notFound = page("/help/404");
		const documents = clientDocuments({
			base: "/",
			clientDirectory,
			clientFiles: ["help/index.html", "help/404/index.html"],
			clientHtml: new Map([
				["help/index.html", "<p>Help</p>"],
				["help/404/index.html", "<p>Not found</p>"],
			]),
			pages: [{ pathname: "help/" }, { pathname: "help/404/" }],
			resolvedRoutes: [help, notFound],
			emittedAssets: new Map([
				[
					help.pattern,
					[new URL("help/index.html", clientDirectory)],
				],
				[
					notFound.pattern,
					[new URL("help/404/index.html", clientDirectory)],
				],
			]),
			hasFunction: true,
			trailingSlash: "always",
			recursive404: true,
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(
			documents.find(({ html }) => html.includes("Not found"))
				?.urls,
		).toEqual(["/help/404/", "/help/404", "/help"]);
	});

	it("does not sample fallback depths for a data URL in a recursive 404 page", () => {
		expect(
			scanEvidence({
				pattern: "/404",
				file: "404/index.html",
				pathname: "404/",
				html: `<img src="data:image/png;base64,${"/".repeat(30_000)}">`,
				base: "/docs",
				recursive404: true,
			}),
		).toBe(false);
	}, 2_000);

	it("leaves out both 404 scope spellings that an on-demand route's Gateway paths take", () => {
		const clientDirectory = new URL("file:///build/client/");
		const help = {
			type: "page",
			origin: "project",
			pattern: "/help",
			isPrerendered: false,
			patternRegex: /^\/help\/$/,
		} as unknown as IntegrationResolvedRoute;
		const notFound = {
			type: "page",
			origin: "project",
			pattern: "/help/404",
			isPrerendered: true,
			patternRegex: /^.*$/,
		} as unknown as IntegrationResolvedRoute;
		const [document] = clientDocuments({
			base: "/",
			clientDirectory,
			clientFiles: ["help/404/index.html"],
			clientHtml: new Map([
				["help/404/index.html", "<p>Not found</p>"],
			]),
			pages: [{ pathname: "help/404/" }],
			resolvedRoutes: [help, notFound],
			emittedAssets: new Map([
				[
					notFound.pattern,
					[new URL("help/404/index.html", clientDirectory)],
				],
			]),
			hasFunction: true,
			trailingSlash: "always",
			recursive404: true,
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(document?.urls).toEqual(["/help/404/", "/help/404"]);
	});

	it.each([
		{
			name: "a same-scheme relative reference",
			html: '<img src="https:../../_image?href=x">',
		},
		{
			name: "a relative reference under an ignored data: base",
			html: '<base href="data:text/plain,test"><img src="../../_image?href=x">',
		},
		{
			name: "a relative reference that starts with a no-break space",
			html: '<img src="&#160;/../../../_image?href=x">',
		},
	])(
		"samples recursive 404 fallback depths for $name",
		({ html }) => {
			expect(
				scanEvidence({
					pattern: "/404",
					file: "404/index.html",
					pathname: "404/",
					html,
					base: "/docs",
					recursive404: true,
				}),
			).toBe(true);
		},
	);

	it("emits one Gateway path for on-demand paths that differ only in parameter names", () => {
		const functionId = "function:shared" as Extract<
			RoutePlan["routes"][number],
			{ kind: "on-demand" }
		>["artifactId"];
		const manifest = defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: {
				prerendered: [],
				onDemand: [
					{
						kind: "page",
						pattern: "/api/[slug]",
						artifactId: "function:shared",
					},
					{
						kind: "page",
						pattern: "/api/[id]/[...tail]",
						artifactId: "function:shared",
					},
				],
				notFound: [],
			},
		});
		const template = generateApiGatewaySpecificationTemplate(
			manifest,
			{
				base: "/",
				trailingSlash: "ignore",
				routes: [
					{
						kind: "on-demand",
						routeKind: "page",
						pattern: "/api/[slug]",
						priority: 0,
						patternRegex: "^.*$",
						origin: "project",
						artifactId: functionId,
					},
					{
						kind: "on-demand",
						routeKind: "page",
						pattern: "/api/[id]/[...tail]",
						priority: 1,
						patternRegex: "^.*$",
						origin: "project",
						artifactId: functionId,
					},
				],
			},
		);
		const shapes = Object.keys(template.paths).map((path) =>
			path.replace(/\{[^{}+]+(\+)?\}/g, "{$1}"),
		);
		expect(new Set(shapes).size).toBe(shapes.length);
		expect(Object.keys(template.paths)).toContain(
			"/api/{id}/{tail+}",
		);
		for (const [path, item] of Object.entries(template.paths))
			for (const operation of Object.values(item))
				for (const { name } of operation.parameters ?? [])
					expect(path, name).toContain(`{${name}`);
	});

	it.each([
		{
			buildFormat: "file" as const,
			pages: ["guide/", "guide/index/"],
			expected: [
				["/guide/", "guide.html"],
				["/guide/index/", "guide/index.html"],
			],
		},
		{
			buildFormat: "directory" as const,
			pages: ["guide/"],
			expected: [["/guide/", "guide/index.html"]],
		},
	])(
		"assigns a catch-all page the file Astro writes under build.format $buildFormat",
		({ buildFormat, pages, expected }) => {
			const clientDirectory = new URL("file:///build/client/");
			const slug = {
				type: "page",
				origin: "project",
				pattern: "/[...slug]",
				isPrerendered: true,
				patternRegex: /^.*$/,
			} as unknown as IntegrationResolvedRoute;
			const plan = reconcileRoutes({
				base: "/",
				clientDirectory,
				clientFiles: ["guide.html", "guide/index.html"],
				clientHtml: new Map(),
				pages: pages.map((pathname) => ({ pathname })),
				resolvedRoutes: [slug],
				emittedAssets: new Map([
					[
						slug.pattern,
						[
							new URL("guide.html", clientDirectory),
							new URL("guide/index.html", clientDirectory),
						],
					],
				]),
				hasFunction: false,
				trailingSlash: "always",
				buildFormat,
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			});
			expect(
				plan.routes.flatMap((route) =>
					route.kind === "prerendered"
						? route.paths.map(({ url, objectKey }) => [
								url,
								objectKey,
							])
						: [],
				),
			).toEqual(expected);
		},
	);

	it("reads a very large srcset without spreading its candidates", () => {
		const srcset = Array.from(
			{ length: 500_000 },
			(_, index) => `/a${index}.png 1x`,
		).join(", ");
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [imageRoute],
				clientDocuments: [
					{ urls: ["/"], html: `<img srcset="${srcset}">` },
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			}),
		).toEqual([]);
	}, 20_000);

	it("samples recursive 404 fallback URLs inside a configured image endpoint's directory", () => {
		const route = {
			...imageRoute,
			pattern: "/media/_image",
		} as IntegrationResolvedRoute;
		expect(
			requiredOnDemandRoutes({
				base: "/docs",
				resolvedRoutes: [route],
				clientDocuments: [
					{
						urls: ["/docs/404/", "/docs/404"],
						html: '<img src="_image?href=x">',
						fallbackScope: "/docs",
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/media/_image",
			}),
		).toEqual([route]);
	});

	it("plans an on-demand route with a literal non-ASCII segment at its canonical pattern", () => {
		const page = {
			type: "page",
			origin: "project",
			pattern: "/café",
			isPrerendered: false,
			patternRegex: /^\/café\/?$/,
		} as unknown as IntegrationResolvedRoute;
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory: new URL("file:///build/client/"),
			clientFiles: [],
			clientHtml: new Map(),
			pages: [],
			resolvedRoutes: [page],
			emittedAssets: new Map(),
			hasFunction: true,
			trailingSlash: "ignore",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(manifestRoutes(plan).onDemand).toMatchObject([
			{ pattern: "/caf%C3%A9" },
		]);
	});

	it("names a recursive 404 fallback capture so it is not substituted into the object key", () => {
		const artifactId = "client:primary" as Extract<
			RoutePlan["routes"][number],
			{ kind: "prerendered" }
		>["paths"][number]["artifactId"];
		const notFound = {
			url: "/docs/%7B_%7D/404",
			objectKey: "docs/{_}/404/index.html",
			artifactId,
		};
		const manifest = defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true, recursive404: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: {
				prerendered: [{ kind: "page", ...notFound }],
				onDemand: [],
				notFound: [{ scope: "/docs/%7B_%7D", ...notFound }],
			},
		});
		const template = generateApiGatewaySpecificationTemplate(
			manifest,
			{
				base: "/",
				trailingSlash: "ignore",
				routes: [
					{
						kind: "prerendered",
						routeKind: "page",
						pattern: "/docs/[x]/404",
						priority: 0,
						patternRegex: "^.*$",
						paths: [notFound],
					},
				],
			},
		);
		const fallback =
			template.paths["/docs/%7B_%7D/{__+}"]?.[
				"x-yc-apigateway-any-method"
			];
		expect(fallback?.parameters).toEqual([
			{
				name: "__",
				in: "path",
				required: true,
				schema: { type: "string" },
			},
		]);
		expect(
			fallback?.["x-yc-apigateway-integration"],
		).toMatchObject({
			object: "docs/{_}/404/index.html",
		});
	});

	it("assigns a catch-all page its file by source layout under build.format preserve", () => {
		const clientDirectory = new URL("file:///build/client/");
		const slug = {
			type: "page",
			origin: "project",
			pattern: "/[...slug]",
			entrypoint: "src/pages/[...slug].astro",
			isPrerendered: true,
			patternRegex: /^.*$/,
		} as unknown as IntegrationResolvedRoute;
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory,
			clientFiles: ["guide.html", "guide/index.html"],
			clientHtml: new Map(),
			pages: [
				{ pathname: "guide/" },
				{ pathname: "guide/index/" },
			],
			resolvedRoutes: [slug],
			emittedAssets: new Map([
				[
					slug.pattern,
					[
						new URL("guide.html", clientDirectory),
						new URL("guide/index.html", clientDirectory),
					],
				],
			]),
			hasFunction: false,
			trailingSlash: "always",
			buildFormat: "preserve",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(
			plan.routes.flatMap((route) =>
				route.kind === "prerendered"
					? route.paths.map(({ url, objectKey }) => [
							url,
							objectKey,
						])
					: [],
			),
		).toEqual([
			["/guide/", "guide.html"],
			["/guide/index/", "guide/index.html"],
		]);
	});

	it.each([
		{
			name: "a hex escape in a style element",
			html: "<style>body{background-image:url(\\2f _image?href=x)}</style>",
			required: true,
		},
		{
			name: "an escape in a quoted style attribute URL",
			html: `<div style="background:url('\\2f _image?href=x')"></div>`,
			required: true,
		},
		{
			name: "a url() inside a CSS comment",
			html: "<style>/* url(/_image?href=x) */</style>",
			required: false,
		},
	])(
		"reads CSS URLs as the CSS tokenizer does: $name",
		({ html, required }) => {
			expect(
				requiredOnDemandRoutes({
					base: "/",
					resolvedRoutes: [imageRoute],
					clientDocuments: [{ urls: ["/"], html }],
					hasServerIslands: false,
					hasRuntimeImages: false,
					imageEndpoint: "/_image",
				}),
			).toEqual(required ? [imageRoute] : []);
		},
	);

	it("does not count an ignored data: base toward recursive 404 fallback depths", () => {
		expect(
			scanEvidence({
				pattern: "/404",
				file: "404/index.html",
				pathname: "404/",
				html: `<base href="data:text/plain,${"/".repeat(100_000)}"><img src="_image?href=x">`,
				base: "/docs",
				recursive404: true,
			}),
		).toBe(true);
	}, 2_000);

	it("treats an injected index-file route as non-index under build.format preserve", () => {
		const clientDirectory = new URL("file:///build/client/");
		const injected = {
			type: "page",
			origin: "external",
			pattern: "/[...slug]",
			entrypoint: "node_modules/docs-theme/pages/index.astro",
			isPrerendered: true,
			patternRegex: /^.*$/,
		} as unknown as IntegrationResolvedRoute;
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory,
			clientFiles: ["guide.html", "guide/index.html"],
			clientHtml: new Map(),
			pages: [
				{ pathname: "guide/" },
				{ pathname: "guide/index/" },
			],
			resolvedRoutes: [injected],
			emittedAssets: new Map([
				[
					injected.pattern,
					[
						new URL("guide.html", clientDirectory),
						new URL("guide/index.html", clientDirectory),
					],
				],
			]),
			hasFunction: false,
			trailingSlash: "always",
			buildFormat: "preserve",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(
			plan.routes.flatMap((route) =>
				route.kind === "prerendered"
					? route.paths.map(({ url, objectKey }) => [
							url,
							objectKey,
						])
					: [],
			),
		).toEqual([
			["/guide/", "guide.html"],
			["/guide/index/", "guide/index.html"],
		]);
	});

	it.each([
		{
			name: "an escaped url function name",
			html: "<style>body{background-image:u\\72l(/_image?href=x)}</style>",
			required: true,
		},
		{
			name: "a bad unquoted URL token",
			html: '<div style="background:url(/_image?href=x extra)"></div>',
			required: false,
		},
		{
			name: "whitespace before the closing parenthesis",
			html: '<div style="background:url( /_image?href=x )"></div>',
			required: true,
		},
	])(
		"reads CSS URL tokens as the CSS tokenizer does: $name",
		({ html, required }) => {
			expect(
				requiredOnDemandRoutes({
					base: "/",
					resolvedRoutes: [imageRoute],
					clientDocuments: [{ urls: ["/"], html }],
					hasServerIslands: false,
					hasRuntimeImages: false,
					imageEndpoint: "/_image",
				}),
			).toEqual(required ? [imageRoute] : []);
		},
	);

	it("validates a same-scheme relative base against the application's own origin", () => {
		expect(
			scanEvidence({
				pattern: "/404",
				file: "404/index.html",
				pathname: "404/",
				html: '<base href="http:%/../../../../"><img src="_image?href=x">',
				base: "/docs",
				site: "http://example.com/docs/",
				recursive404: true,
			}),
		).toBe(true);
	});

	const onDemandTemplate = (patterns: string[]) => {
		const functionId = "function:shared" as Extract<
			RoutePlan["routes"][number],
			{ kind: "on-demand" }
		>["artifactId"];
		const manifest = defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: {
				prerendered: [],
				onDemand: patterns.map((pattern) => ({
					kind: "page" as const,
					pattern,
					artifactId: "function:shared",
				})),
				notFound: [],
			},
		});
		return () =>
			generateApiGatewaySpecificationTemplate(manifest, {
				base: "/",
				trailingSlash: "ignore",
				routes: patterns.map((pattern, priority) => ({
					kind: "on-demand" as const,
					routeKind: "page" as const,
					pattern,
					priority,
					patternRegex: "^.*$",
					origin: "project",
					artifactId: functionId,
				})),
			});
	};

	it("reaches the size guard without pairing on-demand routes of the shared Function Artifact", () => {
		expect(
			onDemandTemplate(
				Array.from(
					{ length: 15_000 },
					(_, index) => `/p${index}/[id]`,
				),
			),
		).toThrow(/exceeding the 3.5 MB limit/);
	}, 2_000);

	it("gives a repeated Astro parameter a distinct Gateway name", () => {
		const template = onDemandTemplate(["/[id]/copy/[id]"])();
		expect(Object.keys(template.paths)).toContain(
			"/{id}/copy/{id_}",
		);
		for (const [path, item] of Object.entries(template.paths))
			for (const operation of Object.values(item)) {
				const names = (operation.parameters ?? []).map(
					({ name }) => name,
				);
				expect(new Set(names).size, path).toBe(names.length);
			}
	});

	it("reserves both spellings of a non-HTML prerendered endpoint under ignore", () => {
		const clientDirectory = new URL("file:///build/client/");
		const route = (type: "page" | "endpoint", pattern: string) =>
			({
				type,
				origin: "project",
				pattern,
				isPrerendered: true,
				patternRegex: /^.*$/,
			}) as unknown as IntegrationResolvedRoute;
		const help = route("endpoint", "/help");
		const notFound = route("page", "/help/404");
		const documents = clientDocuments({
			base: "/",
			clientDirectory,
			clientFiles: ["help", "help/404/index.html"],
			clientHtml: new Map([
				["help/404/index.html", "<p>Not found</p>"],
			]),
			pages: [{ pathname: "help/404/" }],
			resolvedRoutes: [help, notFound],
			emittedAssets: new Map([
				[help.pattern, [new URL("help", clientDirectory)]],
				[
					notFound.pattern,
					[new URL("help/404/index.html", clientDirectory)],
				],
			]),
			hasFunction: true,
			trailingSlash: "ignore",
			recursive404: true,
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(documents[0]?.urls).toEqual([
			"/help/404/",
			"/help/404",
		]);
	});

	it.each([
		{
			html: '<div data-next="/_image?href=x"></div>',
			required: false,
		},
		{ html: '<img data-src="/_image?href=x">', required: true },
		{
			html: '<img data-srcset="/_image?href=x 1x">',
			required: true,
		},
		{
			html: `<div style='background-image: image-set("/_image?href=x" 1x)'></div>`,
			required: true,
		},
		{
			html: '<style>a::after{content:"/_image?href=x"}</style>',
			required: false,
		},
	])(
		"counts only real image request sources: $html",
		({ html, required }) => {
			expect(
				requiredOnDemandRoutes({
					base: "/",
					resolvedRoutes: [imageRoute],
					clientDocuments: [{ urls: ["/"], html }],
					hasServerIslands: false,
					hasRuntimeImages: false,
					imageEndpoint: "/_image",
				}),
			).toEqual(required ? [imageRoute] : []);
		},
	);

	it.each([
		{
			name: "a page Astro did not write",
			emitted: false,
			throws: false,
		},
		{
			name: "a written page missing from the output",
			emitted: true,
			throws: true,
		},
	])("handles $name", ({ emitted, throws }) => {
		const clientDirectory = new URL("file:///build/client/");
		const page = {
			type: "page",
			origin: "project",
			pattern: "/empty",
			isPrerendered: true,
			patternRegex: /^.*$/,
		} as unknown as IntegrationResolvedRoute;
		const plan = () =>
			reconcileRoutes({
				base: "/",
				clientDirectory,
				clientFiles: [],
				clientHtml: new Map(),
				pages: [{ pathname: "empty/" }],
				resolvedRoutes: [page],
				emittedAssets: new Map(
					emitted
						? [
								[
									page.pattern,
									[new URL("empty/index.html", clientDirectory)],
								],
							]
						: [],
				),
				hasFunction: false,
				trailingSlash: "always",
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			});
		if (throws)
			expect(plan).toThrow(
				/Could not match the Prerendered Route/,
			);
		else expect(plan().routes).toEqual([]);
	});
});

describe("full review 6102512425 regressions", () => {
	const imageRoute = {
		type: "endpoint",
		origin: "internal",
		pattern: "/_image",
		isPrerendered: false,
	} as IntegrationResolvedRoute;
	const clientId = "client:primary" as Extract<
		RoutePlan["routes"][number],
		{ kind: "prerendered" }
	>["paths"][number]["artifactId"];
	const functionId = "function:shared" as Extract<
		RoutePlan["routes"][number],
		{ kind: "on-demand" }
	>["artifactId"];

	it("reaches the size guard without comparing routes whose leading literal segments differ", () => {
		const count = 3_000;
		const pages = Array.from({ length: count }, (_, index) => ({
			url: `/docs/${index}`,
			objectKey: `docs/${index}/index.html`,
			artifactId: clientId,
		}));
		const patterns = Array.from(
			{ length: count },
			(_, index) => `/api/r${index}/[id]`,
		);
		const manifest = defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: {
				prerendered: pages.map((page) => ({
					kind: "page",
					...page,
				})),
				onDemand: patterns.map((pattern) => ({
					kind: "endpoint",
					pattern,
					artifactId: "function:shared",
				})),
				notFound: [],
			},
		});
		expect(() =>
			generateApiGatewaySpecificationTemplate(manifest, {
				base: "/",
				trailingSlash: "ignore",
				routes: [
					{
						kind: "prerendered",
						routeKind: "page",
						pattern: "/docs/[id]",
						priority: count,
						patternRegex: "^.*$",
						paths: pages,
					},
					...patterns.map((pattern, index) => ({
						kind: "on-demand" as const,
						routeKind: "endpoint" as const,
						pattern,
						priority: index,
						patternRegex: "^.*$",
						origin: "project" as const,
						artifactId: functionId,
					})),
				],
			}),
		).toThrow(/exceeding the 3.5 MB limit/);
	}, 5_000);

	it("emits one Gateway path for a recursive 404 fallback and a catch-all of the same shape", () => {
		const template = templateFor("/page", "/[...slug]", 0, 1, {
			recursive404: true,
		});
		const greedy = Object.keys(template.paths).filter((path) =>
			/^\/\{[^{}]+\+\}$/.test(path),
		);
		expect(greedy).toHaveLength(1);
		// The on-demand catch-all answers every URL the fallback would.
		expect(
			template.paths[greedy[0]!]?.[
				"x-yc-apigateway-any-method"
			]?.["x-yc-apigateway-integration"],
		).toMatchObject({ type: "cloud_functions" });
	});

	it("does not give an unwritten page another page's file under build.format file", () => {
		const clientDirectory = new URL("file:///build/client/");
		const slug = {
			type: "page",
			origin: "project",
			pattern: "/[...slug]",
			isPrerendered: true,
			patternRegex: /^\/(.*?)\/$/,
		} as unknown as IntegrationResolvedRoute;
		// An Astro 7.1.6 probe build lists both pages but writes only
		// `guide/index.html` when `/guide/` returns a bodyless 204.
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory,
			clientFiles: ["guide/index.html"],
			clientHtml: new Map(),
			pages: [
				{ pathname: "guide/" },
				{ pathname: "guide/index/" },
			],
			resolvedRoutes: [slug],
			emittedAssets: new Map([
				[
					slug.pattern,
					[new URL("guide/index.html", clientDirectory)],
				],
			]),
			hasFunction: false,
			trailingSlash: "always",
			buildFormat: "file",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(
			plan.routes.flatMap((route) =>
				route.kind === "prerendered"
					? route.paths.map(({ url, objectKey }) => [
							url,
							objectKey,
						])
					: [],
			),
		).toEqual([["/guide/index/", "guide/index.html"]]);
	});

	it("assigns a generated /500/ page its directory file under build.format directory", () => {
		const clientDirectory = new URL("file:///build/client/");
		const slug = {
			type: "page",
			origin: "project",
			pattern: "/[slug]",
			isPrerendered: true,
			patternRegex: /^\/([^/]+?)\/$/,
		} as unknown as IntegrationResolvedRoute;
		// Astro writes `/500/` as `500/index.html`; only the exact `/500` is `500.html`.
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory,
			clientFiles: ["500/index.html"],
			clientHtml: new Map(),
			pages: [{ pathname: "500/" }],
			resolvedRoutes: [slug],
			emittedAssets: new Map([
				[
					slug.pattern,
					[new URL("500/index.html", clientDirectory)],
				],
			]),
			hasFunction: false,
			trailingSlash: "always",
			buildFormat: "directory",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(plan.routes[0]).toMatchObject({
			paths: [{ url: "/500/", objectKey: "500/index.html" }],
		});
	});

	it.each([
		// An Astro 7.1.6 probe build writes the slug `rate%AB` as `api/rate%AB.txt`.
		{ file: "api/rate%AB.txt", url: "/api/rate%25AB.txt" },
		// ...and escapes `?` in the slug `q?x` as `api/q%3Fx.txt`.
		{ file: "api/q%3Fx.txt", url: "/api/q%3Fx.txt" },
	])(
		"serves the emitted endpoint file $file at $url",
		({ file, url }) => {
			const clientDirectory = new URL("file:///build/client/");
			const route = {
				type: "endpoint",
				origin: "project",
				pattern: "/api/[slug].txt",
				isPrerendered: true,
				patternRegex: /^.*$/,
			} as unknown as IntegrationResolvedRoute;
			const plan = reconcileRoutes({
				base: "/",
				clientDirectory,
				clientFiles: [file],
				clientHtml: new Map(),
				pages: [],
				resolvedRoutes: [route],
				emittedAssets: new Map([
					[
						route.pattern,
						[pathToFileURL(`/build/client/${file}`)],
					],
				]),
				hasFunction: false,
				trailingSlash: "never",
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			});
			expect(plan.routes[0]).toMatchObject({
				paths: [{ url, objectKey: file }],
			});
			const manifest = defineDeploymentManifest({
				schemaVersion: 1,
				adapter: { version: "0.1.0-beta.0" },
				target: Targets.ObjectStorageTarget,
				modifiers: { apiGateway: false },
				base: "/",
				artifacts: {
					client: { id: "client:primary", path: "client" },
					functions: [],
				},
				routes: manifestRoutes(plan),
			});
			expect(() =>
				encodeDeploymentManifest(manifest),
			).not.toThrow();
		},
	);

	it("reads image requests from an inline SVG style sheet", () => {
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [imageRoute],
				clientDocuments: [
					{
						urls: ["/"],
						html: "<svg><style>svg{background-image:url(/_image?href=x)}</style></svg>",
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			}),
		).toEqual([imageRoute]);
	});

	it("samples a recursive 404 document below the image endpoint's own path", () => {
		const route = {
			...imageRoute,
			pattern: "/docs/_image",
			patternRegex: /^\/docs\/_image\/?$/,
		} as IntegrationResolvedRoute;
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [route],
				clientDocuments: [
					{
						urls: ["/docs/404/", "/docs/404"],
						html: '<img src="./?href=x">',
						fallbackScope: "/docs",
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/docs/_image",
			}),
		).toEqual([route]);
	});
});

describe("full review 6102706278 regressions", () => {
	const clientId = "client:primary" as Extract<
		RoutePlan["routes"][number],
		{ kind: "prerendered" }
	>["paths"][number]["artifactId"];
	const functionId = "function:shared" as Extract<
		RoutePlan["routes"][number],
		{ kind: "on-demand" }
	>["artifactId"];
	const gatewayManifest = (
		base: string,
		prerendered: { url: string; objectKey: string }[],
		onDemand: string[],
	) =>
		defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base,
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: {
				prerendered: prerendered.map((page) => ({
					kind: "page",
					...page,
					artifactId: "client:primary",
				})),
				onDemand: onDemand.map((pattern) => ({
					kind: "endpoint",
					pattern,
					artifactId: "function:shared",
				})),
				notFound: [],
			},
		});
	const onDemandRoute = (pattern: string, priority: number) => ({
		kind: "on-demand" as const,
		routeKind: "endpoint" as const,
		pattern,
		priority,
		patternRegex: "^.*$",
		origin: "project" as const,
		artifactId: functionId,
	});

	it("reaches the size guard without comparing routes below a shared base whose literal prefixes differ", () => {
		const count = 3_000;
		const pages = Array.from({ length: count }, (_, index) => ({
			url: `/docs/pages/${index}`,
			objectKey: `docs/pages/${index}/index.html`,
			artifactId: clientId,
		}));
		const patterns = Array.from(
			{ length: count },
			(_, index) => `/docs/api/r${index}/[id]`,
		);
		expect(() =>
			generateApiGatewaySpecificationTemplate(
				gatewayManifest("/docs", pages, patterns),
				{
					base: "/docs",
					trailingSlash: "ignore",
					routes: [
						{
							kind: "prerendered",
							routeKind: "page",
							pattern: "/docs/pages/[id]",
							priority: count,
							patternRegex: "^.*$",
							paths: pages,
						},
						...patterns.map(onDemandRoute),
					],
				},
			),
		).toThrow(/exceeding the 3.5 MB limit/);
	}, 5_000);

	it("keeps a bracketed deployment base literal in Gateway paths", () => {
		const manifest = gatewayManifest(
			"/[region]",
			[],
			["/[region]/status/[id]"],
		);
		encodeDeploymentManifest(manifest);
		const template = generateApiGatewaySpecificationTemplate(
			manifest,
			{
				base: "/[region]",
				trailingSlash: "never",
				routes: [onDemandRoute("/[region]/status/[id]", 0)],
			},
		);
		expect(Object.keys(template.paths)).toContain(
			"/[region]/status/{id}",
		);
		expect(
			Object.keys(template.paths).filter((path) =>
				path.startsWith("/{region}"),
			),
		).toEqual([]);
	});

	it.each([
		{ name: "skips an unwritten parent", reported: false },
		{
			name: "reports a written parent missing from the output",
			reported: true,
		},
	])(
		"does not give a parent page a non-index catch-all's child file under build.format preserve: $name",
		({ reported }) => {
			const clientDirectory = new URL("file:///build/client/");
			const slug = {
				type: "page",
				origin: "project",
				pattern: "/[...slug]",
				entrypoint: "src/pages/[...slug].astro",
				isPrerendered: true,
				patternRegex: /^.*$/,
			} as unknown as IntegrationResolvedRoute;
			const plan = () =>
				reconcileRoutes({
					base: "/",
					clientDirectory,
					clientFiles: ["guide/index.html"],
					clientHtml: new Map(),
					pages: [
						{ pathname: "guide/" },
						{ pathname: "guide/index/" },
					],
					resolvedRoutes: [slug],
					emittedAssets: new Map([
						[
							slug.pattern,
							[
								...(reported
									? [new URL("guide.html", clientDirectory)]
									: []),
								new URL("guide/index.html", clientDirectory),
							],
						],
					]),
					hasFunction: false,
					trailingSlash: "always",
					buildFormat: "preserve",
					hasServerIslands: false,
					hasRuntimeImages: false,
					imageEndpoint: "/_image",
				});
			if (reported) {
				expect(plan).toThrow(
					/Could not match the Prerendered Route \/guide\//,
				);
				return;
			}
			expect(
				plan().routes.flatMap((route) =>
					route.kind === "prerendered"
						? route.paths.map(({ url, objectKey }) => [
								url,
								objectKey,
							])
						: [],
				),
			).toEqual([["/guide/index/", "guide/index.html"]]);
		},
	);
});

describe("full review 6102910974 regressions", () => {
	it("reaches the size guard without comparing every recursive 404 scope alias with every on-demand route", () => {
		const count = 3_000;
		const artifactId = "client:primary" as Extract<
			RoutePlan["routes"][number],
			{ kind: "prerendered" }
		>["paths"][number]["artifactId"];
		const notFoundPages = Array.from(
			{ length: count },
			(_, index) => ({
				url: `/docs/s${index}/404`,
				objectKey: `docs/s${index}/404/index.html`,
				artifactId,
			}),
		);
		const patterns = Array.from(
			{ length: count },
			(_, index) => `/api/r${index}/[id]`,
		);
		const manifest = defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true, recursive404: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: {
				prerendered: notFoundPages.map((page) => ({
					kind: "page",
					...page,
				})),
				onDemand: patterns.map((pattern) => ({
					kind: "endpoint",
					pattern,
					artifactId: "function:shared",
				})),
				notFound: notFoundPages.map((page, index) => ({
					scope: `/docs/s${index}`,
					...page,
				})),
			},
		});
		expect(() =>
			generateApiGatewaySpecificationTemplate(manifest, {
				base: "/",
				trailingSlash: "ignore",
				routes: [
					{
						kind: "prerendered",
						routeKind: "page",
						pattern: "/docs/[scope]/404",
						priority: count,
						patternRegex: "^.*$",
						paths: notFoundPages,
					},
					...patterns.map((pattern, index) => ({
						kind: "on-demand" as const,
						routeKind: "endpoint" as const,
						pattern,
						priority: index,
						patternRegex: "^.*$",
						origin: "project" as const,
						artifactId: "function:shared" as Extract<
							RoutePlan["routes"][number],
							{ kind: "on-demand" }
						>["artifactId"],
					})),
				],
			}),
		).toThrow(/exceeding the 3.5 MB limit/);
	}, 5_000);

	it.each([
		{ file: "api/report ", url: "/api/report%20" },
		{ file: "api/a\tb", url: "/api/a%09b" },
	])(
		"keeps spaces and controls of the emitted endpoint file $file in its URL",
		({ file, url }) => {
			const clientDirectory = new URL("file:///build/client/");
			const route = {
				type: "endpoint",
				origin: "project",
				pattern: "/api/[slug]",
				isPrerendered: true,
				patternRegex: /^.*$/,
			} as unknown as IntegrationResolvedRoute;
			const plan = reconcileRoutes({
				base: "/",
				clientDirectory,
				clientFiles: [file],
				clientHtml: new Map(),
				pages: [],
				resolvedRoutes: [route],
				emittedAssets: new Map([
					[
						route.pattern,
						[pathToFileURL(`/build/client/${file}`)],
					],
				]),
				hasFunction: false,
				trailingSlash: "never",
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			});
			expect(plan.routes[0]).toMatchObject({
				paths: [{ url, objectKey: file }],
			});
		},
	);
});

describe("full review 6103129286 regressions", () => {
	const clientId = "client:primary" as Extract<
		RoutePlan["routes"][number],
		{ kind: "prerendered" }
	>["paths"][number]["artifactId"];
	const functionId = "function:shared" as Extract<
		RoutePlan["routes"][number],
		{ kind: "on-demand" }
	>["artifactId"];
	const manifestWith = (
		prerendered: {
			kind: "page" | "endpoint";
			url: string;
			objectKey: string;
		}[],
		onDemand: { kind: "page" | "endpoint"; pattern: string }[],
	) =>
		defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: {
				prerendered: prerendered.map((route) => ({
					...route,
					artifactId: "client:primary",
				})),
				onDemand: onDemand.map((route) => ({
					...route,
					artifactId: "function:shared",
				})),
				notFound: [],
			},
		});

	it("gives an on-demand route its own priority when a prerendered endpoint shares its pattern", () => {
		const manifest = manifestWith(
			[
				{
					kind: "endpoint",
					url: "/posts/a",
					objectKey: "posts/a",
				},
			],
			[{ kind: "page", pattern: "/posts/[id]" }],
		);
		// Astro orders the prerendered endpoint ahead of the on-demand page.
		const template = generateApiGatewaySpecificationTemplate(
			manifest,
			{
				base: "/",
				trailingSlash: "never",
				routes: [
					{
						kind: "prerendered",
						routeKind: "endpoint",
						pattern: "/posts/[id]",
						priority: 0,
						patternRegex: "^\\/posts\\/([^/]+?)$",
						paths: [
							{
								url: "/posts/a",
								objectKey: "posts/a",
								artifactId: clientId,
							},
						],
					},
					{
						kind: "on-demand",
						routeKind: "page",
						pattern: "/posts/[id]",
						priority: 1,
						patternRegex: "^\\/posts\\/([^/]+?)$",
						origin: "project",
						artifactId: functionId,
					},
				],
			},
		);
		expect(
			template.paths["/posts/a"]?.get?.[
				"x-yc-apigateway-integration"
			],
		).toMatchObject({
			type: "object_storage",
			object: "posts/a",
		});
		expect(
			template.paths["/posts/{id}"]?.[
				"x-yc-apigateway-any-method"
			]?.["x-yc-apigateway-integration"],
		).toMatchObject({ type: "cloud_functions" });
	});

	it("rejects an Object Storage key that API Gateway would substitute as a variable", () => {
		const manifest = manifestWith(
			[
				{
					kind: "page",
					url: "/docs/$%7Bvar.bucket%7D/",
					objectKey: "docs/${var.bucket}/index.html",
				},
			],
			[{ kind: "page", pattern: "/api/[id]" }],
		);
		expect(() =>
			generateApiGatewaySpecificationTemplate(manifest, {
				base: "/",
				trailingSlash: "always",
				routes: [
					{
						kind: "prerendered",
						routeKind: "page",
						pattern: "/docs/[slug]",
						priority: 0,
						patternRegex: "^.*$",
						paths: [
							{
								url: "/docs/$%7Bvar.bucket%7D/",
								objectKey: "docs/${var.bucket}/index.html",
								artifactId: clientId,
							},
						],
					},
					{
						kind: "on-demand",
						routeKind: "page",
						pattern: "/api/[id]",
						priority: 1,
						patternRegex: "^\\/api\\/([^/]+?)\\/$",
						origin: "project",
						artifactId: functionId,
					},
				],
			}),
		).toThrow(
			/\/docs\/\$%7Bvar\.bucket%7D\/.*substitutes as a specification variable/,
		);
	});

	it("treats an absolute image URL as another origin when site is unset", () => {
		const imageRoute = {
			type: "endpoint",
			origin: "internal",
			pattern: "/_image",
			isPrerendered: false,
		} as IntegrationResolvedRoute;
		// Without `site` the application's origin is unknown; an absolute
		// same-origin request needs `site` (Astro's <Image> emits root-relative URLs).
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [imageRoute],
				clientDocuments: [
					{
						urls: ["/"],
						html: '<img src="https://app.example/_image?href=x">',
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			}),
		).toEqual([]);
	});

	it("checks recursive 404 scope aliases without matching every on-demand route", () => {
		const count = 3_000;
		const clientDirectory = new URL("file:///build/client/");
		const notFound = {
			type: "page",
			origin: "project",
			pattern: "/docs/[scope]/404",
			isPrerendered: true,
			patternRegex: /^\/docs\/([^/]+?)\/404\/?$/,
		} as unknown as IntegrationResolvedRoute;
		const onDemand = Array.from(
			{ length: count },
			(_, index) =>
				({
					type: "endpoint",
					origin: "project",
					pattern: `/api/r${index}/[id]`,
					isPrerendered: false,
					patternRegex: new RegExp(
						`^\\/api\\/r${index}\\/([^/]+?)\\/?$`,
					),
				}) as unknown as IntegrationResolvedRoute,
		);
		const files = Array.from(
			{ length: count },
			(_, index) => `docs/s${index}/404/index.html`,
		);
		const documents = clientDocuments({
			base: "/",
			clientDirectory,
			clientFiles: files,
			clientHtml: new Map(
				files.map((file) => [file, "<p>Missing</p>"]),
			),
			pages: files.map((_, index) => ({
				pathname: `docs/s${index}/404/`,
			})),
			resolvedRoutes: [notFound, ...onDemand],
			emittedAssets: new Map([
				[
					notFound.pattern,
					files.map((file) => new URL(file, clientDirectory)),
				],
			]),
			hasFunction: true,
			trailingSlash: "ignore",
			buildFormat: "directory",
			recursive404: true,
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(documents[0]?.urls).toEqual([
			"/docs/s0/404/",
			"/docs/s0/404",
			"/docs/s0",
			"/docs/s0/",
		]);
	}, 5_000);
});

describe("full review 6103364945 regressions", () => {
	const imageRoute = {
		type: "endpoint",
		origin: "internal",
		pattern: "/_image",
		isPrerendered: false,
	} as IntegrationResolvedRoute;

	it("gives an Astro parameter name such as $id a Gateway-safe capture name", () => {
		const template = templateFor("/page", "/api/[$id]", 1, 0);
		expect(
			template.paths["/api/{_id}"]?.[
				"x-yc-apigateway-any-method"
			]?.parameters,
		).toEqual([
			{
				name: "_id",
				in: "path",
				required: true,
				schema: { type: "string" },
			},
		]);
	});

	it.each([
		{
			name: "an image request in an iframe srcdoc",
			html: `<iframe srcdoc="&lt;img src='/_image?href=x'&gt;"></iframe>`,
			required: true,
		},
		{
			name: "a srcdoc reference resolved against the parent's CDN base",
			html: `<base href="https://cdn.example/"><iframe srcdoc="&lt;img src='_image?href=x'&gt;"></iframe>`,
			required: false,
		},
	])("reads $name", ({ html, required }) => {
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [imageRoute],
				clientDocuments: [{ urls: ["/"], html }],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			}),
		).toEqual(required ? [imageRoute] : []);
	});

	it("leaves a recursive 404 scope URL to an on-demand route whose literal Astro escapes", () => {
		const clientDirectory = new URL("file:///build/client/");
		const notFound = {
			type: "page",
			origin: "project",
			pattern: "/[scope]/404",
			isPrerendered: true,
			patternRegex: /^\/([^/]+?)\/404\/?$/,
		} as unknown as IntegrationResolvedRoute;
		// Astro's regex for an injected `/a#b` route matches the escaped `%23`.
		const injected = {
			type: "page",
			origin: "external",
			pattern: "/a#b",
			isPrerendered: false,
			patternRegex: /^\/a%23b\/?$/,
		} as unknown as IntegrationResolvedRoute;
		const file = "a%23b/404/index.html";
		const documents = clientDocuments({
			base: "/docs",
			clientDirectory,
			clientFiles: [file],
			clientHtml: new Map([[file, "<p>Missing</p>"]]),
			pages: [{ pathname: "a%23b/404/" }],
			resolvedRoutes: [notFound, injected],
			emittedAssets: new Map([
				// Astro reports the emitted file URL with its `%` escaped.
				[
					notFound.pattern,
					[pathToFileURL(`/build/client/${file}`)],
				],
			]),
			hasFunction: true,
			trailingSlash: "ignore",
			buildFormat: "directory",
			recursive404: true,
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		// The scope's own URLs belong to the injected route, not the 404 page.
		expect(documents[0]?.urls).toEqual([
			"/docs/a%23b/404/",
			"/docs/a%23b/404",
		]);
	});

	it("resolves a srcdoc document's own base against the parent's base", () => {
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [imageRoute],
				clientDocuments: [
					{
						urls: ["/docs/nested/page"],
						// The browser resolves `../` against `/assets/`, so the image is `/_image`.
						html: `<base href="/assets/"><iframe srcdoc="&lt;base href='../'&gt;&lt;img src='_image?href=x'&gt;"></iframe>`,
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			}),
		).toEqual([imageRoute]);
	});

	it.each([
		{
			parent: ".",
			child: "/",
			src: "_image?href=x",
			required: true,
		},
		{
			parent: "https:assets/",
			child: "icons/",
			src: "../../../_image?href=x",
			required: true,
		},
		{
			parent: "/assets/",
			child: "//cdn.example/images/",
			src: "../_image?href=x",
			required: false,
		},
		{
			parent: "assets/",
			child: "../api:v1/",
			src: "../../_image?href=x",
			required: true,
		},
	])(
		"resolves srcdoc base $child after parent base $parent as a browser does",
		({ parent, child, src, required }) => {
			expect(
				requiredOnDemandRoutes({
					base: "/",
					resolvedRoutes: [imageRoute],
					clientDocuments: [
						{
							urls: ["/docs/page"],
							html: `<base href="${parent}"><iframe srcdoc="&lt;base href='${child}'&gt;&lt;img src='${src}'&gt;"></iframe>`,
						},
					],
					hasServerIslands: false,
					hasRuntimeImages: false,
					imageEndpoint: "/_image",
				}),
			).toEqual(required ? [imageRoute] : []);
		},
	);

	it("counts a `..` hidden by tabs when bounding recursive 404 fallback depths", () => {
		const route = {
			...imageRoute,
			pattern: "/docs/_image",
		} as IntegrationResolvedRoute;
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [route],
				clientDocuments: [
					{
						urls: ["/docs/404/", "/docs/404"],
						html: `<img src="${".\t./".repeat(4)}_image?href=x">`,
						fallbackScope: "/docs",
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/docs/_image",
			}),
		).toEqual([route]);
	});

	it("counts the climbs of same-scheme relative references and bases", () => {
		const route = {
			...imageRoute,
			pattern: "/docs/_image",
		} as IntegrationResolvedRoute;
		// From `/docs/a/b/c/page`, the chain resolves to `/docs/_image`.
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [route],
				clientDocuments: [
					{
						urls: ["/docs/404/", "/docs/404"],
						html: `<base href="https:../"><iframe srcdoc="&lt;base href='https:../'&gt;&lt;img src='https:../_image?href=x'&gt;"></iframe>`,
						fallbackScope: "/docs",
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/docs/_image",
			}),
		).toEqual([route]);
	});

	it("parses a srcdoc document with scripting enabled when only it has noscript", () => {
		// With scripting enabled the noscript base is text, so the image is local.
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [imageRoute],
				clientDocuments: [
					{
						urls: ["/"],
						html: `<iframe srcdoc="&lt;noscript&gt;&lt;base href='https://cdn.example/'&gt;&lt;/noscript&gt;&lt;img src='_image?href=x'&gt;"></iframe>`,
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			}),
		).toEqual([imageRoute]);
	});

	it.each([
		{ sandbox: "sandbox", required: true },
		{ sandbox: 'sandbox="allow-scripts"', required: false },
	])(
		"parses a srcdoc with scripting disabled in a frame with $sandbox",
		({ sandbox, required }) => {
			// With the page's scripting enabled, its noscript CDN base is text; a
			// sandbox without allow-scripts parses the frame's noscript as markup.
			expect(
				requiredOnDemandRoutes({
					base: "/",
					resolvedRoutes: [imageRoute],
					clientDocuments: [
						{
							urls: ["/"],
							html: `<noscript><base href="https://cdn.example/"></noscript><iframe ${sandbox} srcdoc="&lt;noscript&gt;&lt;img src='/_image?href=x'&gt;&lt;/noscript&gt;"></iframe>`,
						},
					],
					hasServerIslands: false,
					hasRuntimeImages: false,
					imageEndpoint: "/_image",
				}),
			).toEqual(required ? [imageRoute] : []);
		},
	);

	it("bounds recursive 404 fallback depths by upward navigation only", () => {
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [imageRoute],
				clientDocuments: [
					{
						urls: ["/docs/404/", "/docs/404"],
						html: `<img src="${"./".repeat(30_000)}logo.png">`,
						fallbackScope: "/docs",
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			}),
		).toEqual([]);
	}, 5_000);
});

describe("full review 6103760585 regressions", () => {
	const imageRoute = {
		type: "endpoint",
		origin: "internal",
		pattern: "/_image",
		isPrerendered: false,
	} as IntegrationResolvedRoute;
	const clientId = "client:primary" as Extract<
		RoutePlan["routes"][number],
		{ kind: "prerendered" }
	>["paths"][number]["artifactId"];
	const functionId = "function:shared" as Extract<
		RoutePlan["routes"][number],
		{ kind: "on-demand" }
	>["artifactId"];

	it("gives an internal image endpoint with an extension the configured slash policy", () => {
		const page = {
			url: "/media/resize.png/",
			objectKey: "media/resize.png/index.html",
			artifactId: clientId,
		};
		const manifest = defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: {
				prerendered: [{ kind: "page", ...page }],
				onDemand: [
					{
						kind: "endpoint",
						pattern: "/media/resize.png",
						artifactId: "function:shared",
					},
				],
				notFound: [],
			},
		});
		// Astro 7.1.6 registers `/media/resize.png` under "always" as `^\/media\/resize\.png\/$`.
		const template = generateApiGatewaySpecificationTemplate(
			manifest,
			{
				base: "/",
				trailingSlash: "always",
				routes: [
					{
						kind: "on-demand",
						routeKind: "endpoint",
						pattern: "/media/resize.png",
						priority: 0,
						patternRegex: "^\\/media\\/resize\\.png\\/$",
						origin: "internal",
						artifactId: functionId,
					},
					{
						kind: "prerendered",
						routeKind: "page",
						pattern: "/[...slug]",
						priority: 1,
						patternRegex: "^(?:\\/(.*?))?\\/$",
						paths: [page],
					},
				],
			},
		);
		expect(
			template.paths["/media/resize.png/"]?.[
				"x-yc-apigateway-any-method"
			]?.["x-yc-apigateway-integration"],
		).toMatchObject({ type: "cloud_functions" });
	});

	it.each([
		{
			html: '<object type="image/png" data="/_image?href=%2Fphoto.png&amp;w=320"></object>',
			required: true,
		},
		{
			html: '<div data="/_image?href=x"></div>',
			required: false,
		},
	])(
		"reads an object's data URL as a request: $html",
		({ html, required }) => {
			expect(
				requiredOnDemandRoutes({
					base: "/",
					resolvedRoutes: [imageRoute],
					clientDocuments: [{ urls: ["/"], html }],
					hasServerIslands: false,
					hasRuntimeImages: false,
					imageEndpoint: "/_image",
				}),
			).toEqual(required ? [imageRoute] : []);
		},
	);

	it("samples only the depths a long run of `../` can land on", () => {
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [imageRoute],
				clientDocuments: [
					{
						urls: ["/docs/404/", "/docs/404"],
						// A reference that never reaches the endpoint resolves every sample.
						html: `<img src="${"../".repeat(30_000)}logo.png">`,
						fallbackScope: "/docs",
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			}),
		).toEqual([]);
	}, 5_000);

	it("samples the shallow depths a reference reaches after `a/..` pairs cancel", () => {
		const route = {
			...imageRoute,
			pattern: "/media/_image",
		} as IntegrationResolvedRoute;
		// From `/media/a/b/missing` the six pairs cancel and `../../` reaches `/media`.
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [route],
				clientDocuments: [
					{
						urls: ["/404/", "/404"],
						html: `<img src="${"a/../".repeat(6)}../../_image?href=x">`,
						fallbackScope: "/",
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/media/_image",
			}),
		).toEqual([route]);
	});

	it("identifies the image route by the pattern Astro registers for a slashed endpoint", () => {
		const route = {
			...imageRoute,
			pattern: "/media/_image",
		} as IntegrationResolvedRoute;
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [route],
				clientDocuments: [],
				hasServerIslands: false,
				hasRuntimeImages: true,
				imageEndpoint: "/media/_image/",
			}),
		).toEqual([route]);
	});

	it("scans a public 404 file at every URL the Gateway serves it at", () => {
		const notFound = {
			type: "page",
			origin: "project",
			pattern: "/404",
			isPrerendered: true,
			patternRegex: /^\/404\/$/,
		} as unknown as IntegrationResolvedRoute;
		const documents = clientDocuments({
			base: "/",
			clientDirectory: new URL("file:///build/client/"),
			clientFiles: ["404/index.html"],
			clientHtml: new Map([
				["404/index.html", '<img src="_image?href=x">'],
			]),
			pages: [{ pathname: "404/" }],
			resolvedRoutes: [notFound],
			emittedAssets: new Map(),
			hasFunction: true,
			trailingSlash: "always",
			buildFormat: "directory",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		// A Manifest 404 page is served at both spellings; from `/404` the
		// reference requests `/_image`.
		expect(documents[0]?.urls).toEqual(["/404/", "/404"]);
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [imageRoute],
				clientDocuments: documents,
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			}),
		).toEqual([imageRoute]);
	});

	it("serves a public file at a bodyless page's output path", () => {
		const page = {
			type: "page",
			origin: "project",
			pattern: "/empty",
			isPrerendered: true,
			patternRegex: /^\/empty\/$/,
		} as unknown as IntegrationResolvedRoute;
		// Astro lists `/empty/` but reports no generated file for its 204.
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory: new URL("file:///build/client/"),
			clientFiles: ["empty/index.html"],
			clientHtml: new Map(),
			pages: [{ pathname: "empty/" }],
			resolvedRoutes: [page],
			emittedAssets: new Map(),
			hasFunction: false,
			trailingSlash: "always",
			buildFormat: "directory",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(plan.routes[0]).toMatchObject({
			paths: [{ url: "/empty/", objectKey: "empty/index.html" }],
		});
	});

	it("uses Astro's route order for a bodyless page's public file when page patterns overlap", () => {
		const clientDirectory = new URL("file:///build/client/");
		const single = {
			type: "page",
			origin: "project",
			pattern: "/docs/[id]",
			isPrerendered: true,
			patternRegex: /^\/docs\/([^/]+?)\/$/,
		} as unknown as IntegrationResolvedRoute;
		const rest = {
			...single,
			pattern: "/docs/[...tail]",
			patternRegex: /^\/docs(?:\/(.*?))?\/$/,
		};
		// The first route's 204 leaves the public guide in place. The rest
		// route matches that URL too, but only emitted the legacy page.
		const guide = "docs/guide/index.html";
		const legacy = "docs/legacy/page/index.html";
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory,
			clientFiles: [guide, legacy],
			clientHtml: new Map(),
			pages: [
				{ pathname: "docs/guide/" },
				{ pathname: "docs/legacy/page/" },
			],
			resolvedRoutes: [single, rest],
			emittedAssets: new Map([
				[rest.pattern, [new URL(legacy, clientDirectory)]],
			]),
			hasFunction: false,
			trailingSlash: "always",
			buildFormat: "directory",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(
			plan.routes.find(
				({ pattern }) => pattern === single.pattern,
			),
		).toMatchObject({
			paths: [{ url: "/docs/guide/", objectKey: guide }],
		});
		expect(
			plan.routes.find(
				({ pattern }) => pattern === rest.pattern,
			),
		).toMatchObject({
			paths: [{ url: "/docs/legacy/page/", objectKey: legacy }],
		});
	});
});

describe("full review 6103991332 regressions", () => {
	const imageRoute = {
		type: "endpoint",
		origin: "internal",
		pattern: "/_image",
		isPrerendered: false,
	} as IntegrationResolvedRoute;
	const clientId = "client:primary" as Extract<
		RoutePlan["routes"][number],
		{ kind: "prerendered" }
	>["paths"][number]["artifactId"];
	const functionId = "function:shared" as Extract<
		RoutePlan["routes"][number],
		{ kind: "on-demand" }
	>["artifactId"];

	it("keeps an exact 404 scope alias with a file extension that Astro neither matches nor redirects", () => {
		const pages = ["data.xml", "data"].map((name) => ({
			url: `/help/${name}/404/`,
			objectKey: `help/${name}/404/index.html`,
			artifactId: clientId,
		}));
		const manifest = defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true, recursive404: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: {
				prerendered: pages.map((page) => ({
					kind: "page",
					...page,
				})),
				onDemand: [
					{
						kind: "page",
						pattern: "/help/[name]",
						artifactId: "function:shared",
					},
				],
				notFound: pages.map((page) => ({
					scope: page.url.replace(/\/404\/$/, ""),
					...page,
				})),
			},
		});
		const template = generateApiGatewaySpecificationTemplate(
			manifest,
			{
				base: "/",
				trailingSlash: "always",
				routes: [
					{
						kind: "prerendered",
						routeKind: "page",
						pattern: "/help/[name]/404",
						priority: 0,
						patternRegex: "^\\/help\\/([^/]+?)\\/404\\/$",
						paths: pages,
					},
					{
						kind: "on-demand",
						routeKind: "page",
						pattern: "/help/[name]",
						priority: 1,
						patternRegex: "^\\/help\\/([^/]+?)\\/$",
						origin: "project",
						artifactId: functionId,
					},
				],
			},
		);
		// Astro matches only `/help/data.xml/` and does not redirect `/help/data.xml`.
		expect(
			template.paths["/help/data.xml"]?.[
				"x-yc-apigateway-any-method"
			]?.["x-yc-apigateway-integration"],
		).toMatchObject({ object: "help/data.xml/404/index.html" });
		expect(template.paths["/help/data.xml/"]).toBeUndefined();
		// Astro redirects `/help/data` to `/help/data/`, which the page matches.
		expect(template.paths["/help/data"]).toBeUndefined();
		expect(template.paths["/help/data/"]).toBeUndefined();
	});

	it.each([
		{
			html: '<iframe src="/_image?href=x"></iframe>',
			required: true,
		},
		{
			html: '<iframe src="/_image?href=x" srcdoc="&lt;p&gt;Preview&lt;/p&gt;"></iframe>',
			required: false,
		},
		{
			html: '<iframe src="/_image?href=x" srcdoc=""></iframe>',
			required: false,
		},
	])(
		"reads an iframe's src only without srcdoc: $html",
		({ html, required }) => {
			expect(
				requiredOnDemandRoutes({
					base: "/",
					resolvedRoutes: [imageRoute],
					clientDocuments: [{ urls: ["/"], html }],
					hasServerIslands: false,
					hasRuntimeImages: false,
					imageEndpoint: "/_image",
				}),
			).toEqual(required ? [imageRoute] : []);
		},
	);

	it("serves a non-ASCII base only in its canonical spelling, keeping matched 404 scope spellings on the function", () => {
		const page = {
			url: "/caf%C3%A9/help/data/404/",
			objectKey: "caf%C3%A9/help/data/404/index.html",
			artifactId: clientId,
		};
		const manifestFor = (base: string) =>
			defineDeploymentManifest({
				schemaVersion: 1,
				adapter: { version: "0.1.0-beta.0" },
				target: Targets.ObjectStorageCloudFunctionsTarget,
				modifiers: { apiGateway: true, recursive404: true },
				gatewayTemplate: { path: "api-gateway.yaml" },
				base,
				artifacts: {
					client: { id: "client:primary", path: "client" },
					functions: [
						{
							id: "function:shared",
							path: "function",
							runtime: "nodejs22",
							entrypoint: "index.handler",
						},
					],
				},
				routes: {
					prerendered: [{ kind: "page", ...page }],
					onDemand: [
						{
							kind: "page",
							pattern: "/caf%C3%A9/help/[name]",
							artifactId: "function:shared",
						},
					],
					notFound: [{ scope: "/caf%C3%A9/help/data", ...page }],
				},
			});
		// The Manifest, validated before Gateway generation, rejects a raw base.
		expect(() =>
			encodeDeploymentManifest(manifestFor("/café")),
		).toThrow(/base \/café must be a canonical URL path/);
		const manifest = manifestFor("/caf%C3%A9");
		encodeDeploymentManifest(manifest);
		const template = generateApiGatewaySpecificationTemplate(
			manifest,
			{
				base: "/caf%C3%A9",
				trailingSlash: "always",
				routes: [
					{
						kind: "prerendered",
						routeKind: "page",
						pattern: "/caf%C3%A9/help/[name]/404",
						priority: 0,
						patternRegex: "^\\/help\\/([^/]+?)\\/404\\/$",
						paths: [page],
					},
					{
						kind: "on-demand",
						routeKind: "page",
						pattern: "/caf%C3%A9/help/[name]",
						priority: 1,
						patternRegex: "^\\/help\\/([^/]+?)\\/$",
						origin: "project",
						artifactId: functionId,
					},
				],
			},
		);
		// Astro matches `/help/data/` and redirects `/help/data` below the base.
		expect(
			template.paths["/caf%C3%A9/help/data"],
		).toBeUndefined();
		expect(
			template.paths["/caf%C3%A9/help/data/"],
		).toBeUndefined();
	});

	it("plans an on-demand route with a decomposed literal at the NFC spelling Astro matches", () => {
		const page = {
			type: "page",
			origin: "project",
			pattern: "/café/[id]",
			isPrerendered: false,
			patternRegex: /^\/café\/([^/]+?)\/?$/,
		} as unknown as IntegrationResolvedRoute;
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory: new URL("file:///build/client/"),
			clientFiles: [],
			clientHtml: new Map(),
			pages: [],
			resolvedRoutes: [page],
			emittedAssets: new Map(),
			hasFunction: true,
			trailingSlash: "ignore",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(manifestRoutes(plan).onDemand).toMatchObject([
			{ pattern: "/caf%C3%A9/[id]" },
		]);
	});

	it("plans many on-demand routes without searching the route list per route", () => {
		const count = 60_000;
		const routes = Array.from(
			{ length: count },
			(_, index) =>
				({
					type: "endpoint",
					origin: "project",
					pattern: `/api/r${index}`,
					isPrerendered: false,
					patternRegex: new RegExp(`^\\/api\\/r${index}\\/?$`),
				}) as unknown as IntegrationResolvedRoute,
		);
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory: new URL("file:///build/client/"),
			clientFiles: [],
			clientHtml: new Map(),
			pages: [],
			resolvedRoutes: routes,
			emittedAssets: new Map(),
			hasFunction: true,
			trailingSlash: "ignore",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(plan.routes).toHaveLength(count);
		expect(
			plan.routes.find(
				(route) => route.pattern === "/api/r59999",
			),
		).toMatchObject({ priority: count - 1 });
	}, 5_000);
});

describe("full review 6104213043 regressions", () => {
	const imageRoute = {
		type: "endpoint",
		origin: "internal",
		pattern: "/_image",
		isPrerendered: false,
	} as IntegrationResolvedRoute;

	it("reports a page's missing reported file instead of serving a public file at the other path", () => {
		const clientDirectory = new URL("file:///build/client/");
		const slug = {
			type: "page",
			origin: "project",
			pattern: "/[...slug]",
			entrypoint: "src/pages/[...slug].astro",
			isPrerendered: true,
			patternRegex: /^.*$/,
		} as unknown as IntegrationResolvedRoute;
		expect(() =>
			reconcileRoutes({
				base: "/",
				clientDirectory,
				// Only a public `guide/index.html`; the reported `guide.html` is missing.
				clientFiles: ["guide/index.html"],
				clientHtml: new Map(),
				pages: [{ pathname: "guide/" }],
				resolvedRoutes: [slug],
				emittedAssets: new Map([
					[
						slug.pattern,
						[new URL("guide.html", clientDirectory)],
					],
				]),
				hasFunction: false,
				trailingSlash: "always",
				buildFormat: "preserve",
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			}),
		).toThrow(/Could not match the Prerendered Route \/guide\//);
	});

	it("does not give a page another route's file when the build format is unknown", () => {
		const clientDirectory = new URL("file:///build/client/");
		const guide = {
			type: "page",
			origin: "project",
			pattern: "/guide",
			isPrerendered: true,
			patternRegex: /^\/guide\/?$/,
		} as unknown as IntegrationResolvedRoute;
		const guideIndex = {
			type: "page",
			origin: "project",
			pattern: "/guide/index",
			isPrerendered: true,
			patternRegex: /^\/guide\/index\/?$/,
		} as unknown as IntegrationResolvedRoute;
		// `/guide` is bodyless; a public `guide.html` sits at its output path.
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory,
			clientFiles: ["guide.html", "guide/index.html"],
			clientHtml: new Map(),
			pages: [
				{ pathname: "guide" },
				{ pathname: "guide/index" },
			],
			resolvedRoutes: [guide, guideIndex],
			emittedAssets: new Map([
				[
					guideIndex.pattern,
					[new URL("guide/index.html", clientDirectory)],
				],
			]),
			hasFunction: false,
			trailingSlash: "ignore",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(
			plan.routes.flatMap((route) =>
				route.kind === "prerendered"
					? route.paths.map(({ url, objectKey }) => [
							url,
							objectKey,
						])
					: [],
			),
		).toEqual([
			["/guide", "guide.html"],
			["/guide/index", "guide/index.html"],
		]);
	});

	it("matches a decomposed page path against Astro's NFC regex when the build format is unknown", () => {
		const clientDirectory = new URL("file:///build/client/");
		const page = {
			type: "page",
			origin: "project",
			pattern: "/cafe\u0301",
			isPrerendered: true,
			patternRegex: /^\/café\/?$/,
		} as unknown as IntegrationResolvedRoute;
		const file = "cafe\u0301/index.html";
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory,
			clientFiles: [file],
			clientHtml: new Map(),
			pages: [{ pathname: "cafe\u0301/" }],
			resolvedRoutes: [page],
			emittedAssets: new Map([
				[page.pattern, [pathToFileURL(`/build/client/${file}`)]],
			]),
			hasFunction: false,
			trailingSlash: "ignore",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(plan.routes[0]).toMatchObject({
			paths: [{ objectKey: file }],
		});
	});

	it("keeps a page whose parameter value starts with a combining mark when the build format is unknown", () => {
		const clientDirectory = new URL("file:///build/client/");
		const page = {
			type: "page",
			origin: "project",
			pattern: "/e[id]",
			isPrerendered: true,
			patternRegex: /^\/e([^/]+?)\/?$/,
		} as unknown as IntegrationResolvedRoute;
		const file = "e\u0301/index.html";
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory,
			clientFiles: [file],
			clientHtml: new Map(),
			pages: [{ pathname: "e\u0301/" }],
			resolvedRoutes: [page],
			emittedAssets: new Map([
				[page.pattern, [pathToFileURL(`/build/client/${file}`)]],
			]),
			hasFunction: false,
			trailingSlash: "ignore",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(plan.routes[0]).toMatchObject({
			paths: [{ objectKey: file }],
		});
	});

	it("gives a public file the route that accepts Astro's own spelling of its URL", () => {
		const composed = {
			type: "page",
			origin: "project",
			pattern: "/é",
			isPrerendered: true,
			patternRegex: /^\/é\/?$/,
		} as unknown as IntegrationResolvedRoute;
		const dynamic = {
			type: "page",
			origin: "project",
			pattern: "/e[id]",
			isPrerendered: true,
			patternRegex: /^\/e([^/]+?)\/?$/,
		} as unknown as IntegrationResolvedRoute;
		// `/e[id]` with id "\u0301" lists `e\u0301/`; it is bodyless and a public
		// file sits at its output path.
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory: new URL("file:///build/client/"),
			clientFiles: ["e\u0301/index.html"],
			clientHtml: new Map(),
			pages: [{ pathname: "e\u0301/" }],
			resolvedRoutes: [composed, dynamic],
			emittedAssets: new Map(),
			hasFunction: false,
			trailingSlash: "ignore",
			buildFormat: "directory",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(plan.routes[0]).toMatchObject({
			pattern: "/e[id]",
			paths: [{ objectKey: "e\u0301/index.html" }],
		});
	});

	it("matches the path Astro generates for a dynamic route below a decomposed literal", () => {
		const clientDirectory = new URL("file:///build/client/");
		// Astro 7.1.6 `getRouteGenerator` normalizes each static part and each
		// parameter value on its own, so `/cafe\u0301/e[id]` with id "\u0301"
		// lists `café/e\u0301/`, which its NFC regex accepts as spelled.
		const page = {
			type: "page",
			origin: "project",
			pattern: "/cafe\u0301/e[id]",
			isPrerendered: true,
			patternRegex: /^\/café\/e([^/]+?)\/?$/,
		} as unknown as IntegrationResolvedRoute;
		const file = "café/e\u0301/index.html";
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory,
			clientFiles: [file],
			clientHtml: new Map(),
			pages: [{ pathname: "café/e\u0301/" }],
			resolvedRoutes: [page],
			emittedAssets: new Map([
				[page.pattern, [pathToFileURL(`/build/client/${file}`)]],
			]),
			hasFunction: false,
			trailingSlash: "ignore",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		expect(plan.routes[0]).toMatchObject({
			paths: [{ objectKey: file }],
		});
	});

	it.each([
		{
			pattern: "/rate%AB[id]",
			regex: /^\/rate%AB([^/]+?)\/?$/,
			planned: "/rate%25AB[id]",
		},
		// Astro reads `%5B` in a route file name as an escaped literal bracket.
		{
			pattern: "/rate%5B[id]",
			regex: /^\/rate\[([^/]+?)\/?$/,
			planned: "/rate%5B[id]",
		},
	])(
		"encodes the literal text of the mixed on-demand segment $pattern",
		({ pattern, regex, planned }) => {
			const page = {
				type: "page",
				origin: "project",
				pattern,
				isPrerendered: false,
				patternRegex: regex,
			} as unknown as IntegrationResolvedRoute;
			const plan = reconcileRoutes({
				base: "/",
				clientDirectory: new URL("file:///build/client/"),
				clientFiles: [],
				clientHtml: new Map(),
				pages: [],
				resolvedRoutes: [page],
				emittedAssets: new Map(),
				hasFunction: true,
				trailingSlash: "ignore",
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			});
			expect(manifestRoutes(plan).onDemand).toMatchObject([
				{ pattern: planned },
			]);
		},
	);

	it("bounds recursive 404 samples by the net climb when `a/..` pairs cancel", () => {
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [imageRoute],
				clientDocuments: [
					{
						urls: ["/docs/404/", "/docs/404"],
						html: `<img src="${"a/../".repeat(30_000)}logo.png">`,
						fallbackScope: "/docs",
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			}),
		).toEqual([]);
	}, 5_000);

	it("checks an image endpoint configured below /_server-islands/ as the image route", () => {
		const route = {
			...imageRoute,
			pattern: "/_server-islands/media/resize",
		} as IntegrationResolvedRoute;
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [route],
				clientDocuments: [
					{
						urls: ["/"],
						html: '<img src="/_server-islands/media/resize?href=x">',
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_server-islands/media/resize",
			}),
		).toEqual([route]);
	});

	it("plans an on-demand route with a literal percent sign at its encoded pattern", () => {
		const page = {
			type: "page",
			origin: "project",
			pattern: "/rate%AB",
			isPrerendered: false,
			patternRegex: /^\/rate%AB\/?$/,
		} as unknown as IntegrationResolvedRoute;
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory: new URL("file:///build/client/"),
			clientFiles: [],
			clientHtml: new Map(),
			pages: [],
			resolvedRoutes: [page],
			emittedAssets: new Map(),
			hasFunction: true,
			trailingSlash: "ignore",
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		const routes = manifestRoutes(plan);
		expect(routes.onDemand).toMatchObject([
			{ pattern: "/rate%25AB" },
		]);
		expect(() =>
			encodeDeploymentManifest(
				defineDeploymentManifest({
					schemaVersion: 1,
					adapter: { version: "0.1.0-beta.0" },
					target: Targets.ObjectStorageCloudFunctionsTarget,
					modifiers: { apiGateway: true },
					gatewayTemplate: { path: "api-gateway.yaml" },
					base: "/",
					artifacts: {
						client: { id: "client:primary", path: "client" },
						functions: [
							{
								id: "function:shared",
								path: "function",
								runtime: "nodejs22",
								entrypoint: "index.handler",
							},
						],
					},
					routes,
				}),
			),
		).not.toThrow();
	});
});

describe("full review 6104684587 regressions", () => {
	const imageRoute = {
		type: "endpoint",
		origin: "internal",
		pattern: "/_image",
		isPrerendered: false,
	} as IntegrationResolvedRoute;
	const islandRoute = {
		type: "page",
		origin: "internal",
		pattern: "/_server-islands/[name]",
		isPrerendered: false,
	} as IntegrationResolvedRoute;

	it.each([
		{
			html: '<script type="text/plain">fetch("/_server-islands/Card")</script>',
			required: false,
		},
		{
			html: '<script type="module">fetch("/_server-islands/Card")</script>',
			required: true,
		},
	])(
		"reads island requests only from executable scripts: $html",
		({ html, required }) => {
			expect(
				requiredOnDemandRoutes({
					base: "/",
					resolvedRoutes: [islandRoute],
					clientDocuments: [{ urls: ["/"], html }],
					hasServerIslands: false,
					hasRuntimeImages: false,
					imageEndpoint: "/_image",
				}),
			).toEqual(required ? [islandRoute] : []);
		},
	);

	it("samples the registered image path when scanning a recursive 404 document", () => {
		// `/media/resize.ts` registers `/media/resize`, which also answers with a slash.
		const route = {
			...imageRoute,
			pattern: "/media/resize",
			patternRegex: /^\/media\/resize\/?$/,
		} as IntegrationResolvedRoute;
		expect(
			requiredOnDemandRoutes({
				base: "/docs",
				resolvedRoutes: [route],
				clientDocuments: [
					{
						urls: ["/docs/404/", "/docs/404"],
						html: '<img src=".?href=x">',
						fallbackScope: "/docs",
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/media/resize.ts",
			}),
		).toEqual([route]);
	});

	it("selects the image endpoint registered with an integration's page extension", () => {
		// With `.foo` as a page extension, `/media/resize.foo` registers `/media/resize`.
		const route = {
			...imageRoute,
			pattern: "/media/resize",
		} as IntegrationResolvedRoute;
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [route],
				clientDocuments: [],
				hasServerIslands: false,
				hasRuntimeImages: true,
				imageEndpoint: "/media/resize.foo",
			}),
		).toEqual([route]);
	});

	it("keeps Astro's internal 404 page out of the image endpoint check", () => {
		const notFound = {
			type: "page",
			origin: "internal",
			pattern: "/404",
			isPrerendered: false,
		} as IntegrationResolvedRoute;
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [notFound],
				clientDocuments: [],
				hasServerIslands: false,
				hasRuntimeImages: true,
				imageEndpoint: "/_image",
			}),
		).toEqual([]);
	});
});

describe("full review 6104919133 regressions", () => {
	const islandRoute = {
		type: "page",
		origin: "internal",
		pattern: "/_server-islands/[name]",
		isPrerendered: false,
	} as IntegrationResolvedRoute;

	it("does not read island requests from the text of a script with src", () => {
		expect(
			requiredOnDemandRoutes({
				base: "/",
				resolvedRoutes: [islandRoute],
				clientDocuments: [
					{
						urls: ["/"],
						html: '<script type="module" src="/app.js">fetch("/_server-islands/Card")</script>',
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			}),
		).toEqual([]);
	});

	it("samples the island directory for a recursive 404 document's island preload", () => {
		// Served at `/docs/_server-islands/group/missing`, `../Card` reaches an island.
		expect(
			requiredOnDemandRoutes({
				base: "/docs",
				resolvedRoutes: [islandRoute],
				clientDocuments: [
					{
						urls: ["/docs/404/", "/docs/404"],
						html: '<link rel="preload" as="fetch" href="../Card">',
						fallbackScope: "/docs",
					},
				],
				hasServerIslands: false,
				hasRuntimeImages: false,
				imageEndpoint: "/_image",
			}),
		).toEqual([islandRoute]);
	});
});

describe("full review 6104919133 design decisions", () => {
	it("lets an on-demand catch-all keep every URL below it, ahead of a nested recursive 404 scope", () => {
		const clientDirectory = new URL("file:///build/client/");
		const notFoundFile = "blog/news/404/index.html";
		const notFound = {
			type: "page",
			origin: "project",
			pattern: "/blog/news/404",
			patternRegex: /^\/blog\/news\/404\/$/,
			isPrerendered: true,
		} as unknown as IntegrationResolvedRoute;
		const plan = reconcileRoutes({
			base: "/",
			clientDirectory,
			clientFiles: [notFoundFile],
			clientHtml: new Map(),
			pages: [{ pathname: "blog/news/404/" }],
			resolvedRoutes: [
				notFound,
				{
					...notFound,
					pattern: "/blog/[x]/[...t]",
					patternRegex: /^\/blog\/([^/]+?)(?:\/(.*?))?\/$/,
					isPrerendered: false,
				},
				{
					...notFound,
					pattern: "/blog/[...slug]",
					patternRegex: /^\/blog(?:\/(.*?))?\/$/,
					isPrerendered: false,
				},
			],
			emittedAssets: new Map([
				[
					notFound.pattern,
					[new URL(notFoundFile, clientDirectory)],
				],
			]),
			hasFunction: true,
			trailingSlash: "always",
			buildFormat: "directory",
			recursive404: true,
			hasServerIslands: false,
			hasRuntimeImages: false,
			imageEndpoint: "/_image",
		});
		const manifest = defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true, recursive404: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: manifestRoutes(plan, true),
		});
		encodeDeploymentManifest(manifest);
		expect(
			manifest.routes.onDemand.map(
				({ artifactId }) => artifactId,
			),
		).toEqual(["function:shared", "function:shared"]);
		const template = generateApiGatewaySpecificationTemplate(
			manifest,
			plan,
		);
		// The Gateway cannot tell which URLs the function serves, so the catch-all
		// keeps its whole subtree, `/blog/news/missing.xml` included: Astro answers
		// it with its own 404 (it neither matches it nor redirects an extension
		// path under "always"). Yandex ranks greedy paths by length, so the padded
		// function path outranks the nested fallback.
		const paths = Object.keys(template.paths);
		const fallback = paths.find((path) =>
			path.startsWith("/blog/news/{"),
		);
		const catchAll = paths.filter(
			(path) =>
				path.startsWith("/blog/{slug") ||
				path.startsWith("/blog/{x}/{t"),
		);
		expect(fallback).toBeDefined();
		expect(catchAll).toHaveLength(4);
		for (const path of catchAll)
			expect(path.length).toBe(fallback!.length + 1);
		const integrations = catchAll.map(
			(path) =>
				template.paths[path]?.["x-yc-apigateway-any-method"]?.[
					"x-yc-apigateway-integration"
				],
		);
		expect(integrations[0]).toMatchObject({
			type: "cloud_functions",
		});
		for (const integration of integrations)
			expect(integration).toEqual(integrations[0]);
	});
});

describe("full review 6107900565 regressions", () => {
	const islandRoute = {
		type: "page",
		origin: "internal",
		pattern: "/_server-islands/[name]",
		isPrerendered: false,
	} as IntegrationResolvedRoute;

	it.each([
		{ sandbox: "sandbox", required: false },
		{ sandbox: 'sandbox="allow-scripts"', required: true },
	])(
		"reads island fetch calls in a srcdoc frame only where scripts run: $sandbox",
		({ sandbox, required }) => {
			expect(
				requiredOnDemandRoutes({
					base: "/",
					resolvedRoutes: [islandRoute],
					clientDocuments: [
						{
							urls: ["/"],
							html: `<iframe ${sandbox} srcdoc="&lt;script type='module'&gt;fetch(&quot;/_server-islands/Card&quot;)&lt;/script&gt;"></iframe>`,
						},
					],
					hasServerIslands: false,
					hasRuntimeImages: false,
					imageEndpoint: "/_image",
				}),
			).toEqual(required ? [islandRoute] : []);
		},
	);
});

describe("full review 6108469633 regressions", () => {
	const imageRoute = {
		type: "endpoint",
		origin: "internal",
		pattern: "/_image",
		isPrerendered: false,
	} as IntegrationResolvedRoute;
	const islandRoute = {
		type: "page",
		origin: "internal",
		pattern: "/_server-islands/[name]",
		isPrerendered: false,
	} as IntegrationResolvedRoute;
	const clientId = "client:primary" as Extract<
		RoutePlan["routes"][number],
		{ kind: "prerendered" }
	>["paths"][number]["artifactId"];
	const functionId = "function:shared" as Extract<
		RoutePlan["routes"][number],
		{ kind: "on-demand" }
	>["artifactId"];
	const generate = (
		count: number,
		pageUrl: (index: number) => string,
		pattern: (index: number) => string,
		storedPriority: number,
	) => {
		const pages = Array.from({ length: count }, (_, index) => ({
			url: pageUrl(index),
			objectKey: `${pageUrl(index).slice(1)}/index.html`,
			artifactId: clientId,
		}));
		const patterns = Array.from({ length: count }, (_, index) =>
			pattern(index),
		);
		const manifest = defineDeploymentManifest({
			schemaVersion: 1,
			adapter: { version: "0.1.0-beta.0" },
			target: Targets.ObjectStorageCloudFunctionsTarget,
			modifiers: { apiGateway: true },
			gatewayTemplate: { path: "api-gateway.yaml" },
			base: "/",
			artifacts: {
				client: { id: "client:primary", path: "client" },
				functions: [
					{
						id: "function:shared",
						path: "function",
						runtime: "nodejs22",
						entrypoint: "index.handler",
					},
				],
			},
			routes: {
				prerendered: pages.map((page) => ({
					kind: "page",
					...page,
				})),
				onDemand: patterns.map((value) => ({
					kind: "endpoint",
					pattern: value,
					artifactId: "function:shared",
				})),
				notFound: [],
			},
		});
		return generateApiGatewaySpecificationTemplate(manifest, {
			base: "/",
			trailingSlash: "ignore",
			routes: [
				{
					kind: "prerendered",
					routeKind: "page",
					pattern: "/posts/[id]/[part]",
					priority: storedPriority,
					patternRegex: "^.*$",
					paths: pages,
				},
				...patterns.map((value, index) => ({
					kind: "on-demand" as const,
					routeKind: "endpoint" as const,
					pattern: value,
					priority: count + index,
					patternRegex: "^.*$",
					origin: "project" as const,
					artifactId: functionId,
				})),
			],
		});
	};

	it("does not compare routes whose literals differ after a parameter", () => {
		const count = 4_000;
		const run = () => {
			try {
				generate(
					count,
					(index) => `/posts/p${index}/summary`,
					(index) => `/posts/[id]/section${index}`,
					0,
				);
			} catch (error) {
				if (!/exceeding the 3.5 MB limit/.test(String(error)))
					throw error;
			}
		};
		expect(run).not.toThrow();
	}, 5_000);

	it("still finds an overlap whose literals match after a parameter", () => {
		// Astro ranks the on-demand route first, which the Gateway cannot keep.
		const manifestRun = () => {
			const pages = [
				{
					url: "/posts/p0/section0",
					objectKey: "posts/p0/section0/index.html",
					artifactId: clientId,
				},
			];
			const manifest = defineDeploymentManifest({
				schemaVersion: 1,
				adapter: { version: "0.1.0-beta.0" },
				target: Targets.ObjectStorageCloudFunctionsTarget,
				modifiers: { apiGateway: true },
				gatewayTemplate: { path: "api-gateway.yaml" },
				base: "/",
				artifacts: {
					client: { id: "client:primary", path: "client" },
					functions: [
						{
							id: "function:shared",
							path: "function",
							runtime: "nodejs22",
							entrypoint: "index.handler",
						},
					],
				},
				routes: {
					prerendered: pages.map((page) => ({
						kind: "page",
						...page,
					})),
					onDemand: [
						{
							kind: "endpoint",
							pattern: "/posts/[id]/section0",
							artifactId: "function:shared",
						},
					],
					notFound: [],
				},
			});
			generateApiGatewaySpecificationTemplate(manifest, {
				base: "/",
				trailingSlash: "ignore",
				routes: [
					{
						kind: "prerendered",
						routeKind: "page",
						pattern: "/posts/[id]/[part]",
						priority: 1,
						patternRegex: "^.*$",
						paths: pages,
					},
					{
						kind: "on-demand",
						routeKind: "endpoint",
						pattern: "/posts/[id]/section0",
						priority: 0,
						patternRegex: "^.*$",
						origin: "project",
						artifactId: functionId,
					},
				],
			});
		};
		expect(manifestRun).toThrow(
			/cannot preserve Astro route priority/,
		);
	});

	it.each([
		{
			html: '<svg><rect mask="url(/_image?href=%2Fmask.png&amp;w=320)"/></svg>',
			required: true,
		},
		{
			html: '<div mask="url(/_image?href=x)"></div>',
			required: false,
		},
	])(
		"reads an SVG mask URL as an image request: $html",
		({ html, required }) => {
			expect(
				requiredOnDemandRoutes({
					base: "/",
					resolvedRoutes: [imageRoute],
					clientDocuments: [{ urls: ["/"], html }],
					hasServerIslands: false,
					hasRuntimeImages: false,
					imageEndpoint: "/_image",
				}),
			).toEqual(required ? [imageRoute] : []);
		},
	);

	it.each([
		{ href: "/_server-islands/media/Card", required: false },
		{ href: "/_server-islands/Card", required: true },
	])(
		"matches island preloads against the registered route: $href",
		({ href, required }) => {
			expect(
				requiredOnDemandRoutes({
					base: "/",
					resolvedRoutes: [islandRoute],
					clientDocuments: [
						{
							urls: ["/"],
							html: `<link rel="preload" as="fetch" href="${href}">`,
						},
					],
					hasServerIslands: false,
					hasRuntimeImages: false,
					imageEndpoint: "/_image",
				}),
			).toEqual(required ? [islandRoute] : []);
		},
	);
});
