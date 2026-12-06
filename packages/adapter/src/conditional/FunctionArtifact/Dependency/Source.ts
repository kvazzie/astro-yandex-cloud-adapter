import { createHash } from "node:crypto";
import {
	type FileHandle,
	lstat,
	open,
	readdir,
	readlink,
	realpath,
	stat,
} from "node:fs/promises";
import { constants, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import {
	basename,
	dirname,
	join,
	relative,
	isAbsolute,
	resolve,
} from "node:path";
import { fileURLToPath } from "node:url";

import type { PackageJson } from "pkg-types";
import semver from "semver";
import { parse as parseYaml } from "yaml";
import {
	type ApplicationOverrides,
	applicationDependencyRequirement,
	declared,
} from "./.overrides.ts";
import {
	isRegistryAlias,
	normalizeBundleDependencies,
	parseRegistryRequirement,
	satisfiesRequirement,
} from "./Registry.ts";

export interface InstalledSource {
	version: string;
	registryName?: string;
	directory: string;
	location: string;
	local: boolean;
	manifest: PackageJson;
}

export function stripJsonBom(source: string): string {
	return source.replace(/^\uFEFF/, "");
}

const catalogFields = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
] as const;

/** Reads the catalog maps of the nearest pnpm-workspace.yaml above a directory. */
async function readPnpmCatalogs(
	start: string,
): Promise<Map<string, Map<string, string>> | undefined> {
	for (let directory = start; ; directory = dirname(directory)) {
		let source: string | undefined;
		try {
			source = await readFileText(
				join(directory, "pnpm-workspace.yaml"),
			);
		} catch (cause) {
			if (
				!["ENOENT", "ENOTDIR"].includes(
					(cause as NodeJS.ErrnoException).code ?? "",
				)
			)
				throw cause;
		}
		if (source !== undefined) {
			let workspace: unknown;
			try {
				workspace = parseYaml(source);
			} catch (cause) {
				throw new Error(
					`${join(directory, "pnpm-workspace.yaml")} is not valid YAML.`,
					{ cause },
				);
			}
			const record = (value: unknown) =>
				typeof value === "object" &&
				value !== null &&
				!Array.isArray(value)
					? (value as Record<string, unknown>)
					: {};
			// pnpm requires string versions; other entries cannot resolve a requirement.
			const entries = (value: unknown) =>
				new Map(
					Object.entries(record(value)).flatMap(
						([name, version]) =>
							typeof version === "string"
								? [[name, version] as const]
								: [],
					),
				);
			const catalogs = new Map<string, Map<string, string>>();
			const root = record(workspace);
			for (const [name, catalog] of Object.entries(
				record(root.catalogs),
			))
				catalogs.set(name, entries(catalog));
			if (root.catalog !== undefined)
				catalogs.set("default", entries(root.catalog));
			return catalogs;
		}
		if (dirname(directory) === directory) return undefined;
	}
}

/** pnpm replaces catalog: requirements with their workspace catalog entry. */
export async function resolvePnpmCatalogs(
	manifest: PackageJson | undefined,
	path: string,
): Promise<PackageJson | undefined> {
	if (
		!manifest ||
		!catalogFields.some((field) =>
			Object.values(manifest[field] ?? {}).some(
				(value) =>
					typeof value === "string" &&
					value.startsWith("catalog:"),
			),
		)
	)
		return manifest;
	const catalogs = await readPnpmCatalogs(dirname(path));
	if (!catalogs) return manifest;
	const resolved: PackageJson = { ...manifest };
	for (const field of catalogFields) {
		const requirements = manifest[field];
		if (!requirements) continue;
		resolved[field] = Object.fromEntries(
			Object.entries(requirements).map(([name, value]) => [
				name,
				typeof value === "string" && value.startsWith("catalog:")
					? (catalogs
							.get(value.slice("catalog:".length) || "default")
							?.get(name) ?? value)
					: value,
			]),
		);
	}
	return resolved;
}

async function readManifest(
	path: string,
): Promise<PackageJson | undefined> {
	try {
		// Provenance scans read manifests the artifact never uses, so a pipe
		// with no writer must fail here instead of blocking.
		return await resolvePnpmCatalogs(
			JSON.parse(
				stripJsonBom(await readFileText(path)),
			) as PackageJson,
			path,
		);
	} catch (cause) {
		if (
			["ENOENT", "ENOTDIR"].includes(
				(cause as NodeJS.ErrnoException).code ?? "",
			)
		)
			return undefined;
		throw new Error(
			`Cannot read dependency metadata at ${path}.`,
			{ cause },
		);
	}
}

/** Inspects a placement constraint without selecting or validating runtime package contents. */
export async function readInstalledBindingPath(
	base: URL | string,
	name: string,
): Promise<string | undefined> {
	for (const modules of createRequire(base).resolve.paths(
		`${name}/package.json`,
	) ?? []) {
		try {
			const candidate = await realpath(join(modules, name));
			if ((await stat(candidate)).isDirectory())
				return candidate;
		} catch (cause) {
			if (
				!["ENOENT", "ENOTDIR"].includes(
					(cause as NodeJS.ErrnoException).code ?? "",
				)
			)
				throw cause;
		}
	}
	return undefined;
}

/** Reads which package manager wrote the node_modules directory holding an installation. */
export async function readInstallationManagers(
	appManifestPath: string,
): Promise<
	(installedLocation: string) =>
		| {
				directory: string;
				directories: readonly string[];
				manager: "npm" | "pnpm";
		  }
		| undefined
> {
	const inherited = new Map<string, "npm" | "pnpm">();
	// A pnpm virtual store outside node_modules, such as the global virtual
	// store, holds the slots of the node_modules folders that link to it,
	// nearest first; each keeps its own lockfile.
	const stores = new Map<string, string[]>();
	for (const modules of createRequire(
		appManifestPath,
	).resolve.paths("package.json") ?? []) {
		for (const [marker, manager] of [
			[".modules.yaml", "pnpm"],
			[".package-lock.json", "npm"],
		] as const) {
			try {
				if (!(await stat(join(modules, marker))).isFile())
					continue;
				inherited.set(modules, manager);
				if (manager === "pnpm") {
					// Unreadable metadata names no store; it still marks pnpm.
					const { virtualStoreDir } = ((await readModulesYaml(
						modules,
					)) ?? {}) as { virtualStoreDir?: unknown };
					const configured =
						typeof virtualStoreDir === "string"
							? resolve(modules, virtualStoreDir)
							: undefined;
					const store =
						configured &&
						(await realpath(configured).catch(() => configured));
					if (store)
						stores.set(store, [
							...(stores.get(store) ?? []),
							modules,
						]);
				}
				break;
			} catch (cause) {
				if (
					!["ENOENT", "ENOTDIR"].includes(
						(cause as NodeJS.ErrnoException).code ?? "",
					)
				)
					throw cause;
			}
		}
	}
	const contains = (directory: string, location: string) => {
		const path = relative(directory, location);
		return (
			path !== "" &&
			path !== ".." &&
			!path.startsWith("../") &&
			!path.startsWith("..\\") &&
			!isAbsolute(path)
		);
	};
	// The most specific folder decides: a pnpm store inside an npm
	// node_modules holds pnpm's slots.
	return (installedLocation) => {
		let match:
			| {
					base: string;
					directories: readonly string[];
					manager: "npm" | "pnpm";
			  }
			| undefined;
		const consider = (
			base: string,
			directories: readonly string[],
			manager: "npm" | "pnpm",
		) => {
			if (
				contains(base, installedLocation) &&
				(match === undefined || base.length > match.base.length)
			)
				match = { base, directories, manager };
		};
		for (const [modules, manager] of inherited)
			consider(modules, [modules], manager);
		for (const [store, modules] of stores)
			consider(store, modules, "pnpm");
		return (
			match && {
				directory: match.directories[0]!,
				directories: match.directories,
				manager: match.manager,
			}
		);
	};
}

/**
 * Reads npm's hidden lockfile entry for an installed package. npm writes it on
 * every install, including with --no-package-lock, to record its actual tree.
 */
/** The package name of a node_modules slot: its last segment, with any scope. */
function slotName(location: string): string {
	const parts = location.split("/");
	const name = parts.at(-1) ?? "";
	const scope = parts.at(-2);
	return scope?.startsWith("@") ? `${scope}/${name}` : name;
}

/**
 * npm 10.9's assertNoNewer for its hidden lockfile: every package folder
 * under node_modules, followed through links, must have a row and be no newer
 * than the lockfile, and every row must name a folder that exists.
 */
async function assertNoNewer(
	root: string,
	packages: Record<string, unknown>,
	lockTime: number,
): Promise<void> {
	const seen = new Set<string>();
	const key = (path: string) =>
		relative(root, path).replaceAll("\\", "/");
	const visit = async (directory: string): Promise<void> => {
		const base = basename(directory);
		const isModules =
			directory !== root && base === "node_modules";
		const isScope = directory !== root && base.startsWith("@");
		const parent =
			directory === root || isModules || isScope
				? directory
				: join(directory, "node_modules");
		seen.add(key(directory));
		let entries: {
			name: string;
			directory: boolean;
			link: boolean;
		}[];
		if (directory === root)
			entries = [
				{ name: "node_modules", directory: true, link: false },
			];
		else {
			if ((await stat(directory)).mtime.getTime() > lockTime)
				throw new Error(`out of date: ${key(directory)}`);
			if (!isScope && !isModules && !packages[key(directory)])
				throw new Error(
					`missing from lockfile: ${key(directory)}`,
				);
			entries = (
				await readdir(parent, { withFileTypes: true }).catch(
					() => [],
				)
			).map((entry) => ({
				name: entry.name,
				directory: entry.isDirectory(),
				link: entry.isSymbolicLink(),
			}));
		}
		await Promise.all(
			entries.map(async (entry) => {
				const child = join(parent, entry.name);
				if (entry.directory && !entry.name.startsWith("."))
					await visit(child);
				else if (entry.link) {
					const target = resolve(parent, await readlink(child));
					const linked = await stat(target).catch(
						() => undefined,
					);
					seen.add(key(child));
					if (linked?.isDirectory() && !seen.has(key(target)))
						await visit(target);
				}
			}),
		);
	};
	await visit(root);
	for (const location of Object.keys(packages))
		if (!seen.has(location))
			throw new Error(`missing from node_modules: ${location}`);
}

export function createNpmOriginReader() {
	type Entries = Record<
		string,
		{
			name?: string;
			version?: string;
			resolved?: string;
			[field: string]: unknown;
		}
	>;
	const locks = new Map<
		string,
		Promise<{ entries: Entries; time: number } | undefined>
	>();
	const read = async (directory: string) => {
		const path = join(
			directory,
			"node_modules",
			".package-lock.json",
		);
		let handle: FileHandle | undefined;
		try {
			// Rows and timestamp come from one unchanged file, as npm judges
			// whether the recorded tree is current by that timestamp.
			// A non-blocking handle keeps a pipe at the path from waiting for
			// a writer; npm writes a regular file there.
			handle = await open(
				path,
				constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
			);
			const before = await handle.stat();
			if (!before.isFile()) return undefined;
			const text = await handle.readFile("utf8");
			const after = await handle.stat();
			// npm writes the file anew; the path must still name the file read.
			const current = await stat(path);
			if (
				before.mtimeMs !== after.mtimeMs ||
				before.size !== after.size ||
				current.ino !== after.ino ||
				current.dev !== after.dev
			)
				return undefined;
			const lock = JSON.parse(stripJsonBom(text)) as {
				packages?: Entries;
			} | null;
			if (!lock?.packages) return undefined;
			// npm allows 10 ms of jitter when comparing package folders to it.
			const time = after.mtime.getTime() + 10;
			// npm discards the whole hidden lockfile unless it still describes
			// every installed package folder.
			await assertNoNewer(directory, lock.packages, time);
			return { entries: lock.packages, time };
		} catch {
			// npm reads the actual tree when its hidden lockfile is unavailable.
			return undefined;
		} finally {
			await handle?.close();
		}
	};
	return async (
		location: string,
		manifest: { name?: string; version?: string },
	): Promise<
		| {
				resolved: string;
				directory: string;
				/** npm's full row for the installed package. */
				entry: Record<string, unknown>;
		  }
		| undefined
	> => {
		let directory = dirname(location);
		while (true) {
			let lock = locks.get(directory);
			if (!lock) {
				lock = read(directory);
				locks.set(directory, lock);
			}
			const key = relative(directory, location).replaceAll(
				"\\",
				"/",
			);
			const loaded = await lock;
			const entry = loaded?.entries[key];
			if (entry) {
				// Like npm, ignore a row for a folder changed after the lockfile,
				// and one that names a different package or version.
				// npm records a link without its version; the target folder's
				// own row names the package and version.
				const target =
					entry.link === true &&
					typeof entry.resolved === "string"
						? loaded.entries[entry.resolved]
						: undefined;
				const identity = target ?? entry;
				// A regular row does not describe a slot that is now a link.
				if (
					!target &&
					entry.link !== true &&
					(await lstat(location).then(
						(info) => info.isSymbolicLink(),
						() => false,
					))
				)
					return undefined;
				// A link row describes the folder it records; a slot relinked to
				// another folder since then is not that row's.
				if (
					target &&
					(await realpath(location).catch(() => location)) !==
						(await realpath(
							resolve(directory, entry.resolved as string),
						).catch(() => undefined))
				)
					return undefined;
				const recordedName =
					identity.name ??
					slotName(target ? (entry.resolved as string) : key);
				const changed = await stat(location).then(
					({ mtimeMs }) => mtimeMs > loaded.time,
					() => true,
				);
				// npm omits a registry row's resolved URL, but keeps its
				// integrity, with omit-lockfile-registry-resolved; "" names that
				// registry origin. A row with neither, such as an extraneous
				// folder's, names no origin.
				const resolved =
					typeof entry.resolved === "string"
						? entry.resolved
						: entry.resolved === undefined &&
							  typeof entry.integrity === "string" &&
							  entry.extraneous !== true
							? ""
							: undefined;
				return !changed &&
					recordedName === manifest.name &&
					identity.version === manifest.version &&
					resolved !== undefined
					? { resolved, directory, entry }
					: undefined;
			}
			const parent = dirname(directory);
			if (parent === directory) return undefined;
			directory = parent;
		}
	};
}

/**
 * pnpm's .modules.yaml metadata. A file pnpm did not finish writing, or one
 * edited by hand, describes nothing, as when it is absent.
 */
async function readModulesYaml(
	modules: string,
): Promise<unknown> {
	let text: string | false;
	try {
		text = await readRegularFile(join(modules, ".modules.yaml"));
	} catch {
		// An unreadable marker still names pnpm, without its metadata.
		return undefined;
	}
	if (text === false) return undefined;
	try {
		return parseYaml(text);
	} catch {
		return undefined;
	}
}

/**
 * Reads a package manager's metadata file through one non-blocking handle:
 * false for a path that is no regular file, such as a pipe with no writer.
 */
async function readRegularFile(
	path: string | URL,
): Promise<string | false> {
	const read = await readRegularFileWithTime(path);
	return read === false ? false : read.text;
}

/** Reads a regular file; any other path, such as a pipe, is an error. */
export async function readFileText(
	path: string | URL,
): Promise<string> {
	const text = await readRegularFile(path);
	if (text === false) throw new Error("Not a regular file.");
	return text;
}

/** A regular file's bytes, or null for any other path, such as a pipe. */
export async function readRegularBytes(
	path: string | URL,
): Promise<Buffer | null> {
	const handle = await open(
		path,
		constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
	);
	try {
		return (await handle.stat()).isFile()
			? await handle.readFile()
			: null;
	} finally {
		await handle.close();
	}
}

/**
 * Reads a regular file and the modification time of those same contents
 * through one handle, so a replacement in between cannot pair them wrongly.
 * A file rewritten in place during the read is marked changed: its contents
 * may be newer than the time taken before reading.
 */
async function readRegularFileWithTime(
	path: string | URL,
): Promise<
	{ text: string; mtimeMs: number; changed: boolean } | false
> {
	const handle = await open(
		path,
		constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
	);
	try {
		const before = await handle.stat();
		if (!before.isFile()) return false;
		const text = await handle.readFile("utf8");
		const after = await handle.stat();
		return {
			text,
			mtimeMs: after.mtimeMs,
			changed:
				before.mtimeMs !== after.mtimeMs ||
				before.size !== after.size,
		};
	} finally {
		await handle.close();
	}
}

/** pnpm's hoisted folders per lockfile key, skipping malformed entries. */
function hoistedLocations(value: unknown): [string, string][] {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value)
	)
		return [];
	return Object.entries(value).flatMap(([key, locations]) =>
		Array.isArray(locations)
			? locations
					.filter(
						(location): location is string =>
							typeof location === "string",
					)
					.map((location) => [key, location] as [string, string])
			: [],
	);
}

/** Maps pnpm's hoisted folders to the lockfile keys installed in them. */
export async function readPnpmHoistedLocators(
	modules: string,
): Promise<ReadonlyMap<string, string>> {
	const metadata = (await readModulesYaml(modules)) as {
		hoistedLocations?: Record<string, string[]>;
	} | null;
	return new Map(
		hoistedLocations(metadata?.hoistedLocations).map(
			([key, location]) =>
				[resolve(dirname(modules), location), key] as const,
		),
	);
}

/** pnpm 10's virtual store directory name for a lockfile key (dependency-path). */
function pnpmStoreName(key: string, maxLength: number): string {
	let path = key;
	if (!path.startsWith("file:")) {
		if (path.startsWith("/")) path = path.slice(1);
		const at = path.indexOf("@", 1);
		if (at !== -1)
			path = `${path.slice(0, at)}@${path.slice(at + 1)}`;
	} else path = path.replace(":", "+");
	let name = path.replace(/[\\/:*?"<>|#]/g, "+");
	if (name.includes("("))
		name = name.replace(/\)$/, "").replace(/\)\(|\(|\)/g, "_");
	// pnpm uses substring, which clamps a negative prefix length to zero.
	return name.length > maxLength ||
		(name !== name.toLowerCase() && !name.startsWith("file+"))
		? `${name.substring(0, maxLength - 33)}_${createHash("sha256").update(name).digest("hex").slice(0, 32)}`
		: name;
}

/**
 * Whether pnpm patched the package a lockfile key names: a patch_hash group
 * of its own, not one inside a peer's suffix.
 */
export function pnpmPatched(key: string): boolean {
	let depth = 0;
	let start = -1;
	for (let index = 0; index < key.length; index++) {
		if (key[index] === "(") {
			if (depth === 0) start = index + 1;
			depth++;
		} else if (key[index] === ")") {
			depth--;
			if (depth === 0 && key.startsWith("patch_hash=", start))
				return true;
		}
	}
	return false;
}

/** Removes a lockfile key's peer suffix, as pnpm's dependency-path does. */
export function withoutPeers(key: string): string {
	let depth = 0;
	for (let index = key.length - 1; index >= 0; index--) {
		if (key[index] === ")") depth++;
		else if (key[index] === "(") {
			depth--;
			if (depth === 0 && key[index - 1] !== ")")
				return key.slice(0, index);
		} else if (depth === 0) break;
	}
	return key;
}

/** Reads the installed pnpm tree's ownership evidence for optional local edges. */
/**
 * A remote tarball URL as pnpm 10.33.2 records it: parsed as a WHATWG URL,
 * so the host is lowercase and "." segments are gone (probe), while npm
 * records the requested spelling.
 */
export function pnpmTarballUrl(url: string): string {
	try {
		return new URL(url).href;
	} catch {
		return url;
	}
}

/**
 * A package whose locked edges are read: an installed folder, or the lockfile
 * key of one pnpm skipped.
 */
export interface PnpmOwner {
	key?: string;
	directory?: string;
	location?: string;
	name: string;
	version: string;
}

/** A registry version in pnpm's installed lockfile. */
export interface PnpmPin {
	key: string;
	name: string;
	version: string;
	patched: boolean;
	integrity?: string;
}

/** A workspace: request: the workspace project's name and its range. */
export interface PnpmWorkspaceRequest {
	workspace: string;
	range?: string;
}

export async function readPnpmLocalBindings(modules: string) {
	for (let attempt = 1; ; attempt++) {
		const read = await readPnpmLocalBindingsOnce(
			modules,
			attempt === 3,
		);
		if (read) return read;
	}
}

/**
 * One read of an installation's pnpm metadata, or undefined when pnpm
 * rewrote its layout meanwhile; the last attempt keeps no lockfile then.
 */
async function readPnpmLocalBindingsOnce(
	modules: string,
	last: boolean,
) {
	// pnpm rewrites its layout and lockfile together; both must come from
	// one install.
	const layout = join(modules, ".modules.yaml");
	const initialLayout = await fileIdentity(layout);
	let metadata = (await readModulesYaml(modules)) as {
		nodeLinker?: string;
		virtualStoreDir?: string;
		virtualStoreDirMaxLength?: number | string;
		hoistedLocations?: Record<string, string[]>;
	} | null;
	// Installed folders are real paths; so is a store reached through a link.
	const configuredStore = resolve(
		modules,
		typeof metadata?.virtualStoreDir === "string"
			? metadata.virtualStoreDir
			: ".pnpm",
	);
	const virtualStore = await realpath(configuredStore).catch(
		() => configuredStore,
	);
	// Lockfile references are relative to the directory holding node_modules.
	const lockRoot = dirname(modules);
	type PnpmLock = {
		packages?: Record<
			string,
			{
				version?: string;
				resolution?: {
					directory?: string;
					integrity?: string;
					tarball?: string;
					gitHosted?: boolean;
					type?: string;
					repo?: string;
					commit?: string;
					path?: string;
				};
				peerDependencies?: Record<string, string>;
				peerDependenciesMeta?: Record<
					string,
					{ optional?: boolean }
				>;
			}
		>;
		importers?: Record<string, Edges>;
		snapshots?: Record<string, Edges>;
		overrides?: unknown;
	} | null;
	type Edges = {
		dependencies?: Record<string, string | { version?: string }>;
		devDependencies?: Record<
			string,
			string | { version?: string }
		>;
		optionalDependencies?: Record<
			string,
			string | { version?: string }
		>;
	};
	// A lockfile with the time of the contents read; null contents describe
	// nothing, and undefined means there is no lockfile.
	const readLock = async (
		path: string,
	): Promise<
		{ lock: PnpmLock | null; mtimeMs: number } | undefined
	> => {
		try {
			const read = await readRegularFileWithTime(path);
			// A pipe or device where pnpm writes its lockfile describes nothing.
			if (read === false)
				return { lock: null, mtimeMs: -Infinity };
			// pnpm is rewriting this lockfile now, so it is the newest record,
			// but the contents read may mix two versions.
			if (read.changed) return { lock: null, mtimeMs: Infinity };
			// A lockfile pnpm did not finish writing describes nothing.
			try {
				return {
					lock: parseYaml(read.text) as PnpmLock,
					mtimeMs: read.mtimeMs,
				};
			} catch {
				return { lock: null, mtimeMs: read.mtimeMs };
			}
		} catch (cause) {
			// A file where pnpm keeps its folder leaves no lockfile either, and
			// one the build cannot read is no evidence: an edge that needs it
			// gets no binding, while registry pins proceed.
			const code = (cause as NodeJS.ErrnoException).code ?? "";
			if (
				!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(code)
			)
				throw cause;
			if (code === "EACCES" || code === "EPERM")
				// An unreadable lockfile still competes by its time, so it can
				// hide an older one without supplying evidence itself.
				try {
					return {
						lock: null,
						mtimeMs: (await stat(path)).mtimeMs,
					};
				} catch {
					return undefined;
				}
			return undefined;
		}
	};
	// pnpm 10.34.9 keeps the project's current lockfile in node_modules/.pnpm
	// beside any other virtual store; older versions kept it in the store.
	// When both exist, the one pnpm wrote last describes the current install;
	// the other is left from a different version's layout.
	const storePath = join(virtualStore, "lock.yaml");
	const projectPath = join(modules, ".pnpm", "lock.yaml");
	let storeLock: Awaited<ReturnType<typeof readLock>>;
	let projectLock: typeof storeLock;
	// Which files stand at the lockfile paths; a replaced file can keep its
	// time, and a handle still open on it describes the old one.
	const standing = async () =>
		JSON.stringify([
			// The store a link names can change without either lockfile.
			await realpath(configuredStore).catch(
				() => configuredStore,
			),
			...(await Promise.all(
				[...new Set([storePath, projectPath])].map(fileIdentity),
			)),
		]);
	for (let read = 1; ; read++) {
		// The reads describe the install only while pnpm replaces no lockfile.
		const before = await standing();
		storeLock = await readLock(storePath);
		projectLock =
			projectPath === storePath
				? undefined
				: await readLock(projectPath);
		if ((await standing()) === before) {
			// A store that moved since it was resolved needs a fresh read.
			if (
				(await realpath(configuredStore).catch(
					() => configuredStore,
				)) === virtualStore
			)
				break;
			if (!last) return undefined;
		} else if (read < 3) continue;
		// pnpm keeps writing, so no record describes the install.
		storeLock = { lock: null, mtimeMs: Infinity };
		projectLock = undefined;
		break;
	}
	// A layout written meanwhile may belong to another lockfile.
	if ((await fileIdentity(layout)) !== initialLayout) {
		if (!last) return undefined;
		// pnpm keeps writing: neither its layout nor a lockfile describes the
		// install.
		metadata = null;
		storeLock = { lock: null, mtimeMs: Infinity };
		projectLock = undefined;
	}
	// The newer record decides, even when pnpm did not finish writing it: an
	// older lockfile is no evidence for the current install.
	const current =
		storeLock !== undefined &&
		projectLock !== undefined &&
		projectLock.mtimeMs < storeLock.mtimeMs
			? storeLock
			: (projectLock ?? storeLock);
	const lock = current?.lock ?? null;
	// The global virtual store, <storeDir>/links, names each store folder by
	// a graph hash and keeps no lockfile. The hoisted linker never uses it.
	const storeDir = (metadata as { storeDir?: unknown } | null)
		?.storeDir;
	const outside = relative(modules, virtualStore);
	const global =
		metadata?.nodeLinker !== "hoisted" &&
		(typeof storeDir === "string"
			? virtualStore ===
				(await realpath(join(storeDir, "links")).catch(() =>
					join(storeDir, "links"),
				))
			: storeLock === undefined &&
				(/^\.\.(?:[\\/]|$)/.test(outside) ||
					isAbsolute(outside)));
	const snapshots = (lock?.snapshots ?? {}) as Record<
		string,
		{
			dependencies?: Record<string, string>;
			optionalDependencies?: Record<string, string>;
		}
	>;
	const storeModules = (directory: string) => {
		const parent = dirname(directory);
		return basename(parent).startsWith("@")
			? dirname(parent)
			: parent;
	};
	let locator: (
		directory: string,
		location: string,
	) => string | undefined;
	if (global) {
		// Follow the installed links from each importer through the locked
		// graph: each store folder is the one its locked reference links to.
		const entries = new Map<string, string>();
		const keyOf = (name: string, reference: string) =>
			lock?.snapshots?.[`${name}@${reference}`]
				? `${name}@${reference}`
				: lock?.snapshots?.[reference]
					? reference
					: undefined;
		const pending: [Edges | undefined, string][] =
			Object.entries(lock?.importers ?? {}).map(
				([path, edges]) => [
					edges,
					resolve(lockRoot, path, "node_modules"),
				],
			);
		while (pending.length) {
			const [edges, from] = pending.pop()!;
			for (const group of [
				edges?.dependencies,
				edges?.devDependencies,
				edges?.optionalDependencies,
			])
				for (const [name, value] of Object.entries(
					group ?? {},
				)) {
					// An empty value parses as null and records no edge.
					const reference =
						typeof value === "string"
							? value
							: typeof value?.version === "string"
								? value.version
								: undefined;
					const key = reference && keyOf(name, reference);
					if (!key) continue;
					const real = await realpath(join(from, name)).catch(
						() => undefined,
					);
					if (real === undefined) continue;
					// A link restored to another package's or version's folder is
					// not the locked key's.
					const locked = withoutPeers(key);
					const lockedVersion = locked.slice(
						locked.indexOf("@", 1) + 1,
					);
					if (semver.valid(lockedVersion)) {
						// A manifest that is no regular file, such as a pipe, names no
						// package; reading it must not wait on a writer.
						const installed = await readRegularFile(
							join(real, "package.json"),
						)
							.then((text) =>
								text === false
									? undefined
									: (JSON.parse(stripJsonBom(text)) as {
											name?: unknown;
											version?: unknown;
										}),
							)
							.catch(() => undefined);
						if (
							installed?.name !==
								locked.slice(0, locked.indexOf("@", 1)) ||
							installed.version !== lockedVersion
						)
							continue;
					}
					const entry = dirname(storeModules(real));
					if (entries.has(entry)) continue;
					entries.set(entry, key);
					pending.push([
						lock?.snapshots?.[key],
						storeModules(real),
					]);
				}
		}
		locator = (directory) =>
			entries.get(dirname(storeModules(directory)));
	} else if (
		metadata?.nodeLinker === "hoisted" &&
		metadata.hoistedLocations
	) {
		const locators = new Map(
			hoistedLocations(metadata.hoistedLocations).map(
				([key, location]) =>
					[resolve(lockRoot, location), key] as const,
			),
		);
		locator = (_directory, location) => locators.get(location);
	} else {
		// Long or mixed-case keys are shortened with a hash, so map each
		// locked key to its directory instead of parsing directory names.
		// Configured values can be recorded as strings.
		const maxLength =
			Number(metadata?.virtualStoreDirMaxLength) || 120;
		const keys = new Map(
			Object.keys(snapshots).map(
				(key) => [pnpmStoreName(key, maxLength), key] as const,
			),
		);
		locator = (directory) => {
			const entry = dirname(storeModules(directory));
			return dirname(entry) === virtualStore
				? keys.get(basename(entry))
				: undefined;
		};
	}
	// A directory package's source folder, relative to the lockfile. Package
	// metadata is keyed without the snapshot's peer suffix.
	const packageDirectory = (key: string): string | undefined => {
		const name = withoutPeers(key);
		const resolution = lock?.packages?.[name]?.resolution;
		// A readable lockfile can hold a value pnpm never writes here.
		if (typeof resolution?.directory === "string")
			return resolution.directory;
		// A file: archive is a tarball, not a folder of its own.
		const path = /@file:(.+)$/.exec(name)?.[1];
		return resolution?.tarball !== undefined ||
			(path !== undefined &&
				/\.(?:tgz|tar|tar\.gz)$/i.test(path))
			? undefined
			: path;
	};
	/**
	 * The Git source pnpm recorded for an installed folder, as a resolved
	 * specifier: a commit of a Git repository, or a hosted repository's
	 * commit tarball, as pnpm 10.34.9 records a hosted dependency. pnpm treats
	 * a GitHub codeload URL as Git whether or not an older lockfile flags it
	 * gitHosted; Bitbucket and GitLab tarballs count only with the flag.
	 */
	const gitOrigin = (
		directory: string,
		location: string,
		manifest?: { name?: unknown; version?: unknown },
	): string | undefined => {
		const key = locator(directory, location);
		// Metadata left from an earlier install names another package or
		// version.
		if (key !== undefined && manifest !== undefined) {
			const name = withoutPeers(key);
			if (
				(versionOf(key) !== undefined &&
					versionOf(key) !== manifest.version) ||
				(manifest.name !== undefined &&
					manifest.name !== name.slice(0, name.indexOf("@", 1)))
			)
				return undefined;
		}
		const resolution =
			key === undefined
				? undefined
				: lock?.packages?.[withoutPeers(key)]?.resolution;
		// pnpm installs a repository subdirectory, which npm-package-arg names
		// with ::path:.
		const subdirectory =
			typeof resolution?.path === "string"
				? `::path:${resolution.path}`
				: "";
		if (
			// A readable lockfile can hold values pnpm never writes here.
			resolution?.type === "git" &&
			typeof resolution.repo === "string" &&
			resolution.repo !== "" &&
			typeof resolution.commit === "string" &&
			resolution.commit !== ""
		)
			// npm reads git:// as written and other transports with git+.
			return resolution.repo.startsWith("git://")
				? `${resolution.repo}#${resolution.commit}${subdirectory}`
				: `git+${resolution.repo.replace(/^git\+/, "")}#${resolution.commit}${subdirectory}`;
		if (typeof resolution?.tarball !== "string")
			return undefined;
		const hosted =
			/^https:\/\/codeload\.github\.com\/([^/]+)\/([^/]+)\/tar\.gz\/([0-9a-f]{40})$/i.exec(
				resolution.tarball,
			);
		// GitHub serves a Gist's tarball under codeload.github.com/gist.
		if (hosted)
			return hosted[1]!.toLowerCase() === "gist"
				? `gist:${hosted[2]}#${hosted[3]}${subdirectory}`
				: `github:${hosted[1]}/${hosted[2]}#${hosted[3]}${subdirectory}`;
		// pnpm 10.34.9 records a public Bitbucket or GitLab repository by the
		// tarball its hosted-git-info builds for the commit, marked gitHosted.
		if (resolution.gitHosted !== true) return undefined;
		for (const [host, pattern] of [
			[
				"bitbucket",
				/^https:\/\/bitbucket\.org\/([^/]+)\/([^/]+)\/get\/([0-9a-f]{40})\.tar\.gz$/i,
			],
			[
				"gitlab",
				/^https:\/\/gitlab\.com\/api\/v4\/projects\/([^/%]+)%2F([^/?]+)\/repository\/archive\.tar\.gz\?sha=([0-9a-f]{40})$/i,
			],
		] as const) {
			const match = pattern.exec(resolution.tarball);
			if (match)
				return `${host}:${match[1]}/${match[2]}#${match[3]}${subdirectory}`;
		}
		return undefined;
	};
	/**
	 * The remote tarball URL pnpm recorded for an installed folder, while the
	 * record still names the folder's package and version.
	 */
	const remoteOrigin = (
		directory: string,
		location: string,
		manifest: { name?: unknown; version?: unknown },
	): string | undefined => {
		const key = locator(directory, location);
		if (key === undefined) return undefined;
		const name = withoutPeers(key);
		const at = name.indexOf("@", 1);
		const reference = name.slice(at + 1);
		if (
			!/^https?:/.test(reference) ||
			(versionOf(key) !== undefined &&
				versionOf(key) !== manifest.version) ||
			(manifest.name !== undefined &&
				manifest.name !== name.slice(0, at))
		)
			return undefined;
		// pnpm 10.34.9 marks its record of a hosted Git dependency gitHosted;
		// a direct tarball request for the same URL has no flag. An older
		// unflagged Git record still serves a Git request through gitOrigin.
		if (lock?.packages?.[name]?.resolution?.gitHosted === true)
			return undefined;
		// pnpm 10.33.2 keys an immutable redirect by the requested URL and keeps
		// the final one in resolution.tarball (probe).
		return reference;
	};
	/**
	 * The folder pnpm resolves an owner's relative requests from: a directory
	 * package's own folder, else the lockfile's, as pnpm 10.34.9 does for a
	 * tarball or registry owner.
	 */
	const ownerBase = (ownerKey: string) => {
		const ownerDirectory = packageDirectory(ownerKey);
		return ownerDirectory === undefined
			? lockRoot
			: resolve(lockRoot, ownerDirectory);
	};
	// pnpm resolves a workspace: range to a workspace project by name; it
	// links that project's folder, or, injected, installs it as file:<folder>,
	// while the owner's manifest keeps the workspace: range.
	// pnpm 10.33.2 installs a project with publishConfig.directory from that
	// folder, which its importer records as publishDirectory (probe).
	const importerFolder = (
		project: string,
		importer: unknown,
	) => {
		// YAML reads an importer without entries as null.
		const { publishDirectory, linkDirectory } =
			(importer as {
				publishDirectory?: unknown;
				linkDirectory?: unknown;
			} | null) ?? {};
		// linkDirectory: false links the project folder itself.
		return resolve(
			lockRoot,
			project,
			typeof publishDirectory === "string" &&
				linkDirectory !== false
				? publishDirectory
				: "",
		);
	};
	const workspaceProject = (
		folder: string,
		child: InstalledSource,
		{ workspace, range }: PnpmWorkspaceRequest,
	) =>
		Object.entries(lock?.importers ?? {}).some(
			([project, importer]) =>
				importerFolder(project, importer) === resolve(folder),
		) &&
		child.manifest.name === workspace &&
		(range === undefined ||
			(typeof child.manifest.version === "string" &&
				semver.satisfies(child.manifest.version, range)));
	const binding = (
		owner: string,
		slot: string,
		child: InstalledSource,
		fileRequest: (
			ownerSource: string,
		) => string | PnpmWorkspaceRequest | undefined,
		requestedUrl?: string,
		ownerManifest?: { name?: unknown; version?: unknown },
	): boolean | undefined => {
		const ownerKey = locator(owner, owner);
		// Without the owner's lockfile key, pnpm's metadata says nothing here.
		if (!ownerKey) return undefined;
		// A missing or truncated lockfile can leave the owner's key without a
		// snapshot: pnpm's record then says nothing about the edge.
		if (!snapshots[ownerKey]) return undefined;
		// A snapshot left from an earlier install of another owner package or
		// version says nothing about the edges the installed owner declares;
		// the caller supplies the identity it read for the owner.
		const ownerName = withoutPeers(ownerKey);
		const ownerVersion = versionOf(ownerKey);
		if (
			ownerManifest &&
			((ownerVersion !== undefined &&
				ownerVersion !== ownerManifest.version) ||
				(ownerManifest.name !== undefined &&
					ownerManifest.name !==
						ownerName.slice(0, ownerName.indexOf("@", 1))))
		)
			return undefined;
		const childKey = locator(child.directory, child.location);
		const reference =
			declared(
				snapshots[ownerKey]?.optionalDependencies,
				slot,
			) ?? declared(snapshots[ownerKey]?.dependencies, slot);
		// A readable lockfile can still hold a value pnpm never writes here.
		if (typeof reference !== "string" || !reference)
			return false;
		// A link: reference has no lockfile key; pnpm links its folder, relative
		// to the lockfile, in the owner's private slot.
		if (reference.startsWith("link:")) {
			const target = resolve(
				lockRoot,
				reference.slice("link:".length),
			);
			// pnpm may record the link through another link; Node loads its
			// real folder.
			const realTarget = (() => {
				try {
					return realpathSync(target);
				} catch {
					return target;
				}
			})();
			if (
				child.directory !== realTarget ||
				(metadata?.nodeLinker !== "hoisted" &&
					child.location !== join(storeModules(owner), slot))
			)
				return false;
			// The manifest may name the same folder through another link.
			const requested = fileRequest(ownerBase(ownerKey));
			if (requested === undefined) return false;
			if (typeof requested === "object")
				return workspaceProject(target, child, requested);
			try {
				return realpathSync(requested) === realTarget;
			} catch {
				return requested === target;
			}
		}
		if (!childKey) return false;
		// Metadata left from an earlier install names another package or
		// version than the slot holds now; a key without a recorded version
		// checks the name alone.
		const keyName = withoutPeers(childKey);
		const recordedVersion = versionOf(childKey);
		if (
			(child.manifest.name !== undefined &&
				child.manifest.name !==
					keyName.slice(0, keyName.indexOf("@", 1))) ||
			(recordedVersion !== undefined &&
				recordedVersion !== child.manifest.version)
		)
			return false;
		// An aliased edge records the package's full key; others record only
		// its version reference.
		const packageName =
			typeof child.manifest.name === "string"
				? child.manifest.name
				: (child.registryName ?? slot);
		const aliased =
			childKey === reference &&
			reference.startsWith(`${packageName}@`);
		const spec = aliased
			? reference.slice(packageName.length + 1)
			: reference;
		if (
			// A registry reference's peer suffix can contain "/", as in
			// 1.0.0(@scope/peer@2.0.0); classify the reference without it.
			!parseRuntimeRequirement(slot, withoutPeers(spec)).local ||
			(!aliased &&
				childKey !== `${slot}@${reference}` &&
				childKey !== `${packageName}@${reference}`)
		)
			return false;
		// A private symlink under the owner's virtual store entry records the
		// installed edge. The shared hoisted folder cannot prove that ownership.
		if (
			metadata?.nodeLinker !== "hoisted" &&
			child.location !== join(storeModules(owner), slot)
		)
			return false;
		// A remote tarball reference must still be the requested URL; a request
		// of another kind, such as file:, is no longer the remote copy.
		if (/^https?:/.test(withoutPeers(spec)))
			return (
				requestedUrl !== undefined &&
				withoutPeers(spec) === pnpmTarballUrl(requestedUrl)
			);
		if (!spec.startsWith("file:")) return true;
		// The lock may predate an edit to the owner's manifest. Its archive is
		// current only when the declared file still resolves to it.
		const requested = fileRequest(ownerBase(ownerKey));
		// A folder name may end in parentheses, which the reference cannot
		// tell from a peer suffix; the package's resolution keeps the folder.
		const recorded = resolve(
			lockRoot,
			packageDirectory(childKey) ??
				withoutPeers(spec).slice("file:".length),
		);
		return typeof requested === "object"
			? workspaceProject(recorded, child, requested)
			: requested === recorded;
	};
	/** Whether pnpm recorded a registry version for an installed folder. */
	const registryInstall = (
		directory: string,
		location: string,
		manifest: { name?: unknown; version?: unknown },
	): boolean => {
		const key = locator(directory, location);
		// A patched install is pnpm's own contents, not the registry copy.
		if (key === undefined || pnpmPatched(key)) return false;
		const name = withoutPeers(key);
		const version = name.slice(name.indexOf("@", 1) + 1);
		// Metadata left from an earlier install names another package or
		// version than the folder holds now, and says nothing about it.
		return (
			semver.valid(version) !== null &&
			manifest.version === version &&
			(manifest.name === name.slice(0, name.indexOf("@", 1)) ||
				manifest.name === undefined)
		);
	};
	/**
	 * The version pnpm installed for a lockfile key: its registry version, or
	 * the recorded version of a local package.
	 */
	const versionOf = (key: string): string | undefined => {
		const name = withoutPeers(key);
		const reference = name.slice(name.indexOf("@", 1) + 1);
		return semver.valid(reference)
			? reference
			: lock?.packages?.[name]?.version;
	};
	// The edges pnpm locked for a package key or a workspace project's folder.
	const lockedEdges = (owner: PnpmOwner) => {
		const key =
			owner.key ??
			(owner.directory === undefined
				? undefined
				: locator(
						owner.directory,
						owner.location ?? owner.directory,
					));
		if (key === undefined)
			return owner.directory === undefined
				? undefined
				: Object.entries(lock?.importers ?? {}).find(
						([project, importer]) =>
							resolve(lockRoot, project) === owner.directory ||
							importerFolder(project, importer) ===
								owner.directory,
					)?.[1];
		// A snapshot left from an earlier install of another package or
		// version says nothing about the edges this owner declares.
		const name = withoutPeers(key);
		const version = versionOf(key);
		return (version !== undefined &&
			version !== owner.version) ||
			name.slice(0, name.indexOf("@", 1)) !== owner.name
			? undefined
			: snapshots[key];
	};
	/**
	 * Every dependency pnpm locked for a package, by name, and whether it is
	 * optional; packageExtensions add some that its own manifest omits. A
	 * workspace project's manifest lists all of its own.
	 */
	const lockedNames = (
		owner: PnpmOwner,
	): Map<string, { optional: boolean; reference: string }> => {
		const keyed =
			owner.key !== undefined ||
			(owner.directory !== undefined &&
				locator(
					owner.directory,
					owner.location ?? owner.directory,
				) !== undefined);
		const edges: Edges | undefined = keyed
			? lockedEdges(owner)
			: undefined;
		const entries = (
			field: Edges["dependencies"],
			optional: boolean,
		) =>
			Object.entries(field ?? {}).flatMap(([name, value]) => {
				const reference =
					typeof value === "string" ? value : value?.version;
				return typeof reference === "string"
					? [[name, { optional, reference }] as const]
					: [];
			});
		return new Map([
			...entries(edges?.dependencies, false),
			...entries(edges?.optionalDependencies, true),
		]);
	};
	/** The peers pnpm resolved a package with, packageExtensions included. */
	const lockedPeers = (
		owner: PnpmOwner,
	): {
		peerDependencies: Record<string, string>;
		peerDependenciesMeta: Record<string, { optional?: boolean }>;
	} => {
		const key =
			owner.key ??
			(owner.directory === undefined
				? undefined
				: locator(
						owner.directory,
						owner.location ?? owner.directory,
					));
		// The edges' own identity check covers the package's row too.
		const row =
			key === undefined || lockedEdges(owner) === undefined
				? undefined
				: lock?.packages?.[withoutPeers(key)];
		return {
			peerDependencies: row?.peerDependencies ?? {},
			peerDependenciesMeta: row?.peerDependenciesMeta ?? {},
		};
	};
	/**
	 * The registry version pnpm locked for an owner's dependency. pnpm
	 * 10.33.2 keeps it for an optional package it skipped on this platform.
	 */
	const registryPin = (
		owner: PnpmOwner,
		slot: string,
	): PnpmPin | undefined => {
		const edges: Edges | undefined = lockedEdges(owner);
		const value =
			declared(edges?.optionalDependencies, slot) ??
			declared(edges?.dependencies, slot);
		const reference =
			typeof value === "string" ? value : value?.version;
		if (typeof reference !== "string") return undefined;
		// An aliased edge records the package's full key.
		const key = [`${slot}@${reference}`, reference].find(
			(candidate) => Object.hasOwn(snapshots, candidate),
		);
		if (key === undefined) return undefined;
		const locked = withoutPeers(key);
		const separator = locked.indexOf("@", 1);
		const version = locked.slice(separator + 1);
		if (!semver.valid(version)) return undefined;
		const integrity =
			lock?.packages?.[locked]?.resolution?.integrity;
		return {
			key,
			name: locked.slice(0, separator),
			version,
			patched: pnpmPatched(key),
			...(typeof integrity === "string" ? { integrity } : {}),
		};
	};
	return Object.assign(binding, {
		lockedEdges,
		lockedNames,
		lockedPeers,
		registryPin,
		gitOrigin,
		remoteOrigin,
		registryInstall,
		versionOf,
		/** The override rules pnpm applied, as its lockfile records them. */
		overrides: lock?.overrides,
		/** pnpm's lockfile key for an installed folder, in either linker. */
		keyOf: (directory: string, location: string) =>
			locator(directory, location),
	});
}

/** The file standing at a path, as far as replacing it changes. */
async function fileIdentity(path: string): Promise<string> {
	return stat(path).then(
		({ dev, ino, size, mtimeMs, ctimeMs }) =>
			JSON.stringify([dev, ino, size, mtimeMs, ctimeMs]),
		() => "",
	);
}

/**
 * Reads the pnpm metadata of installations that share one virtual store, such
 * as pnpm's global virtual store. Each installation's lockfile describes only
 * the slots it linked, so the first one that records a folder answers for it.
 */
export async function readPnpmInstallationBindings(
	directories: readonly string[],
) {
	const readers = await Promise.all(
		directories.map((modules) => readPnpmLocalBindings(modules)),
	);
	const first = readers[0]!;
	const recording = (directory: string, location: string) =>
		readers.find(
			(reader) =>
				reader.keyOf(directory, location) !== undefined,
		) ?? first;
	return Object.assign(
		(...args: Parameters<typeof first>) =>
			recording(args[0], args[0])(...args),
		{
			gitOrigin: (...args: Parameters<typeof first.gitOrigin>) =>
				recording(args[0], args[1]).gitOrigin(...args),
			remoteOrigin: (
				...args: Parameters<typeof first.remoteOrigin>
			) => recording(args[0], args[1]).remoteOrigin(...args),
			registryInstall: (
				...args: Parameters<typeof first.registryInstall>
			) => recording(args[0], args[1]).registryInstall(...args),
			/** Whether a lockfile here records the owner's edges. */
			records: (owner: PnpmOwner) =>
				readers.some(
					(reader) => reader.lockedEdges(owner) !== undefined,
				),
			/**
			 * An owner's pin with the installation that recorded it, whose
			 * lockfile alone describes the pinned package's own edges.
			 */
			registryPin: (owner: PnpmOwner, slot: string) => {
				const index = readers.findIndex(
					(reader) => reader.lockedEdges(owner) !== undefined,
				);
				const pin = readers[index]?.registryPin(owner, slot);
				return (
					pin && { ...pin, directories: [directories[index]!] }
				);
			},
			lockedPeers: (owner: PnpmOwner) =>
				(
					readers.find(
						(reader) => reader.lockedEdges(owner) !== undefined,
					) ?? first
				).lockedPeers(owner),
			lockedNames: (owner: PnpmOwner) =>
				readers
					.find(
						(reader) => reader.lockedEdges(owner) !== undefined,
					)
					?.lockedNames(owner) ??
				new Map<
					string,
					{ optional: boolean; reference: string }
				>(),
			/** The override rules of the installation that locked a package. */
			overridesOf: (owner: PnpmOwner) => {
				const index = Math.max(
					0,
					readers.findIndex(
						(reader) => reader.lockedEdges(owner) !== undefined,
					),
				);
				return {
					overrides: readers[index]!.overrides,
					root: dirname(directories[index]!),
				};
			},
			versionOf: (key: string) =>
				readers
					.map((reader) => reader.versionOf(key))
					.find((version) => version !== undefined),
			/**
			 * The version recorded for a key by the lockfile that located the
			 * folder: installations sharing a store can reuse a key for
			 * different archives.
			 */
			versionOfAt: (
				key: string,
				directory: string,
				location: string,
			) => recording(directory, location).versionOf(key),
			keyOf: (directory: string, location: string) =>
				recording(directory, location).keyOf(
					directory,
					location,
				),
		},
	);
}

async function findInstalledManifest(
	base: URL | string,
	name: string,
	requireManifest = true,
) {
	for (const modules of createRequire(base).resolve.paths(
		`${name}/package.json`,
	) ?? []) {
		const location = join(modules, name);
		let manifest: PackageJson | undefined;
		try {
			manifest = await readManifest(
				join(location, "package.json"),
			);
		} catch (cause) {
			// Provenance visits unused packages too. A runtime lookup reports this
			// binding's error if it actually needs it.
			if (!requireManifest) return undefined;
			throw cause;
		}
		if (manifest)
			return {
				location,
				manifest,
				directory: await realpath(location),
			};
		// Node loads a nearer folder's index without a manifest before any ancestor.
		let indexed: boolean;
		try {
			indexed = await hasDirectoryIndex(location);
		} catch (cause) {
			// As above, an unused package's unreadable index stops the lookup.
			if (!requireManifest) return undefined;
			throw cause;
		}
		if (indexed) {
			if (!requireManifest) return undefined;
			throw new Error(
				`The installed runtime package "${name}" at ${location} has no package.json, so its exact version cannot be pinned. Reinstall the package.`,
			);
		}
	}
	return undefined;
}

async function hasDirectoryIndex(
	location: string,
): Promise<boolean> {
	for (const file of ["index.js", "index.json", "index.node"])
		try {
			if ((await stat(join(location, file))).isFile())
				return true;
		} catch (cause) {
			if (
				!["ENOENT", "ENOTDIR"].includes(
					(cause as NodeJS.ErrnoException).code ?? "",
				)
			)
				throw cause;
		}
	return false;
}

interface BindingProvenance {
	local: boolean;
	/** A package manager recorded this copy as registry code. */
	registry?: true;
	rootRequirements: Record<string, string>;
}

/** Reads installed ownership evidence only; version selection and placement stay in the resolver. */
export async function readInstalledProvenance(
	applicationRoot: URL,
	developmentFirst: (installedLocation: string) => boolean,
	overrides: ApplicationOverrides,
	inPublishedShrinkwrap: (
		directory: string,
		location: string,
	) => Promise<boolean>,
	recordedOrigin: (
		location: string,
		manifest: PackageJson,
		requirement?: string,
	) => Promise<"local" | "registry" | "other" | undefined>,
	localSourceMatches: (
		name: string,
		requirement: string,
		directory: string,
		installedDirectory: string,
		useOverrideBase?: boolean,
		declarerSlot?: string,
	) => Promise<boolean>,
): Promise<ReadonlyMap<string, BindingProvenance>> {
	const applicationDirectory = fileURLToPath(applicationRoot);
	const bindings = new Map<string, BindingProvenance>();
	// A local edge that reaches an ancestor's slot may be absent. Registry
	// edges can supply that slot through hoisting as well as by owning it.
	const registryOwned = new Set<string>();
	const inheritedLocal = new Set<string>();
	// Without an install record, a range alone cannot show that a hoisted copy
	// is registry code while the local source it may come from is present.
	const presentLocal = new Set<string>();
	const visited = new Set<string>();
	const manifests = new Map<
		string,
		Promise<PackageJson | undefined>
	>();
	const visit = async (
		directory: string,
		context: ApplicationOverrides,
		inBundle = false,
		bundleRoot?: string,
		root = false,
		// The node_modules slot the package was reached through.
		slot?: string,
	): Promise<void> => {
		const key = JSON.stringify([
			directory,
			context.identity,
			inBundle,
			bundleRoot,
			root,
		]);
		if (visited.has(key)) return;
		visited.add(key);
		let promise = manifests.get(directory);
		if (!promise) {
			promise = readManifest(join(directory, "package.json"));
			manifests.set(directory, promise);
		}
		const manifest = await promise;
		if (!manifest) return;
		const ranges = new Map<
			string,
			{ requested: string; peer: boolean }
		>();
		for (const [name, requested] of Object.entries(
			manifest.peerDependencies ?? {},
		))
			ranges.set(name, { requested, peer: true });
		if (root)
			for (const [name, requested] of Object.entries(
				manifest.devDependencies ?? {},
			))
				ranges.set(name, { requested, peer: false });
		for (const [name, requested] of Object.entries(
			manifest.dependencies ?? {},
		))
			ranges.set(name, { requested, peer: false });
		for (const [name, requested] of Object.entries(
			manifest.optionalDependencies ?? {},
		))
			ranges.set(name, { requested, peer: false });
		const bundled = normalizeBundleDependencies(
			manifest.bundleDependencies ??
				manifest.bundledDependencies,
			manifest.dependencies,
			manifest.optionalDependencies,
		);
		for (const [name, edge] of ranges) {
			if (typeof edge.requested !== "string") continue;
			// This scan covers bindings the runtime may never import; runtime selection
			// reports a binding without a manifest when it needs one.
			const installed = await findInstalledManifest(
				join(directory, "package.json"),
				name,
				false,
			);
			if (!installed) continue;
			const selected = installed.directory;
			const requested = root
				? applicationDependencyRequirement(
						manifest,
						name,
						developmentFirst(installed.location),
					)
				: edge.requested;
			if (typeof requested !== "string") continue;
			const { peer } = edge;
			const within = (folder: string | undefined) => {
				if (folder === undefined) return false;
				const path = relative(folder, selected);
				return (
					path !== "" &&
					!isAbsolute(path) &&
					path !== ".." &&
					!path.startsWith("../") &&
					!path.startsWith("..\\")
				);
			};
			// A listed member without a private copy can bind a hoisted one, which
			// the bundle's tarball did not supply.
			const childInBundle =
				!root &&
				!peer &&
				((bundled?.includes(name) === true &&
					within(directory)) ||
					(inBundle && within(bundleRoot)));
			// An npm rule that cannot apply here, such as a reference to an
			// unset value in a pnpm installation, leaves the edge as declared.
			let override: ReturnType<
				ApplicationOverrides["forDependency"]
			>;
			try {
				override = context.forDependency(name, requested);
			} catch {
				override = { spec: requested, context };
			}
			// The resolver checks these edges against the raw range, so their provenance must too.
			const requirement =
				childInBundle ||
				(!root &&
					(await inPublishedShrinkwrap(
						selected,
						installed.location,
					)))
					? requested
					: override.spec;
			if (!childInBundle && (!peer || root)) {
				const provenance = bindings.get(selected) ?? {
					local: false,
					rootRequirements: Object.create(null) as Record<
						string,
						string
					>,
				};
				const local = parseRuntimeRequirement(
					name,
					requirement,
				).local;
				const owned =
					installed.location ===
					join(directory, "node_modules", name);
				const origin = await recordedOrigin(
					installed.location,
					installed.manifest,
					requirement,
				);
				if (local && !owned) {
					// A recorded registry copy in the inherited slot is not this edge's
					// local package; the edge's own copy was not installed there.
					if (origin !== "registry")
						inheritedLocal.add(selected);
					// A record of this very request, such as its remote URL, shows
					// the local source supplied the copy.
					if (origin === "local") presentLocal.add(selected);
					if (
						origin === undefined &&
						(await localSourceMatches(
							name,
							requirement,
							directory,
							installed.directory,
							override.useOverrideBase === true,
							slot,
						))
					)
						presentLocal.add(selected);
				}
				// A recorded registry copy is not a declared local package, even
				// in the declaring package's own slot.
				if (origin === "registry") provenance.registry = true;
				else if (local && owned) provenance.local = true;
				// A package manager's record of a local copy outranks a registry
				// edge, even one in its own slot: Node loads the local contents.
				else if (!local && origin === "local")
					provenance.local = true;
				else if (
					!local &&
					(owned ||
						(typeof installed.manifest.version === "string" &&
							satisfiesRequirement(name, requirement, {
								name: installed.manifest.name,
								version: installed.manifest.version,
							})))
				)
					registryOwned.add(selected);
				if (root)
					provenance.rootRequirements[name] = requirement;
				bindings.set(selected, provenance);
			}
			await visit(
				selected,
				override.context,
				childInBundle,
				childInBundle ? (bundleRoot ?? directory) : undefined,
				false,
				installed.location,
			);
		}
	};
	await visit(
		applicationDirectory,
		overrides,
		false,
		undefined,
		true,
	);
	for (const selected of inheritedLocal)
		if (
			!registryOwned.has(selected) ||
			presentLocal.has(selected)
		)
			bindings.get(selected)!.local = true;
	return bindings;
}

/** Reads installation identity without loading package code or resolving exports. */
export async function inspectInstalledSource(
	base: URL | string,
	name: string,
	runtimeRequirement?: string,
	provenance?: ReadonlyMap<string, BindingProvenance>,
	applicationRoot?: URL,
): Promise<
	| (Omit<InstalledSource, "version"> & { version?: string })
	| undefined
> {
	const ownerPath =
		base instanceof URL ? fileURLToPath(base) : base;
	const owner = await readManifest(ownerPath);
	const isApplication =
		applicationRoot !== undefined &&
		ownerPath ===
			fileURLToPath(new URL("package.json", applicationRoot));
	const requirement =
		declared(owner?.optionalDependencies, name) ??
		declared(owner?.dependencies, name) ??
		declared(owner?.devDependencies, name) ??
		declared(owner?.peerDependencies, name);
	const installed = await findInstalledManifest(base, name);
	if (!installed) return undefined;
	const { location, manifest, directory } = installed;

	const binding = provenance?.get(directory);
	const effectiveRequirement =
		runtimeRequirement ??
		(isApplication
			? declared(binding?.rootRequirements, name)
			: undefined) ??
		requirement;
	const parent = dirname(directory);
	const container = basename(parent).startsWith("@")
		? dirname(parent)
		: parent;
	// Registry-managed virtual stores still end in node_modules/name (or @scope/name).
	// A remote tarball request is local like a file: one; provenance reads
	// npm's record of its URL as that request's own, not a registry origin.
	const local =
		basename(container) !== "node_modules" ||
		// A local declaration does not make a recorded registry copy local.
		(binding?.registry !== true &&
			typeof effectiveRequirement === "string" &&
			parseRuntimeRequirement(name, effectiveRequirement)
				.local) ||
		binding?.local === true;
	return {
		version:
			typeof manifest.version === "string" &&
			semver.valid(manifest.version)
				? manifest.version
				: undefined,
		...(manifest.name && manifest.name !== name
			? { registryName: manifest.name }
			: {}),
		directory,
		location,
		local,
		manifest,
	};
}

/**
 * Selects runtime contents only after enforcing exact versions and the local-source boundary.
 * A local candidate that `compatible` rejects is returned for the caller to discard, as
 * npm does not bind an incompatible package to the edge.
 */
export async function readInstalledSource(
	base: URL | string,
	name: string,
	includeLocal = false,
	runtimeRequirement?: string,
	provenance?: ReadonlyMap<string, BindingProvenance>,
	applicationRoot?: URL,
	compatible?: (candidate: InstalledSource) => boolean,
): Promise<InstalledSource | undefined> {
	const source = await inspectInstalledSource(
		base,
		name,
		runtimeRequirement,
		provenance,
		applicationRoot,
	);
	if (!source) return undefined;
	if (!source.version)
		throw new Error(
			`Cannot read an exact version for runtime package "${name}".`,
		);
	const installed = { ...source, version: source.version };
	if (
		source.local &&
		!includeLocal &&
		(compatible?.(installed) ?? true)
	)
		throw new Error(
			`The "install" dependency strategy cannot pin the linked local runtime package "${name}" to registry code. Enable includeLocal to deliver its local contents, or install a registry dependency.`,
		);
	return installed;
}

/** Local protocols select installed content, never registry versions. */
export function parseRuntimeRequirement(
	name: string,
	value: string,
): { name: string } & (
	| { requirement?: string; local: true }
	| { requirement: string; local: false }
) {
	// npm-package-arg trims a requirement before it reads its kind.
	value = value.trim();
	if (/^(file|link):/.test(value)) return { name, local: true };
	if (value.startsWith("workspace:")) {
		const reference = value.slice("workspace:".length);
		// pnpm 10.34.9 reads an empty reference as "*", unconstrained.
		if (["*", "^", "~", ""].includes(reference))
			return { name, local: true };
		if (semver.validRange(reference))
			return { name, requirement: reference, local: true };
		if (reference.startsWith(".")) return { name, local: true };
		const separator = reference.lastIndexOf("@");
		// pnpm 10.34.9 reads an alias's "^", "~", "*" or empty suffix as an
		// unconstrained workspace request, as for an unaliased "*".
		if (
			separator > 0 &&
			["^", "~", "*", ""].includes(
				reference.slice(separator + 1),
			)
		)
			return {
				name: reference.slice(0, separator),
				local: true,
			};
		if (
			separator > 0 &&
			semver.validRange(reference.slice(separator + 1))
		)
			return {
				name: reference.slice(0, separator),
				requirement: reference.slice(separator + 1),
				local: true,
			};
		throw new Error(
			`Unsupported workspace requirement for runtime package "${name}": ${value}`,
		);
	}
	// npm-package-arg reads any leading "." as a directory or file spec.
	if (
		!isRegistryAlias(value) &&
		(value.startsWith(".") ||
			/[\\/:]/.test(value) ||
			/\.(?:tgz|tar|tar\.gz)$/i.test(value))
	)
		return { name, local: true };
	return {
		...parseRegistryRequirement(name, value),
		local: false,
	};
}
