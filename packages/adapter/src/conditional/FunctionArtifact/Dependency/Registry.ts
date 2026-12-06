import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
	basename,
	dirname,
	join,
	posix,
	resolve,
} from "node:path";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { glob } from "tinyglobby";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

import pickManifest from "npm-pick-manifest";
import semver from "semver";

import { FUNCTION_NODE_RANGE } from "./Metadata.ts";

// The lowest Node version the Function Artifact supports, for engine checks.
const FUNCTION_NODE_VERSION = semver.minVersion(
	FUNCTION_NODE_RANGE,
)!.version;
// The npm release bundled with that Node version.
const FUNCTION_NPM_VERSION = "10.9.0";

/** npm reads the `npm:` alias prefix case-insensitively. */
export function isRegistryAlias(requirement: string): boolean {
	return /^npm:/i.test(requirement);
}

/** Separates npm alias identity from its version requirement. */
export function parseRegistryRequirement(
	name: string,
	requirement: string,
): { name: string; requirement: string } {
	// npm-package-arg trims a requirement, and npm-pick-manifest reads an
	// empty one as "*", so selection and checks see one wildcard.
	if (!isRegistryAlias(requirement))
		return { name, requirement: requirement.trim() || "*" };
	const target = requirement.slice(4);
	const separator = target.lastIndexOf("@");
	return separator > 0
		? {
				name: target.slice(0, separator),
				requirement: target.slice(separator + 1).trim() || "*",
			}
		: { name: target, requirement: "*" };
}

/** Checks a provider against a dependency range, following an npm alias to its target. */
export function satisfiesRequirement(
	slot: string,
	range: string,
	provider: { name?: string; version: string },
): boolean {
	const target = parseRegistryRequirement(slot, range);
	if (
		isRegistryAlias(range) &&
		(provider.name ?? slot) !== target.name
	)
		return false;
	return (
		target.requirement === "*" ||
		// npm-pick-manifest matches ranges loosely, so 01.x accepts 1.2.3.
		semver.satisfies(provider.version, target.requirement, {
			loose: true,
		})
	);
}

/** npm tags are non-range strings that need no URL escaping. */
export function isRegistryTag(requirement: string): boolean {
	// npm-package-arg classifies ranges loosely, so 01.x is a range.
	return (
		requirement.length > 0 &&
		semver.validRange(requirement, { loose: true }) === null &&
		encodeURIComponent(requirement) === requirement
	);
}

export function hasInstallLifecycleScripts(
	scripts: Record<string, string | undefined> | undefined,
): boolean {
	return ["preinstall", "install", "postinstall"].some((name) =>
		Boolean(scripts?.[name]),
	);
}

/** Normalizes npm's string/map/legacy-array executable declarations to portable paths. */
export function normalizePackageBin(
	packageName: string,
	bin: unknown,
): Record<string, string> | undefined {
	const entries: Array<[string, unknown]> =
		typeof bin === "string"
			? [[packageName, bin]]
			: Array.isArray(bin)
				? bin
						.filter(
							(target): target is string =>
								typeof target === "string",
						)
						.map((target) => [posix.basename(target), target])
				: bin && typeof bin === "object"
					? Object.entries(bin)
					: [];
	const normalized: Record<string, string> = {};
	for (const [name, target] of entries) {
		if (typeof target !== "string") continue;
		const command = posix
			.join("/", posix.basename(name.replace(/[\\:]/g, "/")))
			.slice(1);
		const path = posix
			.join("/", target.replace(/\\/g, "/"))
			.slice(1);
		if (command && path) normalized[command] = path;
	}
	return Object.keys(normalized).length ? normalized : undefined;
}

/** npm accepts both spellings and the all/none boolean forms. */
export function normalizeBundleDependencies(
	value: unknown,
	dependencies: Record<string, string> | undefined,
	optionalDependencies: Record<string, string> | undefined,
): string[] | undefined {
	if (value === undefined) return undefined;
	return [
		...new Set(
			value === true
				? Object.keys({
						...dependencies,
						...optionalDependencies,
					})
				: Array.isArray(value)
					? value.filter(
							(name): name is string => typeof name === "string",
						)
					: [],
		),
	].sort();
}

export interface RegistryVersionMetadata {
	bundleDependencies?: string[];
	bin?: Record<string, string>;
	hasInstallScript?: boolean;
	name?: string;
	version?: string;
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	peerDependenciesMeta?: Record<string, { optional?: boolean }>;
	resolved?: string;
	integrity?: string;
	license?: string;
	engines?: Record<string, string>;
	os?: string[];
	cpu?: string[];
	libc?: string[];
}

export interface Registry {
	/** `appRoot` selects the application's npm configuration, such as its registry and tag. */
	resolve(
		packageName: string,
		version: string,
		appRoot?: URL,
		// Picking a version npm would install fresh, where npm's before cutoff
		// applies to an exact version too, unlike one already installed.
		fresh?: boolean,
	): Promise<RegistryVersionMetadata>;
}

export const npmRegistry = {
	resolve: fetchRegistryMetadata,
} satisfies Registry;

const runCommand = promisify(execFile);

function runNpm(
	args: string[],
	appRoot?: URL,
	env?: NodeJS.ProcessEnv,
) {
	const npmCli = process.env.npm_execpath;
	const windowsCli =
		npmCli && basename(npmCli) === "npm-cli.js"
			? npmCli
			: join(
					dirname(process.execPath),
					"node_modules",
					"npm",
					"bin",
					"npm-cli.js",
				);
	return runCommand(
		process.platform === "win32" ? process.execPath : "npm",
		process.platform === "win32" ? [windowsCli, ...args] : args,
		{
			cwd: appRoot ?? process.cwd(),
			timeout: 30_000,
			maxBuffer: 10 * 1024 * 1024,
			encoding: "utf8",
			...(env ? { env } : {}),
		},
	);
}

/** Gets the exact optional owner archive with the application's npm registry configuration. */
export async function readRegistryTarball(
	specifier: string,
	appRoot: URL,
): Promise<Buffer> {
	const directory = await mkdtemp(
		join(tmpdir(), "astro-yandex-tarball-"),
	);
	try {
		const { stdout } = await runNpm(
			[
				"pack",
				"--ignore-scripts",
				// A dry-run setting would report an archive without writing it.
				"--dry-run=false",
				"--json",
				"--pack-destination",
				directory,
				"--",
				specifier,
			],
			appRoot,
		);
		const [packed] = JSON.parse(stdout) as {
			filename?: string;
		}[];
		if (
			!packed?.filename ||
			basename(packed.filename) !== packed.filename
		)
			throw new Error("Missing npm tarball filename.");
		return await readFile(join(directory, packed.filename));
	} catch {
		// npm diagnostics may include private configuration.
		throw new Error(
			"The install dependency strategy could not inspect a bundled registry tarball.",
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

/** Selects a version as npm install does, preferring a compatible, current latest tag. */
// A tag name no registry can publish, so it never collides with a real one.
const CONFIGURED_TAG = "\u0000configured";

function npmSelection(
	packageName: string,
	requirement: string,
	versions: readonly PublishedVersion[],
	configuredVersion: string | undefined,
	// npm's before cutoff, with the publication times npm view reported.
	before?: Date,
): string | undefined {
	const manifests = versions.filter(
		(entry): entry is PublishedVersion & { version: string } =>
			typeof entry.version === "string",
	);
	try {
		return pickManifest(
			{
				name: packageName,
				// npm view resolved the configured tag; its name is not needed. The
				// snapshot's own tags still serve an explicit tag request.
				"dist-tags": {
					...manifests.find((entry) => entry["dist-tags"])?.[
						"dist-tags"
					],
					...(configuredVersion
						? { [CONFIGURED_TAG]: configuredVersion }
						: {}),
				},
				versions: Object.fromEntries(
					manifests.map((entry) => [entry.version, entry]),
				),
				...(before
					? { time: manifests.find((entry) => entry.time)?.time }
					: {}),
			},
			requirement,
			// Engines are checked against the function runtime, not the build host.
			{
				defaultTag: CONFIGURED_TAG,
				nodeVersion: FUNCTION_NODE_VERSION,
				npmVersion: FUNCTION_NPM_VERSION,
				...(before ? { before } : {}),
			},
		)?.version;
	} catch {
		return undefined;
	}
}

interface PublishedVersion {
	"dist-tags"?: Record<string, string>;
	/** Publication times, which npm view repeats in every row. */
	time?: Record<string, string>;
	deprecated?: string;
	bundleDependencies?: boolean | string[];
	bundledDependencies?: boolean | string[];
	bin?: unknown;
	hasInstallScript?: boolean;
	scripts?: Record<string, string | undefined>;
	version?: string;
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	peerDependenciesMeta?: Record<string, { optional?: boolean }>;
	dist?: { tarball?: string; integrity?: string };
	license?: unknown;
	engines?: Record<string, string>;
	os?: string[];
	cpu?: string[];
	libc?: string[];
}

// npm view repeats packument-wide fields in every row, so range reads keep only these.
const SELECTION_FIELDS = [
	"version",
	"dist-tags",
	"deprecated",
	"engines",
] as const;

/** Resolves exact versions and ranges needed by uninstalled optional packages. */
async function fetchRegistryMetadata(
	packageName: string,
	requirement: string,
	appRoot?: URL,
	fresh = false,
): Promise<RegistryVersionMetadata> {
	// npm-package-arg trims a requirement, and npm-pick-manifest selects an
	// empty one like "*".
	requirement = requirement.trim() || "*";
	// npm-package-arg reads a loose version such as =1.2.3 or v1.2.3 as an
	// exact version, which npm-pick-manifest takes without any tag.
	const exact = semver.valid(requirement, { loose: true });
	let version = exact ?? undefined;
	let metadata: PublishedVersion | undefined;
	let before: Date | undefined;
	if (exact) {
		const published = await requestMetadata<
			PublishedVersion | PublishedVersion[]
		>(packageName, requirement, appRoot);
		metadata = [published]
			.flat()
			.find(
				(entry) => !entry.version || entry.version === exact,
			);
		// npm install takes no fresh exact version published after its cutoff.
		const before = fresh
			? await configuredBefore(appRoot)
			: undefined;
		const time = metadata?.time?.[exact];
		if (before && time && Date.parse(time) > before.getTime())
			throw new NoEligibleVersion(
				`The "install" dependency strategy cannot install ${packageName}@${requirement}: it was published after npm's configured before date.`,
			);
	} else {
		// The selected version's full row must still rank as the candidate row
		// did; a deprecation or engines change in between makes the reads
		// incoherent, so the selection runs again. npm view repeats the tags in
		// that row, so an explicitly requested tag must still name the version.
		before = await configuredBefore(appRoot);
		for (let attempt = 1; ; attempt++) {
			const cutoff = before;
			const selected = cutoff
				? await selectCoherently(() =>
						selectBefore(
							packageName,
							requirement,
							cutoff,
							appRoot,
						),
					)
				: await selectRegistryVersion(
						packageName,
						requirement,
						appRoot,
					);
			version = selected?.version;
			if (!version) break;
			const published = await requestMetadata<
				PublishedVersion | PublishedVersion[]
			>(packageName, version, appRoot).catch(
				(cause: unknown) => {
					// A release unpublished since it was picked leaves the others.
					if (cause instanceof RegistryNotFound)
						return undefined;
					throw cause;
				},
			);
			metadata = [published ?? []]
				.flat()
				.find((entry) => entry.version === version);
			const ranked = selected?.row;
			// The full row repeats the tags: an explicitly requested tag must
			// still name the target the selection observed, which under a
			// before cutoff can be newer than the version picked. A row that
			// lists tags without the requested one shows it was deleted.
			const observed = selected?.tagTarget ?? version;
			const moved =
				metadata !== undefined &&
				isRegistryTag(requirement) &&
				metadata["dist-tags"] !== undefined &&
				metadata["dist-tags"][requirement] !== observed;
			// The pick's own row dates it: a version published after the
			// cutoff's time read, which listed no time for it, reads again.
			const publishedAt = metadata?.time?.[version];
			const late =
				before !== undefined &&
				publishedAt !== undefined &&
				Date.parse(publishedAt) > before.getTime();
			if (
				(published !== undefined && !metadata) ||
				(metadata &&
					!moved &&
					!late &&
					(!ranked ||
						(Boolean(ranked.deprecated) ===
							Boolean(metadata.deprecated) &&
							enginesAllow(ranked) === enginesAllow(metadata))))
			)
				break;
			if (attempt === 3)
				throw new Error(
					`The npm registry changed while the "install" dependency strategy resolved ${packageName}@${requirement}. Run the build again.`,
				);
		}
	}
	// npm's cutoff, not the registry, rules out every matching version.
	if (!version && before)
		throw new NoEligibleVersion(
			`The "install" dependency strategy cannot install ${packageName}@${requirement}: no matching version was published before npm's configured before date.`,
		);
	if (!version || !metadata)
		throw new Error(
			`The "install" dependency strategy cannot resolve ${packageName}@${requirement} to an exact registry version.`,
		);

	return {
		version,
		bin: normalizePackageBin(packageName, metadata.bin),
		bundleDependencies: normalizeBundleDependencies(
			metadata.bundleDependencies ??
				metadata.bundledDependencies,
			metadata.dependencies,
			metadata.optionalDependencies,
		),
		hasInstallScript: hasInstallLifecycleScripts(
			metadata.scripts,
		)
			? true
			: metadata.hasInstallScript,
		dependencies: metadata.dependencies,
		optionalDependencies: metadata.optionalDependencies,
		peerDependencies: metadata.peerDependencies,
		peerDependenciesMeta: metadata.peerDependenciesMeta,
		resolved: metadata.dist?.tarball,
		integrity: metadata.dist?.integrity,
		license: extractLicenseIdentifier(metadata.license),
		engines: metadata.engines,
		os: metadata.os,
		cpu: metadata.cpu,
		libc: metadata.libc,
	};
}

/** Signals tags and candidates read from different registry states. */
class RegistryChanged extends Error {}

/**
 * npm's before setting, as npm config reports it for the project: npm
 * install then picks only versions published by that time. npm config refuses
 * to run while a workspace is configured (ENOWORKSPACES); npm then reads every
 * layer but the project's .npmrc, which is read here in its place. A setting
 * that no layer can be read for stops the selection.
 */
async function configuredBefore(
	appRoot?: URL,
): Promise<Date | undefined> {
	const read = async (
		flags: string[] = [],
		env?: NodeJS.ProcessEnv,
	): Promise<Date | undefined> => {
		// npm config prints a configured date as Date#toString does, and an
		// unset one as null; any other output names no date npm would apply.
		const printed = (
			await runNpm(
				["config", "get", "before", ...flags],
				appRoot,
				env,
			)
		).stdout.trim();
		const date = new Date(printed);
		// npm prints a setting it cannot parse as "Invalid Date".
		if (
			Number.isNaN(date.getTime()) ||
			date.toString() !== printed
		)
			return undefined;
		// That form drops the milliseconds, which npm's JSON listing keeps.
		const listed = await runNpm(
			["config", "list", "--json", ...flags],
			appRoot,
			env,
		)
			.then(
				({ stdout }) =>
					new Date(
						(JSON.parse(stdout) as { before?: string }).before ??
							Number.NaN,
					),
			)
			.catch(() => undefined);
		return listed?.toString() === printed ? listed : date;
	};
	try {
		return await read();
	} catch {
		const project = await projectNpmrc(appRoot);
		// npm expands references in its environment settings. Those that name
		// a workspace variable, which is left out below, expand here first;
		// npm expands the rest itself.
		const workspace = (name: string) =>
			/^npm_config_workspaces?$/i.test(name);
		const environment = Object.entries(process.env).flatMap(
			([name, value]): [string, string][] =>
				value === undefined || workspace(name)
					? []
					: [
							[
								name,
								/^npm_config_/i.test(name)
									? expandReferences(
											value,
											process.env,
											workspace,
											true,
										)
									: value,
							],
						],
		);
		// npm skips an empty environment value.
		const inEnvironment = (key: string) =>
			environment.some(
				([name, value]) =>
					value !== "" &&
					name.toLowerCase() === `npm_config_${key}`,
			);
		const value = inEnvironment("before")
			? undefined
			: npmrcValue(project, "before");
		if (value !== undefined) {
			// npm parses the raw setting as a date; one that is no date applies
			// none.
			const date = new Date(value);
			return value === "" ||
				value === "null" ||
				Number.isNaN(date.getTime())
				? undefined
				: date;
		}
		// npm's global mode ignores the project's .npmrc, and with it the
		// workspace; without inherited workspace variables npm then reads the
		// environment and the config files the project names by its own rules.
		return read(
			["--global"],
			Object.fromEntries([
				...environment,
				...["userconfig", "globalconfig"].flatMap((key) => {
					// npm expands the project's references itself, but cannot see
					// the workspace variables left out here.
					const path = inEnvironment(key)
						? undefined
						: npmrcValue(project, key, workspace, true);
					return path ? [[`npm_config_${key}`, path]] : [];
				}),
			]) as NodeJS.ProcessEnv,
		).catch(() => {
			throw new Error(
				'The "install" dependency strategy cannot read npm\'s before setting. Check the npm configuration and try again.',
			);
		});
	}
}

/**
 * The project's .npmrc: npm 10.9.0 reads it only
 * at the local prefix, the nearest folder with a package.json or
 * node_modules, or at the workspace root that lists that folder, and ignores
 * a workspace member's own .npmrc.
 */
async function projectNpmrc(
	appRoot?: URL,
): Promise<string | undefined> {
	const exists = (path: string) =>
		stat(path).then(
			() => true,
			() => false,
		);
	let prefix: string | undefined;
	for (
		let directory = resolve(
			appRoot ? fileURLToPath(appRoot) : process.cwd(),
		);
		;
		directory = dirname(directory)
	) {
		const manifest = join(directory, "package.json");
		if (prefix === undefined) {
			if (
				(await exists(manifest)) ||
				(await exists(join(directory, "node_modules")))
			)
				prefix = directory;
		} else {
			// npm passes over a manifest it cannot read or parse.
			const workspaces = await readFile(manifest, "utf8").then(
				(text) => {
					try {
						return (JSON.parse(text) as { workspaces?: unknown })
							.workspaces;
					} catch {
						return undefined;
					}
				},
				() => undefined,
			);
			const patterns = Array.isArray(workspaces)
				? workspaces
				: (workspaces as { packages?: unknown } | undefined)
						?.packages;
			if (Array.isArray(patterns)) {
				const members = await glob(
					patterns
						.filter(
							(entry): entry is string =>
								typeof entry === "string",
						)
						.map(
							(entry) =>
								`${entry.replace(/\/+$/, "")}/package.json`,
						),
					{ cwd: directory, absolute: true },
				);
				if (
					members.some(
						(member) => dirname(resolve(member)) === prefix,
					)
				) {
					prefix = directory;
					break;
				}
			}
		}
		if (dirname(directory) === directory) break;
	}
	if (prefix === undefined) return undefined;
	return readFile(join(prefix, ".npmrc"), "utf8").catch(
		() => undefined,
	);
}

/**
 * A top-level setting of an .npmrc as npm 10.9.0 reads it: ini 5.0.0's rules
 * for sections, quotes and inline comments, then @npmcli/config's ${NAME}
 * replacement, which leaves an unset name as written.
 */
function npmrcValue(
	text: string | undefined,
	key: string,
	// The references to expand; npm expands every one in its own read.
	only?: (name: string) => boolean,
	forwarded = false,
): string | undefined {
	if (text === undefined) return undefined;
	const unquote = (raw: string): string => {
		const value = raw.trim();
		if (/^(["'])[^]*\1$/.test(value)) {
			const inner = value.startsWith("'")
				? value.slice(1, -1)
				: value;
			try {
				return String(JSON.parse(inner));
			} catch {
				return inner;
			}
		}
		// An unescaped ";" or "#" starts a comment.
		return /^(?:\\[^]|[^\\;#])*\\?/
			.exec(value)![0]
			.replace(/\\([\\;#])/g, "$1")
			.trim();
	};
	let found: string | undefined;
	for (const line of text.split(/[\r\n]+/)) {
		if (/^\s*(?:[;#]|$)/.test(line)) continue;
		// Every later key belongs to the section.
		if (/^\[[^\]]*\]\s*$/.test(line)) break;
		const [, name, value] = /^([^=]+)=(.*)$/.exec(line) ?? [];
		if (name !== undefined && unquote(name) === key)
			found = unquote(value!);
	}
	return found === undefined
		? undefined
		: expandReferences(found, process.env, only, forwarded);
}

/**
 * @npmcli/config's ${NAME} replacement, which leaves an unset name as
 * written and a backslash-escaped one without its escape.
 */
function expandReferences(
	value: string,
	env: NodeJS.ProcessEnv,
	// Expands only these names, leaving every other reference and its
	// escapes as written.
	only: (name: string) => boolean = () => true,
	// The result goes to npm, which expands references again: a value
	// substituted here keeps any reference in it literal, as npm's one pass
	// would.
	forwarded = false,
): string {
	return value.replace(
		/(?<!\\)(\\*)\$\{([^${}]+)\}/g,
		(written, escapes: string, name: string) =>
			!only(name)
				? written
				: escapes.length % 2
					? written.slice((escapes.length + 1) / 2)
					: escapes.slice(escapes.length / 2) +
						(env[name] === undefined
							? `\${${name}}`
							: forwarded
								? env[name].replace(/\$\{/g, "\\${")
								: env[name]),
	);
}

/**
 * npm install's pick under a before cutoff (npm-pick-manifest): only
 * versions published by then take part, including the configured tag's, so
 * publishes and tag moves after the cutoff do not change the pick. npm view
 * applies no cutoff, so one read supplies the tags and the publication times
 * before the candidates are read.
 */
async function selectBefore(
	packageName: string,
	requirement: string,
	before: Date,
	appRoot?: URL,
): Promise<Selected | undefined> {
	const name = await configuredTagName(appRoot);
	const changed = () =>
		new RegistryChanged(
			`The npm registry changed while the "install" dependency strategy resolved ${packageName}@${requirement}. Run the build again.`,
		);
	const read = (request: string) =>
		requestMetadata<unknown>(
			packageName,
			request,
			appRoot,
			SELECTION_FIELDS,
		).then(selectionRows);
	// A version unpublished since it was listed leaves the others.
	const readTime = (version: string) =>
		requestMetadata<Record<string, string>>(
			packageName,
			version,
			appRoot,
			["time"],
		).catch((cause: unknown) => {
			throw cause instanceof RegistryNotFound
				? changed()
				: cause;
		});
	// npm view name@* reads the configured tag's row, with the packument's
	// tags and times once; a package without that tag reports E404.
	const head = await requestMetadata<unknown>(
		packageName,
		"*",
		appRoot,
		["version", "dist-tags", "time"],
	).then(
		(value) => selectionRows(value)[0],
		() => undefined,
	);
	let time = head?.time;
	const tags = head?.["dist-tags"];
	// npm-pick-manifest takes a version the times do not list as published
	// in time.
	const publishedBy = (version: string) => {
		const published = time?.[version];
		return (
			published === undefined ||
			Date.parse(published) <= before.getTime()
		);
	};
	let range = requirement;
	let tagTarget: string | undefined;
	// An explicit tag published after the cutoff falls back to the highest
	// earlier version below it.
	if (requirement !== "*" && isRegistryTag(requirement)) {
		const [row] = await read(requirement);
		tagTarget = row?.version;
		if (tagTarget === undefined) return undefined;
		time ??= await readTime(tagTarget);
		if (publishedBy(tagTarget))
			return { version: tagTarget, row, tagTarget };
		range = `<=${tagTarget}`;
	}
	// npm view name@* reads the configured tag's row, which names its version
	// when npm config cannot name the tag, as in some workspaces.
	const configured =
		name === undefined ? head?.version : tags?.[name];
	// npm view name@* reads the configured tag alone; npm view omits
	// prereleases from a range, so a prerelease tag target is read beside it.
	const candidates = range === "*" ? ">=0.0.0" : range;
	// semver collapses ">=0.0.0 || x" to "*", which leaves the prerelease out.
	const withPrerelease = (target: string) =>
		`${range === "*" ? ">=0.0.0-0" : range} || ${target}`;
	const beside = (target: string | undefined) =>
		target !== undefined &&
		semver.prerelease(target) &&
		(range === "*" ||
			semver.satisfies(target, range, { loose: true }))
			? target
			: undefined;
	const extra = beside(configured);
	let rows = await read(
		extra ? withPrerelease(extra) : candidates,
	).catch((cause: unknown) => {
		// A package with only a prerelease has no stable candidate to list. Any
		// other failure could hide candidates that npm would prefer.
		if (
			extra === undefined ||
			!(cause instanceof RegistryNotFound)
		)
			throw cause;
		return read(extra);
	});
	// The candidate rows carry the tags of the state they were read from; a
	// preferred version of another state could match neither.
	const tagsOf = (entries: readonly PublishedVersion[]) =>
		entries.find((row) => row["dist-tags"])?.["dist-tags"];
	let snapshot = tagsOf(rows);
	// Without the head read, the candidates' own tags can name a prerelease
	// that they leave out; a second read lists it if the tag still names it.
	const recovered =
		configured === undefined && name !== undefined
			? beside(snapshot?.[name])
			: undefined;
	if (recovered !== undefined) {
		rows = await read(withPrerelease(recovered));
		snapshot = tagsOf(rows);
		if (snapshot?.[name!] !== recovered) throw changed();
	}
	const naming = (entries: Record<string, string> | undefined) =>
		Object.keys(entries ?? {}).filter(
			(tag) =>
				(name === undefined || tag === name) &&
				(name !== undefined || entries![tag] === head?.version),
		);
	if (
		tags &&
		snapshot &&
		[...new Set([...naming(tags), ...naming(snapshot)])].some(
			(tag) => tags[tag] !== snapshot?.[tag],
		)
	)
		throw changed();
	// Times read after the candidates still date every candidate.
	if (!time && rows[0]?.version)
		time = await readTime(rows[0].version);
	rows = rows.filter(
		(row) => row.version && publishedBy(row.version),
	);
	const timed = rows.map((row) => ({ ...row, time }));
	// Without the head read, the candidates' own tags still name the
	// configured tag's target.
	const target =
		configured ??
		(name === undefined ? undefined : snapshot?.[name]);
	const version = npmSelection(
		packageName,
		range,
		timed,
		target !== undefined &&
			rows.some((row) => row.version === target)
			? target
			: undefined,
		before,
	);
	return version === undefined
		? undefined
		: {
				version,
				row: rows.find((row) => row.version === version),
				...(tagTarget === undefined ? {} : { tagTarget }),
			};
}

/** Selects a range or tag from selection fields only. */
/** A selected version and the candidate row its selection ranked. */
type Selected = {
	version: string;
	row?: PublishedVersion;
	// The target an explicitly requested tag named when it was read.
	tagTarget?: string;
};

async function selectRegistryVersion(
	packageName: string,
	requirement: string,
	appRoot?: URL,
): Promise<Selected | undefined> {
	// The configured tag's name is read once and only when a selection uses it.
	let name: Promise<string | undefined> | undefined;
	const tagName = () => (name ??= configuredTagName(appRoot));
	return selectCoherently(() =>
		selectOnce(packageName, requirement, tagName, appRoot),
	);
}

/** Selects again after reads that saw different registry states. */
async function selectCoherently(
	select: () => Promise<Selected | undefined>,
): Promise<Selected | undefined> {
	// Fresh reads usually see one registry state again after a tag moved.
	for (let attempt = 1; ; attempt++) {
		try {
			return await select();
		} catch (cause) {
			if (!(cause instanceof RegistryChanged) || attempt === 3)
				throw cause;
		}
	}
}

/** Not deprecated, with engines the function runtime satisfies. */
function usable(row: PublishedVersion): boolean {
	return !row.deprecated && enginesAllow(row);
}

/**
 * Whether the function runtime's Node and bundled npm satisfy a version's
 * engines. npm ranks versions by both, and removes an optional package that
 * rejects either, even without engine-strict.
 */
export function enginesAllow(row: {
	engines?: Record<string, string>;
}): boolean {
	const allows = (
		version: string | semver.SemVer,
		range?: string,
	) =>
		range === undefined ||
		semver.satisfies(version, range, {
			includePrerelease: true,
		});
	return (
		allows(FUNCTION_NODE_VERSION, row.engines?.node) &&
		allows(FUNCTION_NPM_VERSION, row.engines?.npm)
	);
}

async function selectOnce(
	packageName: string,
	requirement: string,
	tagName: () => Promise<string | undefined>,
	appRoot?: URL,
): Promise<Selected | undefined> {
	// npm's pick, with the candidate row it ranked.
	const chosen = (
		rows: readonly PublishedVersion[],
		tagged: string | undefined,
	): Selected | undefined => {
		const version = npmSelection(
			packageName,
			requirement,
			rows,
			tagged,
		);
		return version === undefined
			? undefined
			: {
					version,
					row: rows.find((row) => row.version === version),
				};
	};
	const name =
		requirement !== "*" && isRegistryTag(requirement)
			? undefined
			: await tagName();
	const read = (request: string) =>
		requestMetadata<unknown>(
			packageName,
			request,
			appRoot,
			SELECTION_FIELDS,
		).then(selectionRows);
	const changed = () =>
		new RegistryChanged(
			`The npm registry changed while the "install" dependency strategy resolved ${packageName}@${requirement}. Run the build again.`,
		);
	// The tags that named npm's configured version, read again in the snapshot
	// that supplies the candidates, so both come from one registry state.
	const inSnapshot = (
		configured: ConfiguredTag | undefined,
		rows: readonly PublishedVersion[],
	): string | undefined => {
		const tags = rows.find((entry) => entry["dist-tags"])?.[
			"dist-tags"
		];
		// With npm's configured tag name, the snapshot must show the same
		// value, including the tag's absence.
		if (
			name !== undefined &&
			tags &&
			(configured === undefined ||
				(configured.names.length === 1 &&
					configured.names[0] === name))
		) {
			// A tag whose target is no candidate, as when npm view found no
			// manifest for it, does not take part in the pick.
			if (
				configured === undefined &&
				tags[name] !== undefined &&
				!rows.some(({ version }) => version === tags[name])
			)
				return undefined;
			if (tags[name] !== configured?.version) throw changed();
			return configured?.version;
		}
		if (!configured || configured.names.length === 0 || !tags)
			return configured?.version;
		// Both tag reads agree. npm names only the version, not which of the
		// tags that shared it is configured, so each must still name it in the
		// snapshot; a tag that moved in between makes the reads run again.
		if (
			configured.names.some(
				(name) => tags[name] !== configured.version,
			)
		)
			throw changed();
		return configured.version;
	};
	// npm's configured tag, read again after the candidates: a tag that moved,
	// appeared or disappeared in between makes the reads incoherent.
	// The same version deprecated, or given other engines, since the
	// candidates were read makes the reads incoherent too.
	const disagrees = (
		fresh: ConfiguredTag | undefined,
		rows: readonly PublishedVersion[] | undefined,
	) => {
		const candidate =
			fresh?.row &&
			rows?.find(({ version }) => version === fresh.version);
		return (
			candidate !== undefined &&
			fresh?.row !== undefined &&
			// npm-pick-manifest ranks deprecation and engines separately.
			(Boolean(candidate.deprecated) !==
				Boolean(fresh.row.deprecated) ||
				enginesAllow(candidate) !== enginesAllow(fresh.row))
		);
	};
	const unchanged = async (
		configured: ConfiguredTag | undefined,
		rows?: readonly PublishedVersion[],
	) => {
		const fresh = await configuredTag(
			packageName,
			name,
			appRoot,
		);
		if (
			fresh?.version !== configured?.version ||
			disagrees(fresh, rows)
		)
			throw changed();
		return fresh;
	};
	// The configured tag as one snapshot of the candidates names it; npm view
	// omits prereleases from >=0.0.0, so a prerelease target is read beside them.
	const fromStableTags = async (tagName: string) => {
		const target = (rows: readonly PublishedVersion[]) =>
			rows.find((entry) => entry["dist-tags"])?.["dist-tags"]?.[
				tagName
			];
		let rows = await read(">=0.0.0");
		const head = target(rows);
		if (head !== undefined && semver.prerelease(head)) {
			rows = await read(`>=0.0.0-0 || ${head}`);
			// A tag that moved between the two reads makes them run again.
			if (target(rows) !== head) throw changed();
		}
		const tagged = target(rows);
		// npm-pick-manifest ignores a default tag whose version has no
		// manifest and picks from the other candidates.
		return chosen(
			rows,
			rows.some(({ version }) => version === tagged)
				? tagged
				: undefined,
		);
	};
	if (requirement !== "*") {
		// An explicit tag names its version; npm's configured tag plays no part.
		if (isRegistryTag(requirement))
			return chosen(await read(requirement), undefined);
		// With npm's configured tag name, the candidates' own tags still name
		// its version when npm view name fails.
		const probe = () =>
			configuredTag(packageName, name, appRoot).then(
				(tag) => ({ tag }),
				(cause: unknown) => {
					if (name === undefined) throw cause;
					return undefined;
				},
			);
		const before = await probe();
		const versions = await read(requirement);
		const after = before && (await probe());
		if (!before || !after) {
			const tagged = versions.find(
				(entry) => entry["dist-tags"],
			)?.["dist-tags"]?.[name!];
			// A tag target outside the candidates takes no part in the pick.
			return chosen(
				versions,
				versions.some(({ version }) => version === tagged)
					? tagged
					: undefined,
			);
		}
		// A confirmed in-range tag version that the candidates do not list
		// comes from a later registry state than the candidate read.
		const confirmed = after.tag?.version;
		if (
			confirmed !== before.tag?.version ||
			disagrees(after.tag, versions) ||
			(confirmed !== undefined &&
				satisfiesRequirement(packageName, requirement, {
					version: confirmed,
				}) &&
				!versions.some(({ version }) => version === confirmed))
		)
			throw changed();
		return chosen(versions, inSnapshot(before.tag, versions));
	}
	// npm view name@* reads the configured tag's version. When that read
	// fails, npm view name tells an absent tag (E404) from another failure.
	const versions = await read("*").catch(() => undefined);
	const row = versions?.length === 1 ? versions[0] : undefined;
	// With npm's configured tag name, the stable rows' own tags still name its
	// version when npm view name fails too.
	let unread = false;
	const configured =
		versions === undefined
			? await configuredTag(packageName, name, appRoot).catch(
					(cause: unknown) => {
						if (name === undefined) throw cause;
						unread = true;
						return undefined;
					},
				)
			: row?.version === undefined
				? undefined
				: configuredFrom(row.version, row["dist-tags"], name);
	if (unread) return fromStableTags(name!);
	const head = configured?.version;
	// npm view omits prereleases from >=0.0.0, so a prerelease tag target is
	// requested beside the stable rows; semver collapses ">=0.0.0 || x" to "*".
	let stable: PublishedVersion[];
	try {
		stable = await read(
			head && semver.prerelease(head)
				? `>=0.0.0-0 || ${head}`
				: ">=0.0.0",
		);
	} catch (cause) {
		// npm-pick-manifest takes a usable configured tag without reading
		// other versions; a fresh read must confirm it, also when the first
		// wildcard read failed.
		// The fresh reads below decide usability: a deprecation can be lifted
		// in between, and the final check still rejects one that stays.
		if (head) {
			// The configured tag must still name the version npm would take,
			// and that version must still be usable when the fallback returns.
			// A confirming tag read that fails leaves the final wildcard read
			// to confirm the same usable version; a moved tag still retries.
			const fresh = await unchanged(configured).catch(
				(failure: unknown) => {
					if (failure instanceof RegistryChanged) throw failure;
					return undefined;
				},
			);
			const again = await read("*").catch(() => undefined);
			// When npm view name@* fails again, the confirming read's own row
			// shows whether the version is still usable.
			const current =
				again === undefined
					? fresh?.row
					: again.length === 1
						? again[0]
						: undefined;
			// A tag that moved by the final read makes the reads run again.
			if (
				current?.version !== undefined &&
				current.version !== head
			)
				throw changed();
			if (current?.version === head && usable(current))
				return { version: head, row: current };
		}
		throw cause;
	}
	// With npm's configured tag name, the stable rows' own tags still name its
	// version when the confirming npm view name fails, as on the other paths.
	const confirmed = await unchanged(configured, stable).then(
		() => true,
		(cause: unknown) => {
			if (cause instanceof RegistryChanged || name === undefined)
				throw cause;
			return false;
		},
	);
	// Without a confirming read, a fresh candidate snapshot names the
	// configured version, reading a prerelease target beside it.
	if (!confirmed) return fromStableTags(name!);
	const tagged = inSnapshot(configured, stable);
	if (
		tagged !== undefined &&
		!stable.some(({ version }) => version === tagged)
	)
		throw changed();
	return chosen(stable, tagged);
}

interface ConfiguredTag {
	version: string;
	/** The dist-tags that named this version when npm selected it. */
	names: string[];
	/** The version's selection fields from the same read. */
	row?: PublishedVersion;
}

/**
 * The configured tag behind the version npm view reported. With npm's
 * configured tag name, only that dist-tag counts, and a name that is no
 * dist-tag, such as a range-like 1.2, selects nothing: npm install then picks
 * from the requested range. Without a name that agrees with npm view, every
 * dist-tag naming the version may be the configured one.
 */
function configuredFrom(
	version: string,
	tags: Record<string, string> | undefined,
	name?: string,
): ConfiguredTag | undefined {
	// Without dist-tags, no tag can name the version npm reported: npm view
	// matched the configured value as a range, which npm install ignores.
	if (!tags) return undefined;
	if (name !== undefined && tags) {
		if (tags[name] === version)
			return { version, names: [name] };
		if (!Object.hasOwn(tags, name)) return undefined;
	}
	const names = Object.entries(tags ?? {})
		.filter(([, value]) => value === version)
		.map(([tag]) => tag);
	// A version no dist-tag names came from npm view reading a range-like tag
	// such as 1.2; npm install finds no dist-tag by that name.
	if (names.length === 0 && tags && Object.keys(tags).length > 0)
		return undefined;
	return { version, names };
}

/**
 * npm's configured tag name, as npm config reports it for the project. Some
 * workspace configurations reject npm config at the root; the selection then
 * infers the tag from npm view alone.
 */
async function configuredTagName(
	appRoot?: URL,
): Promise<string | undefined> {
	try {
		const { stdout } = await runNpm(
			["config", "get", "tag"],
			appRoot,
		);
		// npm keeps any configured value, even one that is no valid dist-tag
		// name such as ^1.0.0; only a one-word answer is npm config's own.
		const name = stdout.trim();
		return name !== "" &&
			!/\s/.test(name) &&
			!/^[[{"]/.test(name)
			? name
			: undefined;
	} catch {
		return undefined;
	}
}

/** npm view --json unwraps rows to a bare value when the first row has one field. */
function selectionRows(value: unknown): PublishedVersion[] {
	return [value]
		.flat()
		.map((entry) =>
			typeof entry === "string"
				? { version: entry }
				: (entry as PublishedVersion),
		);
}

/**
 * Reads the version npm's configured tag selects, as npm install prefers it
 * inside a range. npm view applies the project's configuration, including
 * workspace settings and environment overrides, as npm install does.
 */
async function configuredTag(
	packageName: string,
	name: string | undefined,
	appRoot?: URL,
): Promise<ConfiguredTag | undefined> {
	// npm rejects dist-tag names that are semver ranges, so a configured value
	// such as * or 1.2 names no tag: npm install picks from the range alone.
	if (
		name !== undefined &&
		semver.validRange(name, { loose: true }) !== null
	)
		return undefined;
	let stdout: string;
	try {
		({ stdout } = await runNpm(
			[
				"view",
				"--json",
				"--",
				packageName,
				"version",
				"dist-tags",
				"deprecated",
				"engines",
			],
			appRoot,
		));
	} catch (cause) {
		// npm reports a configured tag the package lacks as E404, and npm
		// install then selects from the range alone.
		const output = (cause as { stdout?: unknown }).stdout;
		try {
			const { error } = JSON.parse(
				typeof output === "string" ? output : "",
			) as { error?: { code?: unknown } };
			if (error?.code === "E404") return undefined;
		} catch {
			// Unreadable output is reported below.
		}
		throw new Error(
			`The "install" dependency strategy cannot read the configured npm tag of "${packageName}". Check npm configuration and network access and try again.`,
		);
	}
	// npm prints nothing when the package has no tag named latest.
	if (stdout.trim() === "") return undefined;
	let row: unknown;
	try {
		row = JSON.parse(stdout);
	} catch {
		row = undefined;
	}
	// A configured tag such as 1.2 reads as a range in npm view, which lists
	// every version it matches; npm install finds no dist-tag by that name and
	// selects from the requested range alone.
	// npm 12 wraps even one row in an array.
	if (Array.isArray(row)) {
		if (row.length !== 1) return undefined;
		row = row[0];
	}
	// npm prints a lone version when the package has no dist-tags to show.
	if (typeof row === "string") row = { version: row };
	const {
		version,
		"dist-tags": tags,
		deprecated,
		engines,
	} = (row ?? {}) as {
		version?: unknown;
		"dist-tags"?: Record<string, string>;
		deprecated?: PublishedVersion["deprecated"];
		engines?: PublishedVersion["engines"];
	};
	if (typeof version !== "string")
		throw new Error(
			`The "install" dependency strategy cannot read the configured npm tag of "${packageName}". Check npm configuration and network access and try again.`,
		);
	const configured = configuredFrom(version, tags, name);
	return (
		configured && {
			...configured,
			row: { version, "dist-tags": tags, deprecated, engines },
		}
	);
}

/** npm would install no version: its cutoff rules out every matching one. */
export class NoEligibleVersion extends Error {}

/** npm view's E404: the registry serves no such package or version. */
export class RegistryNotFound extends NoEligibleVersion {}

async function requestMetadata<T>(
	packageName: string,
	requirement: string,
	appRoot?: URL,
	fields: readonly string[] = [],
): Promise<T> {
	const message = `The "install" dependency strategy cannot resolve the runtime package "${packageName}@${requirement}" from the configured npm registry. Check npm configuration and network access and try again.`;
	let empty = false;
	try {
		const { stdout } = await runNpm(
			[
				"view",
				"--json",
				"--",
				`${packageName}@${requirement}`,
				...fields,
			],
			appRoot,
		);
		// npm 10.9.0 succeeds without output for a missing latest tag.
		empty = stdout.trim() === "";
		return JSON.parse(stdout) as T;
	} catch (cause) {
		// npm's diagnostics may include private configuration; keep credentials
		// out of build errors, but keep the registry's E404 apart from a failure.
		const output = (cause as { stdout?: unknown }).stdout;
		let code: unknown;
		try {
			code =
				typeof output === "string"
					? (
							JSON.parse(output) as {
								error?: { code?: unknown };
							}
						).error?.code
					: undefined;
		} catch {
			code = undefined;
		}
		throw empty || code === "E404"
			? new RegistryNotFound(message)
			: new Error(message);
	}
}

function extractLicenseIdentifier(
	license: unknown,
): string | undefined {
	if (typeof license === "string") return license;
	if (Array.isArray(license)) {
		const types = license
			.map((entry) =>
				typeof entry === "string"
					? entry
					: typeof entry === "object" &&
						  entry !== null &&
						  "type" in entry
						? (entry as { type?: unknown }).type
						: undefined,
			)
			.filter(
				(entry): entry is string => typeof entry === "string",
			);
		return types.length ? types.join(" OR ") : undefined;
	}
	if (
		typeof license === "object" &&
		license !== null &&
		"type" in license
	) {
		const type = (license as { type?: unknown }).type;
		return typeof type === "string" ? type : undefined;
	}
	return undefined;
}
