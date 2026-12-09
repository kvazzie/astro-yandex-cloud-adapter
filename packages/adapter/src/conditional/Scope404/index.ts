import { readFile } from "node:fs/promises";
import type { FunctionArtifactPolicy } from "../FunctionArtifact/.types.ts";

/** Selects the nearest concrete ancestor shared by preview and Function fallback. */
export function nearestNotFoundScope<
	T extends { scope: string },
>(pathname: string, scopes: readonly T[]): T | undefined {
	const path = normalizedEscapes(pathname);
	return scopes
		.filter(({ scope }) => {
			const prefix = normalizedEscapes(scope);
			return (
				prefix === "/" ||
				path === prefix ||
				path.startsWith(`${prefix}/`)
			);
		})
		.sort((a, b) => b.scope.length - a.scope.length)[0];
}

/** Supplies the nearest concrete custom page without replacing endpoint responses. */
export async function staticNotFoundResponse(
	request: Request,
	policy: FunctionArtifactPolicy,
): Promise<Response | undefined> {
	if (!policy.artifactDirectory || !policy.notFound?.length)
		return undefined;
	const pathname = new URL(request.url).pathname;
	const selected = nearestNotFoundScope(
		pathname,
		policy.notFound,
	);
	if (!selected) return undefined;
	const content =
		request.method === "HEAD"
			? null
			: await readFile(
					new URL(selected.file, policy.artifactDirectory),
				);
	return new Response(content, {
		status: 404,
		headers: { "Content-Type": "text/html; charset=utf-8" },
	});
}

/**
 * Spells equivalent paths alike (RFC 3986): an escaped unreserved character
 * such as `%61` is decoded, and other escapes are uppercased. Decoding them all
 * would turn `%2F` into a segment boundary.
 */
function normalizedEscapes(path: string): string {
	return path.replace(
		/%([0-9a-f]{2})/gi,
		(escape, hex: string) => {
			const character = String.fromCharCode(
				Number.parseInt(hex, 16),
			);
			return /^[A-Za-z0-9._~-]$/.test(character)
				? character
				: escape.toUpperCase();
		},
	);
}
