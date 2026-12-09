import { isBuiltin } from "node:module";

import type { AstroAdapter, AstroConfig } from "astro";
import type { InlineConfig } from "vite";

import type { DependencyStrategy } from "../../Options";
import type { RoutePlan } from "../../mandatory/ArtifactGeneration/RouteRequirements";

export function assertUserExternals(
	config: AstroConfig,
	strategy: DependencyStrategy,
): void {
	if (strategy === "bundle") assertBundleUserExternals(config);
	if (
		strategy === "install" &&
		config.vite.ssr?.noExternal === true
	) {
		throw new Error(
			'The "install" dependency strategy does not support vite.ssr.noExternal: true. Remove it or use an explicit package list for dependencies that should be bundled.',
		);
	}
}

export function configureServerBuild(
	vite: InlineConfig,
	strategy: DependencyStrategy,
): InlineConfig {
	return strategy === "bundle"
		? serverViteConfig(vite)
		: installServerViteConfig(vite);
}

export function sharpImageService(
	strategy: DependencyStrategy,
): AstroAdapter["supportedAstroFeatures"]["sharpImageService"] {
	return strategy === "bundle"
		? {
				support: "unsupported",
				message:
					'Sharp is a native runtime dependency and cannot use the "bundle" dependency strategy. It requires dependencyStrategy: "install".',
			}
		: {
				support: "limited",
				message:
					"Sharp and runtime image transformation are experimental in Yandex Cloud Functions.",
			};
}

/**
 * The image endpoint a bundle would serve with Sharp. nft cannot follow the
 * computed load of a bundled Sharp's native binary, so the endpoint fails at
 * runtime; install mode delivers Sharp as a package.
 */
export function bundledSharpImageEndpoint(
	strategy: DependencyStrategy,
	// Hooks called with a partial configuration may omit the image service.
	config: { image: { service?: { entrypoint: string } } },
	routePlan: RoutePlan,
): string | undefined {
	if (
		strategy !== "bundle" ||
		config.image.service?.entrypoint !==
			"astro/assets/services/sharp"
	)
		return undefined;
	// Astro registers two internal endpoints: Actions and the image endpoint.
	return routePlan.routes.find(
		(route) =>
			route.kind === "on-demand" &&
			route.origin === "internal" &&
			route.routeKind === "endpoint" &&
			!route.pattern.includes("/_actions/"),
	)?.pattern;
}

function assertBundleUserExternals(config: AstroConfig): void {
	const external = config.vite.ssr?.external;
	if (external === undefined) return;
	if (external === true || !Array.isArray(external)) {
		throw new Error(
			'The "bundle" dependency strategy does not support custom Vite SSR package externals. Remove vite.ssr.external or select dependencyStrategy: "install".',
		);
	}
	const unsupported = external.filter(
		(entry): entry is string =>
			typeof entry !== "string" || !isBuiltin(entry),
	);
	if (unsupported.length) {
		throw new Error(
			`The "bundle" dependency strategy cannot externalize runtime packages: ${unsupported.map(String).join(", ")}. ` +
				'Remove them from vite.ssr.external or select dependencyStrategy: "install".',
		);
	}
}

/** Applies Function Artifact bundling requirements to Astro's server Vite configuration. */
function serverViteConfig(vite: InlineConfig): InlineConfig {
	return {
		ssr: {
			...vite.ssr,
			noExternal: true,
		},
		build: chunkedBuild(vite),
	};
}

/** Applies Function Artifact install requirements to Astro's server Vite configuration. */
function installServerViteConfig(
	vite: InlineConfig,
): InlineConfig {
	return {
		ssr: {
			...vite.ssr,
		},
		build: chunkedBuild(vite),
	};
}

function chunkedBuild(
	vite: InlineConfig,
): InlineConfig["build"] {
	const currentBuild = vite.build ?? {};
	const output = { chunkFileNames: "chunks/[name]-[hash].js" };
	const currentOutput = currentBuild.rolldownOptions?.output;
	return {
		...currentBuild,
		rolldownOptions: {
			...currentBuild.rolldownOptions,
			output: Array.isArray(currentOutput)
				? currentOutput.map(
						/** Adds the required chunk name without collapsing multiple outputs. */
						(item) => ({ ...item, ...output }),
					)
				: { ...currentOutput, ...output },
		},
	};
}
