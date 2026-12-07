import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import sharp from "sharp";
import { expect, it } from "vitest";

import type {
	YandexCloudHttpEvent,
	YandexCloudInvocationContext,
	YandexCloudHttpResult,
} from "@astro-yandex-cloud/function-runtime-bridge";
import type { EncodedDeploymentManifestV1 } from "../../packages/adapter/src/mandatory/DeploymentManifest/Schema.ts";

const fixtures = resolve(import.meta.dirname, "../fixtures");
const runCommand = promisify(execFile);
const context: YandexCloudInvocationContext = {
	functionFolderId: "image-folder",
	functionName: "image-function",
	functionVersion: "image-version",
	memoryLimitInMB: "128",
	requestId: "image-request",
	getPayload: () => undefined,
	getRemainingTimeInMillis: () => 30_000,
};

/** Invokes actual public request URLs through the Gateway event contract. */
function event(url: URL): YandexCloudHttpEvent {
	return {
		httpMethod: "GET",
		url: url.pathname,
		path: url.pathname,
		queryStringParameters: Object.fromEntries(url.searchParams),
		headers: { host: url.host },
	};
}

/** Installs a generated Function outside its application dependency tree. */
async function handler(
	output: string,
	manifest: EncodedDeploymentManifestV1,
	pattern: string,
	temporary: string[],
) {
	const route = manifest.routes.onDemand.find(
		(route) => route.pattern === pattern,
	);
	expect(route, pattern).toBeDefined();
	const artifact = manifest.artifacts.functions.find(
		(artifact) => artifact.id === route!.artifactId,
	)!;
	const isolated = await mkdtemp(
		join(tmpdir(), "yandex-image-function-"),
	);
	temporary.push(isolated);
	await cp(join(output, artifact.path), isolated, {
		recursive: true,
	});
	await runCommand("npm", ["ci", "--no-audit", "--no-fund"], {
		cwd: isolated,
		env: { ...process.env, SHARP_IGNORE_GLOBAL_LIBVIPS: "1" },
	});
	return {
		async handler(
			event: YandexCloudHttpEvent,
			context: YandexCloudInvocationContext,
		): Promise<YandexCloudHttpResult> {
			// Astro caches image services globally. A deployed Function starts outside
			// the build process and outside every other independently installed Function.
			const { stdout, stderr } = await runCommand(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					`import { pathToFileURL } from "node:url";
const { handler } = await import(pathToFileURL(process.argv[1]).href);
const context = { ...JSON.parse(process.argv[3]), getPayload: () => undefined, getRemainingTimeInMillis: () => 30_000 };
process.stdout.write(JSON.stringify(await handler(JSON.parse(process.argv[2]), context)));`,
					join(isolated, "index.js"),
					JSON.stringify(event),
					JSON.stringify(context),
				],
			);
			const result = JSON.parse(stdout) as YandexCloudHttpResult;
			expect(result.statusCode, stderr || result.body).not.toBe(
				500,
			);
			return result;
		},
	};
}

it.each([
	...["/_image", "/optimized"].flatMap((imageEndpoint) =>
		[false, true].map((minify) => ({
			imageEndpoint,
			minify,
			runtimeImages: true,
			imageSource: "page",
		})),
	),
	{
		imageEndpoint: "/_image",
		minify: true,
		runtimeImages: false,
		imageSource: "page",
	},
	...["/_image", "/optimized"].map((imageEndpoint) => ({
		imageEndpoint,
		minify: "full" as const,
		runtimeImages: true,
		imageSource: "page",
	})),
	...[false, true].map((minify) => ({
		imageEndpoint: "/_image",
		minify,
		runtimeImages: true,
		imageSource: "middleware",
	})),
	...[false, true].map((minify) => ({
		imageEndpoint: "/_image",
		minify,
		runtimeImages: true,
		imageSource: "actions",
	})),
])(
	"declares $imageEndpoint with server minification $minify, runtime images $runtimeImages from $imageSource and nested application maps",
	async ({
		imageEndpoint,
		minify,
		runtimeImages,
		imageSource,
	}) => {
		const temporary: string[] = [];
		const sourceImage = await sharp({
			create: {
				width: 16,
				height: 16,
				channels: 3,
				background: "red",
			},
		})
			.png()
			.toBuffer();
		const source = createServer((_request, response) => {
			response
				.writeHead(200, { "content-type": "image/png" })
				.end(sourceImage);
		});
		await new Promise<void>((resolve) =>
			source.listen(0, "127.0.0.1", resolve),
		);
		try {
			const address = source.address();
			if (!address || typeof address === "string")
				throw new Error("Image server has no TCP port.");
			const root = join(fixtures, "runtime-image");
			const output = await mkdtemp(
				join(tmpdir(), "yandex-runtime-image-build-"),
			);
			temporary.push(output);
			// Build outside Vitest's import.meta.env transform so image service URLs use
			// the application's Vite base rather than the test runner's base.
			await runCommand(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					'import { build } from "astro"; await build(JSON.parse(process.argv[1]));',
					JSON.stringify({
						root: `${root}/`,
						outDir: `${output}/`,
						logLevel: "error",
						vite: { build: { minify: false } },
						image: { endpoint: { route: imageEndpoint } },
					}),
				],
				{
					env: {
						...process.env,
						BASE_URL: undefined,
						ASTRO_TEST_SERVER_MINIFY: String(minify),
						PUBLIC_TEST_IMAGE_SOURCE: imageSource,
						PUBLIC_TEST_NO_RUNTIME_IMAGES: runtimeImages
							? undefined
							: "true",
					},
				},
			);
			const manifest = JSON.parse(
				await readFile(
					join(output, "yandex-cloud.json"),
					"utf8",
				),
			) as EncodedDeploymentManifestV1;
			expect(manifest.routes.prerendered).toEqual([]);
			// Minified output puts Astro's createComponent beside its image
			// components, so every page reaches them and the scan declares the
			// endpoint. It errs toward an extra route, never a missing one.
			const declared = runtimeImages || minify === true;
			if (declared)
				expect(manifest.routes.onDemand).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							pattern: `/docs${imageEndpoint}`,
							kind: "endpoint",
						}),
					]),
				);
			else
				expect(
					manifest.routes.onDemand.find(
						(route) => route.pattern === `/docs${imageEndpoint}`,
					),
				).toBeUndefined();
			const gateway = JSON.parse(
				await readFile(
					join(output, "yandex-api-gateway.json"),
					"utf8",
				),
			) as { paths: Record<string, unknown> };
			if (declared)
				expect(gateway.paths).toHaveProperty(
					`/docs${imageEndpoint}`,
				);
			else
				expect(gateway.paths).not.toHaveProperty(
					`/docs${imageEndpoint}`,
				);
			// Full compression exercises renamed maps and template literals. Astro 7.1.6
			// leaves its manifest marker unpatched in that mode; executable coverage
			// below uses identifier minification with syntax preservation instead.
			if (minify === "full") return;
			const page = await handler(
				output,
				manifest,
				"/docs/",
				temporary,
			);
			const pageUrl = new URL(
				`https://images.example/docs/?src=${encodeURIComponent(`http://127.0.0.1:${address.port}/image.png`)}`,
			);
			const rendered = await page.handler(
				event(pageUrl),
				context,
			);
			expect(rendered.statusCode).toBe(200);
			if (!runtimeImages) {
				expect(rendered.body).toContain("No runtime image");
				return;
			}
			let imagePath: string | undefined;
			if (imageSource === "actions") {
				expect(rendered.body).toContain("No runtime image");
				const action = await handler(
					output,
					manifest,
					"/docs/_actions/[...path]",
					temporary,
				);
				const url = new URL(pageUrl);
				url.pathname = "/docs/_actions/image";
				const called = await action.handler(
					{
						...event(url),
						httpMethod: "POST",
						headers: {
							host: url.host,
							origin: url.origin,
							"content-type": "application/json",
						},
						body: "{}",
					},
					context,
				);
				expect(called.statusCode).toBe(200);
				const values = JSON.parse(called.body) as unknown[];
				imagePath = values.find(
					(value): value is string =>
						typeof value === "string" &&
						value.startsWith("/docs/_image"),
				);
			} else
				imagePath = rendered.body
					.match(/<img[^>]+src="([^"]+)"/)?.[1]
					?.replaceAll("&amp;", "&");

			expect(
				new URL(imagePath!, "https://images.example").pathname,
			).toBe(`/docs${imageEndpoint}`);
			const image = await handler(
				output,
				manifest,
				`/docs${imageEndpoint}`,
				temporary,
			);
			const transformed = await image.handler(
				event(new URL(imagePath!, "https://images.example")),
				context,
			);
			expect(transformed.statusCode).toBe(200);
			expect(transformed.isBase64Encoded).toBe(true);
			expect(transformed.headers["content-type"]).toBe(
				"image/png",
			);
			const metadata = await sharp(
				Buffer.from(transformed.body, "base64"),
			).metadata();
			expect(metadata).toMatchObject({
				width: 8,
				height: 8,
				format: "png",
			});
		} finally {
			await new Promise<void>((resolve, reject) =>
				source.close((error) =>
					error ? reject(error) : resolve(),
				),
			);
			await Promise.all(
				temporary.map((directory) =>
					rm(directory, { recursive: true, force: true }),
				),
			);
		}
	},
);
