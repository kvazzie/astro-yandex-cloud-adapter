import { describe, expect, it } from "vitest";

import * as publicFormatter from "../../packages/adapter/src/install-lockfile.js";
import * as stagedFormatter from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Metadata.ts";
import type { ResolvedRuntimeDependency } from "../../packages/adapter/src/conditional/FunctionArtifact/Dependency/Metadata.ts";

const nanoid: ResolvedRuntimeDependency = {
	name: "nanoid",
	location: "node_modules/nanoid",
	version: "3.3.17",
	resolved:
		"https://registry.npmjs.org/nanoid/-/nanoid-3.3.17.tgz",
	integrity:
		"sha512-xQLf0A3HOMlgHq0n247/LRuAOYmB7dXJ/DvAxGvsSBij45XtBSmQycu+F8ODbHwns/XyFZagyL1+J0Offw1E0g==",
	license: "MIT",
	engines: { node: "^10 || ^12 || ^13.7 || ^14 || >=15.0.1" },
};

// Public Function Artifact preparation still writes with install-lockfile;
// the staged planner writes with its own formatter until #113 switches over.
type Formatter = {
	formatFunctionPackageJson: (
		dependencies: ResolvedRuntimeDependency[],
	) => string;
	formatNpmLockfile: (
		dependencies: ResolvedRuntimeDependency[],
	) => string;
};
const formatters: [string, Formatter][] = [
	["public preparation", publicFormatter],
	["staged planning", stagedFormatter],
];

describe.each(formatters)(
	"install artifact metadata (%s)",
	(_formatter, formatter) => {
		const { formatFunctionPackageJson, formatNpmLockfile } =
			formatter;

		it("formats exact package.json deterministically", () => {
			const first = formatFunctionPackageJson([nanoid]);
			expect(formatFunctionPackageJson([nanoid])).toBe(first);
			expect(first.endsWith("\n")).toBe(true);
			const parsed = JSON.parse(first) as {
				dependencies?: Record<string, string>;
			};
			expect(parsed.dependencies).toEqual({ nanoid: "3.3.17" });
			expect(first).not.toContain("^");
		});

		it("orders dependencies alphabetically in package.json", () => {
			const second: ResolvedRuntimeDependency = {
				name: "aproject",
				location: "node_modules/aproject",
				version: "1.0.0",
			};
			const first = formatFunctionPackageJson([nanoid, second]);
			expect(formatFunctionPackageJson([second, nanoid])).toBe(
				first,
			);
			const parsed = JSON.parse(first) as {
				dependencies?: Record<string, string>;
			};
			expect(Object.keys(parsed.dependencies ?? {})).toEqual([
				"aproject",
				"nanoid",
			]);
		});

		it("formats a deterministic npm lockfile with no version ranges", () => {
			const first = formatNpmLockfile([nanoid]);
			expect(formatNpmLockfile([nanoid])).toBe(first);
			expect(first.endsWith("\n")).toBe(true);
			const lockfile = JSON.parse(first) as {
				lockfileVersion?: number;
				packages?: Record<
					string,
					{
						version?: string;
						dependencies?: Record<string, string>;
					}
				>;
			};
			expect(lockfile.lockfileVersion).toBe(3);
			expect(lockfile.packages?.[""]?.dependencies).toEqual({
				nanoid: "3.3.17",
			});
			expect(
				lockfile.packages?.["node_modules/nanoid"],
			).toMatchObject({
				version: "3.3.17",
				resolved: nanoid.resolved,
				integrity: nanoid.integrity,
			});
			for (const entry of Object.values(
				lockfile.packages ?? {},
			)) {
				for (const version of Object.values(
					entry.dependencies ?? {},
				)) {
					expect(version).not.toMatch(/^[\^~><=*\s]/);
				}
			}
		});
	},
);

// npm records a bundle owner's declared range for its bundled child, and the
// child's own entry records the version the archive holds.
describe("staged lockfile for a bundled child", () => {
	it("keeps the owner's range and the bundled child's exact version", () => {
		const graph: ResolvedRuntimeDependency[] = [
			{
				name: "owner",
				location: "node_modules/owner",
				version: "1.0.0",
				dependencies: { child: "^1.0.0" },
				bundleDependencies: ["child"],
			},
			{
				name: "child",
				location: "node_modules/owner/node_modules/child",
				version: "1.2.0",
				inBundle: true,
			},
		];
		const lockfile = JSON.parse(
			stagedFormatter.formatNpmLockfile(graph),
		) as {
			packages?: Record<
				string,
				{
					version?: string;
					dependencies?: Record<string, string>;
				}
			>;
		};
		expect(
			lockfile.packages?.["node_modules/owner"]?.dependencies,
		).toEqual({ child: "^1.0.0" });
		expect(
			lockfile.packages?.[
				"node_modules/owner/node_modules/child"
			],
		).toMatchObject({ version: "1.2.0", inBundle: true });
		// Only the owner is the artifact's own dependency.
		expect(lockfile.packages?.[""]?.dependencies).toEqual({
			owner: "1.0.0",
		});
		expect(
			JSON.parse(
				stagedFormatter.formatFunctionPackageJson(graph),
			),
		).toMatchObject({ dependencies: { owner: "1.0.0" } });
		expect(
			stagedFormatter.formatFunctionPackageJson(graph),
		).not.toContain("child");
	});
});

// An npm alias keeps its target's name in the root's specs and in its row.
describe("staged lockfile for a root alias", () => {
	it("writes npm:real-package@1.2.0 for the alias slot", () => {
		const graph: ResolvedRuntimeDependency[] = [
			{
				name: "alias",
				registryName: "real-package",
				location: "node_modules/alias",
				version: "1.2.0",
			},
		];
		const manifest = JSON.parse(
			stagedFormatter.formatFunctionPackageJson(graph),
		) as { dependencies?: Record<string, string> };
		const lockfile = JSON.parse(
			stagedFormatter.formatNpmLockfile(graph),
		) as {
			packages?: Record<
				string,
				{
					name?: string;
					version?: string;
					dependencies?: Record<string, string>;
				}
			>;
		};
		expect(manifest.dependencies).toEqual({
			alias: "npm:real-package@1.2.0",
		});
		expect(lockfile.packages?.[""]?.dependencies).toEqual({
			alias: "npm:real-package@1.2.0",
		});
		expect(
			lockfile.packages?.["node_modules/alias"],
		).toMatchObject({ name: "real-package", version: "1.2.0" });
	});
});
