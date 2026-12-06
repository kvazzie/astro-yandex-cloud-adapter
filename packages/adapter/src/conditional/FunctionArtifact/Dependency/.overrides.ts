import type { PackageJson } from "pkg-types";
import { isAbsolute, join } from "node:path";
import npa from "npm-package-arg";
import semver from "semver";
import { parseRegistryRequirement } from "./Registry.ts";

/**
 * A dependency field's own entry for a name. A parsed manifest inherits
 * Object.prototype, so `constructor` would otherwise read a function.
 */
export function declared<T>(
	field: Readonly<Record<string, T>> | null | undefined,
	name: string,
): T | undefined {
	return field != null && Object.hasOwn(field, name)
		? field[name]
		: undefined;
}

/** The declared requirement for a root edge in the detected installation. */
export function applicationDependencyRequirement(
	application: PackageJson | undefined,
	name: string,
	developmentFirst = true,
): string | undefined {
	const development = declared(
		application?.devDependencies,
		name,
	);
	return (
		(developmentFirst ? development : undefined) ??
		declared(application?.optionalDependencies, name) ??
		declared(application?.dependencies, name) ??
		development ??
		declared(application?.peerDependencies, name)
	);
}

/** npm's Edge.spec reads a `$` reference from the first non-empty field, development first. */
function overrideReference(
	application: PackageJson,
	name: string,
): string | undefined {
	for (const field of [
		"devDependencies",
		"optionalDependencies",
		"dependencies",
		"peerDependencies",
	] as const) {
		const value = declared(application[field], name);
		if (value) return value;
	}
	return undefined;
}

/** The root application's npm override rules, inherited along dependency edges. */
export class ApplicationOverrides {
	private readonly application: PackageJson;
	private readonly parent?: ApplicationOverrides;
	private readonly key: string;
	private readonly children: ApplicationOverrides[];
	private readonly name?: string;
	private readonly range: string;
	private readonly value?: string;
	readonly identity: string;
	constructor(
		application: PackageJson,
		value: unknown = application.overrides,
		parent?: ApplicationOverrides,
		key = "",
	) {
		this.application = application;
		this.parent = parent;
		this.key = key;
		const object =
			typeof value === "string"
				? { ".": value }
				: value && typeof value === "object"
					? (value as Record<string, unknown>)
					: {};
		// npm-package-arg ends the name at the first "@" after a scope's own.
		const split = key.indexOf("@", 1);
		this.name = key
			? split > 0
				? key.slice(0, split)
				: key
			: undefined;
		// npm reads an empty qualifier, as in "parent@", as "*", and
		// npm-package-arg trims it first.
		this.range =
			(split > 0 && key.slice(split + 1).trim()) || "*";
		// npm defaults a rule without "." to its key range; "*" keeps the requested spec.
		this.value =
			typeof object["."] === "string"
				? object["."] || "*"
				: parent
					? this.range
					: undefined;
		// A key can hold "/", so each one is encoded.
		this.identity = parent
			? `${parent.identity}/${JSON.stringify(key)}`
			: "";
		this.children = Object.entries(object)
			.filter(([name]) => name !== ".")
			.map(
				([name, rules]) =>
					new ApplicationOverrides(
						application,
						rules,
						this,
						name,
					),
			);
	}
	forDependency(
		name: string,
		requested: string,
	): {
		spec: string;
		context: ApplicationOverrides;
		useOverrideBase?: true;
	} {
		const rules = new Map<string, ApplicationOverrides>();
		const contexts: ApplicationOverrides[] = [this];
		for (
			let context = this.parent;
			context;
			context = context.parent
		)
			contexts.push(context);
		for (const context of contexts) {
			for (const rule of context.children)
				if (!rules.has(rule.key)) rules.set(rule.key, rule);
			if (context.parent && !rules.has(context.key))
				rules.set(context.key, context);
		}
		const candidates = [...rules.values()].filter(
			(rule) => rule.name === name,
		);
		if (candidates.length === 0)
			return { spec: requested, context: this };
		const requirement = parseRegistryRequirement(
			name,
			requested,
		).requirement;
		const source = /^(workspace|link):/.test(requirement)
			? undefined
			: npa.resolve(name, requirement);
		const rule = candidates.find((rule) => {
			if (rule.name !== name) return false;
			if (rule.range === "*") return true;
			if (source?.type === "git")
				return Boolean(
					source.gitRange &&
					semver.intersects(source.gitRange, rule.range),
				);
			return (
				!semver.validRange(requirement) ||
				(semver.validRange(rule.range) !== null &&
					semver.intersects(requirement, rule.range))
			);
		});
		if (!rule) return { spec: requested, context: this };
		const replacement =
			rule.value !== "*" ? rule.value : undefined;
		let spec = replacement ?? requested;
		if (spec.startsWith("$")) {
			const reference = spec.slice(1);
			const value = overrideReference(
				this.application,
				reference,
			);
			if (value === undefined)
				throw new Error(
					`Unable to resolve application override reference ${spec}.`,
				);
			spec = value;
		}
		return {
			spec,
			context: rule,
			// npm uses the override root for matched edges, including * rules.
			useOverrideBase: true,
		};
	}
}

/** pnpm 10's isIntersectingRange: no selector range matches every request. */
function intersecting(
	selector: string | undefined,
	requested: string,
) {
	return (
		!selector ||
		requested === selector ||
		(semver.validRange(requested) !== null &&
			semver.validRange(selector) !== null &&
			semver.intersects(requested, selector))
	);
}

type PnpmSelector = { name: string; range?: string };

/** pnpm's parseWantedDependency for an override selector side. */
function pnpmSelector(
	selector: string,
): PnpmSelector | undefined {
	const split = selector.indexOf("@", 1);
	const name =
		split === -1 ? selector : selector.slice(0, split);
	if (!/^(?:@[^/@\s]+\/)?[^/@\s]+$/.test(name)) return undefined;
	return split === -1
		? { name }
		: { name, range: selector.slice(split + 1) };
}

/**
 * The override rules pnpm 10 applied while reading each installed manifest,
 * as its lockfile records them. pnpm keeps the declared range in the
 * installed manifest, so its edges are checked against these rules instead
 * of npm's overrides.
 */
export class PnpmOverrides {
	private readonly rules: {
		parent?: PnpmSelector;
		target: PnpmSelector;
		value: string;
	}[];
	private readonly root: string;
	constructor(recorded: unknown, root: string) {
		this.root = root;
		this.rules =
			recorded &&
			typeof recorded === "object" &&
			!Array.isArray(recorded)
				? Object.entries(recorded).flatMap(
						([selector, value]) => {
							if (typeof value !== "string") return [];
							// pnpm's DELIMITER_REGEX: ">" after a name or range character.
							const delimiter = selector.search(/[^ |@]>/);
							const parent =
								delimiter === -1
									? undefined
									: pnpmSelector(
											selector.slice(0, delimiter + 1),
										);
							const target = pnpmSelector(
								delimiter === -1
									? selector
									: selector.slice(delimiter + 2),
							);
							if (!target || (delimiter !== -1 && !parent))
								return [];
							return [{ parent, target, value }];
						},
					)
				: [];
	}
	/**
	 * The request pnpm resolved for a dependency of the named package, or
	 * undefined when an override removed it.
	 */
	forDependency(
		parent: { name?: string; version?: string },
		name: string,
		requested: string,
	): string | undefined {
		const matching = (rules: typeof this.rules) =>
			rules
				.filter(
					({ target }) =>
						target.name === name &&
						intersecting(target.range, requested),
				)
				// pnpm's pickMostSpecificVersionOverride.
				.sort((a, b) =>
					intersecting(
						b.target.range ?? "",
						a.target.range ?? "",
					)
						? -1
						: 1,
				)[0];
		const rule =
			matching(
				this.rules.filter(
					(rule) =>
						rule.parent !== undefined &&
						rule.parent.name === parent.name &&
						(!rule.parent.range ||
							(parent.version !== undefined &&
								semver.satisfies(
									parent.version,
									rule.parent.range,
								))),
				),
			) ??
			matching(
				this.rules.filter((rule) => rule.parent === undefined),
			);
		if (!rule) return requested;
		if (rule.value === "-") return undefined;
		// pnpm resolves a relative local target from the workspace root.
		const local = /^(file|link):(.*)$/.exec(rule.value);
		return local && !isAbsolute(local[2]!)
			? `${local[1]}:${join(this.root, local[2]!)}`
			: rule.value;
	}
}
