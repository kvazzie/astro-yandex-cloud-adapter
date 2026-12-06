import { createHash } from "node:crypto";
import {
	dirname,
	isAbsolute,
	join,
	posix,
	relative,
	sep,
} from "node:path";
import { open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { gunzipSync } from "node:zlib";

import pack from "libnpmpack";
import ssri from "ssri";

import type { PlannedFile } from "../.types.ts";
import { declared } from "./.overrides.ts";
import type { ResolvedRuntimeDependency } from "./Metadata.ts";
import type { ModuleRequest, RuntimeTrace } from "./Trace.ts";
import { readFileText, stripJsonBom } from "./Source.ts";
import {
	satisfiesRequirement,
	type RegistryVersionMetadata,
} from "./Registry.ts";

/** node-tar 6.2.1's maxMetaEntrySize. */
const MAX_METADATA_SIZE = 1024 * 1024;

/**
 * Reads npm's tar entries in memory without extracting paths: the regular
 * files, in archive order, under their full names. npm accepts gzip-compressed
 * and plain tar archives.
 */
function packedEntries(bytes: Buffer): [string, Buffer][] {
	const tar =
		bytes[0] === 0x1f && bytes[1] === 0x8b
			? gunzipSync(bytes)
			: bytes;
	const files: [string, Buffer][] = [];
	const readString = (field: Buffer) =>
		field.toString("utf8").replace(/\0.*$/s, "");
	let nextPath: string | undefined;
	// npm applies a PAX size record to the following entry, as it does a path;
	// node-tar keeps it, merged with later metadata, until a non-metadata entry.
	let nextSize: number | undefined;
	// A global PAX header's size applies to every later entry; its path does
	// not, as node-tar 6.2.1 skips it.
	let globalSize: number | undefined;
	// node-tar ends the archive at two zero blocks in a row and reads on past
	// a single one.
	let sawZero = false;
	for (let offset = 0; offset + 512 <= tar.length;) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) {
			if (sawZero) return files;
			sawZero = true;
			offset += 512;
			continue;
		}
		sawZero = false;
		// node-tar rejects a header whose checksum does not match, counting the
		// checksum field itself as spaces.
		const recorded = Number.parseInt(
			readString(header.subarray(148, 156)).trim(),
			8,
		);
		let sum = 0;
		for (let index = 0; index < 512; index++)
			sum += index >= 148 && index < 156 ? 32 : header[index]!;
		if (recorded !== sum)
			throw new Error("Invalid npm tarball header checksum.");
		const sizeField = readString(
			header.subarray(124, 136),
		).trim();
		// node-tar also reads a base-256 size, flagged by the first byte's high bit.
		const rawSize = header.subarray(124, 136);
		// node-tar reads a directory, including an old-style file entry whose
		// path ends in "/", as having no body, whatever its size field says.
		const rawType = header[156];
		const directory =
			rawType === 53 ||
			((rawType === 48 || rawType === 0) &&
				(
					nextPath ?? readString(header.subarray(0, 100))
				).endsWith("/"));
		// node-tar applies a global PAX size after the entry's own, so it wins.
		const size = directory
			? 0
			: (globalSize ??
				nextSize ??
				(rawSize[0]! & 0x80
					? rawSize[0] === 0x80
						? rawSize
								.subarray(1)
								.reduce((value, byte) => value * 256 + byte, 0)
						: NaN
					: /^[0-7]+$/.test(sizeField)
						? Number.parseInt(sizeField, 8)
						: NaN));
		const start = offset + 512;
		// npm rejects an archive cut short inside a body's final block padding.
		const end = start + Math.ceil(size / 512) * 512;
		if (!Number.isSafeInteger(size) || end > tar.length)
			throw new Error("Invalid npm tarball entry size.");
		const contents = tar.subarray(start, start + size);
		offset = end;
		const type = header[156];
		// node-tar skips metadata over 1 MiB; the next entry keeps its own fields.
		if (
			size > MAX_METADATA_SIZE &&
			[120, 88, 103, 76, 78].includes(type!)
		)
			continue;
		if (type === 120 || type === 88 || type === 103) {
			const global = type === 103;
			// POSIX extended metadata, for the next entry or, globally, all.
			// node-tar 6.2.1 reads it line by line and skips any line whose
			// length prefix does not match, such as trailing NUL padding.
			for (const line of contents
				.toString("utf8")
				.replace(/\n$/, "")
				.split("\n")) {
				const length = Number.parseInt(line, 10);
				if (length !== Buffer.byteLength(line) + 1) continue;
				const [key, ...value] = line
					.slice(`${length} `.length)
					.split("=");
				// node-tar 6.2.1 reads an all-digit value as a number and stores
				// `value || null`, so an empty or zero path or size clears the
				// record and the header's own field applies.
				if (key === "path" && !global)
					nextPath = /^0*$/.test(value.join("="))
						? undefined
						: value.join("=");
				if (key === "size") {
					// An empty size, like a zero one, clears the record (probe).
					const parsed =
						value.join("=") === ""
							? undefined
							: /^[0-9]+$/.test(value.join("="))
								? Number(value.join("=")) || undefined
								: NaN;
					if (global) globalSize = parsed;
					else nextSize = parsed;
				}
			}
			continue;
		}
		if (type === 76 || type === 78) {
			// GNU long name, in its current (L) or old (N) form; node-tar never
			// processes an empty one.
			if (size > 0) nextPath = readString(contents);
			continue;
		}
		// A GNU long link target names no file, and keeps the records before it.
		if (type === 75) continue;
		nextSize = undefined;
		// Only a POSIX ustar header has a filename prefix; an old GNU header
		// keeps timestamps there.
		const prefix =
			header.toString("latin1", 257, 263) === "ustar\0"
				? readString(header.subarray(345, 500))
				: "";
		const name =
			nextPath ??
			[prefix, readString(header.subarray(0, 100))]
				.filter(Boolean)
				.join("/");
		nextPath = undefined;
		// npm extracts regular ("0", NUL) and contiguous ("7") files; links are
		// not contents.
		// node-tar reads a file header whose name ends in "/" as a directory.
		if (
			(type === 48 || type === 0 || type === 55) &&
			!name.endsWith("/")
		)
			files.push([name, contents]);
	}
	// node-tar 6.2.1 accepts a clean end after complete entries, with or
	// without zero blocks; a truncated body fails the size check above.
	return files;
}

/** node-tar splits entry names on "/", and on "\\" too only on Windows. */
const segmentSeparator =
	process.platform === "win32" ? /[\\/]/ : /\//;

/**
 * npm strips the first path component of each entry, whatever its name.
 * node-tar 6.2.1 then takes an absolute name without its root instead,
 * keeping every component (probe: //package.json extracts as package.json).
 */
function strippedName(name: string): string {
	// On Windows node-tar turns backslashes into separators before stripping.
	const normalized =
		process.platform === "win32"
			? name.replaceAll("\\", "/")
			: name;
	const rootless = normalized.replace(
		process.platform === "win32" ? /^(?:[a-zA-Z]:)?\/*/ : /^\/+/,
		"",
	);
	return rootless !== normalized
		? rootless
		: normalized.split("/").slice(1).join("/");
}

/** The files npm extracts, by their path inside the package. */
function packedFiles(bytes: Buffer): Map<string, Buffer> {
	return extractedFiles(packedEntries(bytes)).files;
}

/**
 * The files pacote extracts from tar entries, by their path inside the
 * package, and whether any entry names a path outside it. pacote renames a
 * .gitignore to .npmignore unless a .npmignore entry with the same full name
 * came before it, then strips the first component; a later entry for the
 * same extracted path replaces an earlier one.
 */
function extractedFiles(entries: [string, Buffer][]): {
	files: Map<string, Buffer>;
	escapes: boolean;
} {
	const files = new Map<string, Buffer>();
	const ignores = new Set<string>();
	let escapes = false;
	for (const [raw, contents] of entries) {
		// node-tar hands pacote Windows names with "/" separators.
		const name =
			process.platform === "win32"
				? raw.replaceAll("\\", "/")
				: raw;
		const base = posix.basename(name);
		let entry = name;
		if (base === ".npmignore") ignores.add(name);
		else if (base === ".gitignore") {
			entry = name.replace(/\.gitignore$/, ".npmignore");
			if (ignores.has(entry)) continue;
		}
		// node-tar 6.2.1 skips a path over 1,024 components before it
		// normalizes any of them away.
		if (entry.split("/").length - 1 > 1024) continue;
		const stripped = strippedName(entry);
		if (stripped.split(segmentSeparator).includes(".."))
			escapes = true;
		const target = extractedPath(stripped);
		if (target !== undefined) files.set(target, contents);
	}
	return { files, escapes };
}

/**
 * The path npm writes a stripped entry to: lib/./index.js and lib/index.js
 * name one file. Entries outside the package are not extracted.
 */
function extractedPath(path: string): string | undefined {
	if (path === "" || path.split(segmentSeparator).includes(".."))
		return undefined;
	// node-tar 6.2.1 skips a name that still starts with "/" after it strips
	// the first component, as escaping the extraction folder (probe).
	if (path.startsWith("/")) return undefined;
	const normalized = posix.normalize(path);
	return normalized === "." || posix.isAbsolute(normalized)
		? undefined
		: normalized;
}

/**
 * Whether an installed folder holds every file of an npm archive, byte for
 * byte: evidence that the archive supplied it. Files the folder adds, such as
 * install outputs, are delivered by packing the folder itself. The caller
 * passes the folder's real path, so a linked folder compares as its source.
 */
export async function installedFromArchive(
	bytes: Buffer,
	directory: string,
): Promise<boolean> {
	let entries: [string, Buffer][];
	try {
		entries = packedEntries(bytes);
	} catch {
		return false;
	}
	const { files: extracted, escapes } = extractedFiles(entries);
	// npm extracts nothing outside the package; such an archive is not this
	// copy's.
	if (escapes) return false;
	if (!extracted.has("package.json")) return false;
	const root = await realpath(directory).catch(() => undefined);
	if (root === undefined) return false;
	for (const [path, contents] of extracted) {
		// npm extracts entries inside the package and never as links, so an
		// entry that leaves the folder, or reaches outside it, is not its copy.
		const file = join(root, path);
		const inside = relative(root, file);
		if (
			posix.isAbsolute(path) ||
			path.split(segmentSeparator).includes("..") ||
			inside === "" ||
			inside === ".." ||
			inside.startsWith(`..${sep}`) ||
			isAbsolute(inside)
		)
			return false;
		const real = await realpath(file).catch(() => undefined);
		if (real === undefined || real !== file) return false;
		// npm extracts regular files; one non-blocking handle checks and reads
		// the file, so a pipe or device swapped in after a check cannot block.
		const installed = await open(
			real,
			constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
		)
			.then(async (handle) => {
				try {
					return (await handle.stat()).isFile()
						? await handle.readFile()
						: undefined;
				} finally {
					await handle.close();
				}
			})
			// A file that cannot be opened, checked or read is not this copy's.
			.catch(() => undefined);
		if (!installed?.equals(contents)) return false;
	}
	return true;
}

/** Packs a local folder as npm does when it installs a copy of it. */
export function packLocalDirectory(
	directory: string,
): Promise<Buffer> {
	return pack(directory, { ignoreScripts: true });
}

/** Reads the package.json of an npm tarball without extracting it. */
export function readPackedManifest(
	bytes: Buffer,
): { name?: unknown; version?: unknown } | undefined {
	try {
		const manifest = packedFiles(bytes).get("package.json");
		const parsed: unknown = manifest
			? JSON.parse(stripJsonBom(manifest.toString("utf8")))
			: undefined;
		// A manifest is a JSON object; null or an array names no package.
		return parsed !== null &&
			typeof parsed === "object" &&
			!Array.isArray(parsed)
			? (parsed as { name?: unknown; version?: unknown })
			: undefined;
	} catch {
		return undefined;
	}
}

/** Lists peers of the bundled tree that its tarball does not provide. */
export function externalBundledPeers(
	bytes: Buffer,
	integrity?: string,
) {
	// npm checks only the strongest listed algorithm, so a weaker match is not enough.
	if (integrity && !ssri.checkData(bytes, integrity))
		throw new Error(
			"Integrity mismatch inspecting the bundled npm tarball.",
		);
	const manifests = new Map<string, RegistryVersionMetadata>();
	for (const [name, contents] of packedFiles(bytes))
		if (
			/^(?:node_modules\/(?:@[^/]+\/)?[^/]+\/)+package\.json$/.test(
				name,
			)
		)
			manifests.set(
				posix.dirname(name),
				JSON.parse(
					stripJsonBom(contents.toString("utf8")),
				) as RegistryVersionMetadata,
			);
	const external: {
		child: string;
		name: string;
		range: string;
		optional: boolean;
	}[] = [];
	for (const [child, metadata] of manifests)
		for (const [name, range] of Object.entries(
			metadata.peerDependencies ?? {},
		)) {
			// npm replaces a peer edge with an ordinary one of the same name.
			if (
				Object.hasOwn(metadata.dependencies ?? {}, name) ||
				Object.hasOwn(metadata.optionalDependencies ?? {}, name)
			)
				continue;
			// npm looks for a peer beside the child, never in its own
			// node_modules (Arborist's PEER LOCAL edge is unsatisfied).
			let scope =
				/^(.*?)\/?node_modules\/(?:@[^/]+\/)?[^/]+$/.exec(
					child,
				)?.[1] || ".";
			let provider: RegistryVersionMetadata | undefined;
			while (true) {
				provider = manifests.get(
					posix.join(scope, "node_modules", name),
				);
				if (provider?.version || scope === ".") break;
				scope = posix.dirname(scope);
			}
			const version = provider?.version;
			if (
				version &&
				!satisfiesRequirement(name, range, {
					name: (provider as { name?: string }).name,
					version,
				})
			)
				throw new Error(
					`Bundled ${child} requires ${name}@${range}, but its archive supplies ${(provider as { name?: string }).name ?? name}@${version}.`,
				);
			// A provider outside the archive must match too; only an optional
			// peer may have none.
			if (!version)
				external.push({
					child,
					name,
					range,
					optional:
						declared(metadata.peerDependenciesMeta, name)
							?.optional === true,
				});
		}
	return external;
}

/** Packs exact local package files without lifecycle scripts or artifact writes. */
export async function planLocalArchives(
	graph: ResolvedRuntimeDependency[],
	trace: Pick<RuntimeTrace, "files" | "parents" | "requests">,
): Promise<{
	dependencies: ResolvedRuntimeDependency[];
	files: PlannedFile[];
}> {
	const files = new Map<string, PlannedFile>();
	const packed = new Map<
		string,
		{ resolved: string; integrity: string; bytes: Buffer }
	>();
	const dependencies: ResolvedRuntimeDependency[] = [];
	// Every archive checks the same traced paths; resolve each once per plan.
	const realpaths = new Map<string, Promise<string>>();
	const canonical = (path: string) => {
		let real = realpaths.get(path);
		if (!real) {
			real = realpath(path).catch(() => path);
			realpaths.set(path, real);
		}
		return real;
	};
	// Files of other artifact packages are delivered and verified with their own package.
	const packages: PlannedPackage[] = graph.map(
		({
			name,
			location,
			localDirectory,
			installedDirectory,
			inBundle,
		}) => ({
			name,
			location,
			roots: [localDirectory, installedDirectory].filter(
				(directory): directory is string =>
					directory !== undefined,
			),
			...(inBundle ? { inBundle } : {}),
		}),
	);
	for (const dependency of graph) {
		const directory = dependency.localDirectory;
		if (!directory) {
			dependencies.push(dependency);
			continue;
		}
		let archive = packed.get(directory);
		if (!archive) {
			const bytes = await pack(directory, {
				ignoreScripts: true,
			});
			const path = `.yandex/dependencies/${createHash("sha256").update(bytes).digest("hex")}.tgz`;
			files.set(path, { path, binaryContents: bytes });
			archive = {
				resolved: `file:${path}`,
				integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
				bytes,
			};
			packed.set(directory, archive);
			await verifyTracedFilesArePacked(
				directory,
				graph
					.filter(
						({ localDirectory }) => localDirectory === directory,
					)
					.map(({ location }) => location),
				bytes,
				trace,
				packages,
				canonical,
			);
		}
		const { resolved, integrity } = archive;
		dependencies.push({ ...dependency, resolved, integrity });
	}
	return { dependencies, files: [...files.values()] };
}

interface PlannedPackage {
	name: string;
	location: string;
	roots: string[];
	/** Delivered inside the archive of the package that bundles it. */
	inBundle?: boolean;
}

/** Node's lookup of a bare package name from an emitted package location. */
function emittedBinding(
	packages: readonly PlannedPackage[],
	from: string,
	name: string,
	// The copies a require passed on its way to the one that held its file.
	passed: readonly string[] = [],
): string | undefined {
	const locations = new Set(
		packages
			.filter(
				({ roots }) =>
					!roots.some((root) => passed.includes(root)),
			)
			.map(({ location }) => location),
	);
	// Node probes every parent folder, skipping folders named node_modules,
	// and takes the first slot that exists and can load the request.
	let scope = from === "." ? "" : from;
	while (true) {
		if (posix.basename(scope) !== "node_modules") {
			const candidate = posix.join(scope, "node_modules", name);
			if (locations.has(candidate)) return candidate;
		}
		if (scope === "") return undefined;
		const parent = posix.dirname(scope);
		scope = parent === "." ? "" : parent;
	}
}

/** Every file the trace reached inside a local package must be in its npm archive. */
async function verifyTracedFilesArePacked(
	directory: string,
	emittedAt: readonly string[],
	bytes: Buffer,
	{
		files,
		parents,
		requests,
	}: Pick<RuntimeTrace, "files" | "parents" | "requests">,
	packages: readonly PlannedPackage[],
	canonical: (path: string) => Promise<string>,
): Promise<void> {
	const archived = packedFiles(bytes);
	// Node resolves a package's own name through its exports, from the
	// loader's nearest manifest, which can be a packed vendored package's.
	const selfName = (loader: string): string | undefined => {
		let scope = posix.dirname(
			toPosix(relative(directory, loader)),
		);
		for (;;) {
			const manifest = archived.get(
				scope === "." ? "package.json" : `${scope}/package.json`,
			);
			if (manifest) {
				try {
					const { name, exports } = JSON.parse(
						stripJsonBom(manifest.toString("utf8")),
					) as { name?: unknown; exports?: unknown };
					return typeof name === "string" &&
						exports !== undefined &&
						exports !== null
						? name
						: undefined;
				} catch {
					return undefined;
				}
			}
			if (scope === ".") return undefined;
			scope = posix.dirname(scope);
		}
	};
	const within = (root: string, file: string) => {
		const path = relative(root, file);
		return (
			path !== "" &&
			path !== ".." &&
			!path.startsWith(`..${sep}`) &&
			!isAbsolute(path)
		);
	};
	const inside = (file: string) => within(directory, file);
	const toPosix = (path: string) => path.split(sep).join("/");
	type Owner = PlannedPackage & { inner: string; root: string };
	// The planned packages that deliver a path. Inside this package, npm pack
	// delivers its own files and omits links; only a dependency link under
	// node_modules is delivered with the package it points to.
	const ownersOf = async (path: string): Promise<Owner[]> => {
		const real = await canonical(path);
		const linked =
			!inside(path) ||
			relative(directory, path)
				.split(sep)
				.includes("node_modules");
		const owners = packages.flatMap((planned) =>
			planned.roots
				.filter(
					(root) =>
						root !== directory &&
						(within(root, path) ||
							(linked && (root === real || within(root, real)))),
				)
				.map((root) => ({
					...planned,
					root,
					// The path inside its owner, where the owner delivers it.
					inner: toPosix(
						relative(root, within(root, path) ? path : real),
					),
				}))
				// A package's own node_modules holds other packages, which
				// deliver their files themselves.
				.filter(
					({ inner }) =>
						!inner.split("/").includes("node_modules"),
				),
		);
		if (!inside(path)) return owners;
		// The most specific folder delivers a path nested in several packages.
		const longest = Math.max(
			0,
			...owners.map(({ root }) => root.length),
		);
		return owners.filter(({ root }) => root.length === longest);
	};
	// Where a path load reaches from the package emitted at `from`: Node
	// resolves the loader's own relative request from where the artifact places
	// the loader, through folder names the source path may not share, such as a
	// linked package's source folder. A request without the extension or index
	// that Node adds still names the file.
	const reachesFrom = async (
		parent: string,
		request: { path: string; relative?: string },
		from: string,
		expected: string,
		manifestIn: (folder: string) => Promise<string | undefined>,
	): Promise<boolean> => {
		const requested =
			request.relative === undefined
				? posix.join(
						from,
						toPosix(relative(directory, request.path)),
					)
				: posix.normalize(
						posix.join(
							posix.dirname(
								posix.join(
									from,
									toPosix(relative(directory, parent)),
								),
							),
							request.relative,
						),
					);
		// require adds only these extensions, to a request and to a main.
		const names = (candidate: string) =>
			candidate === expected ||
			(expected.startsWith(candidate) &&
				/^(?:\/index)?\.(?:js|json|node)$/.test(
					expected.slice(candidate.length),
				));
		// A trailing slash names the folder alone, never a sibling file.
		const reached = requested.replace(/\/$/, "");
		if (
			reached === requested
				? names(reached)
				: expected.startsWith(`${reached}/`) && names(reached)
		)
			return true;
		// require loads a folder through its own package.json main first.
		// It can name a file outside that folder.
		const manifest = await manifestIn(reached);
		if (manifest === undefined) return false;
		try {
			const { main } = JSON.parse(stripJsonBom(manifest)) as {
				main?: unknown;
			};
			if (typeof main !== "string" || main === "") return false;
			// Node resolves the main as a path, which drops a trailing "/", then
			// tries it as a file, with extensions, and as a folder's index.
			return names(
				posix
					.normalize(posix.join(reached, main))
					.replace(/\/+$/, ""),
			);
		} catch {
			return false;
		}
	};
	// The package.json of a folder the artifact holds. This package's own
	// folders are as its archive packs them; another package's are as it is
	// installed, since the planner pins an installed registry copy only as the
	// registry's own contents, and delivers a local or patched package from
	// this folder.
	const manifestAt =
		(from: string) =>
		async (folder: string): Promise<string | undefined> => {
			const innerOf = (location: string) => {
				const inner = posix.relative(location, folder);
				return inner === ".." || inner.startsWith("../")
					? undefined
					: inner;
			};
			const own = innerOf(from);
			const packed =
				own === undefined
					? undefined
					: archived.get(
							own === ""
								? "package.json"
								: `${own}/package.json`,
						);
			if (packed) return packed.toString("utf8");
			const deliverer = packages
				.filter(
					({ location }) =>
						location !== from && innerOf(location) !== undefined,
				)
				.sort(
					(a, b) => b.location.length - a.location.length,
				)[0];
			const inner = deliverer && innerOf(deliverer.location);
			// A folder in this package that its archive omits is not there.
			if (
				inner === undefined ||
				(own !== undefined &&
					deliverer!.location.length < from.length) ||
				inner.split("/").includes("node_modules")
			)
				return undefined;
			for (const root of deliverer!.roots) {
				const text = await readFileText(
					join(root, inner, "package.json"),
				).catch(() => undefined);
				if (text !== undefined) return text;
			}
			return undefined;
		};
	const everyLocation = async (
		check: (from: string) => Promise<boolean>,
	) => (await Promise.all(emittedAt.map(check))).every(Boolean);
	const leavingPathLoad = (file: string) =>
		new Error(
			`The local runtime package at ${directory} loads ${file} through a relative path that leaves the package, and the installed package does not reach it that way. Load it by a path inside the package.`,
		);
	const fixedPathLoad = (file: string) =>
		new Error(
			`The local runtime package at ${directory} loads ${file} by its absolute build path, which the deployed artifact does not have. Load it relative to the module, such as with __dirname or import.meta.url.`,
		);
	for (const file of files) {
		const owners = await ownersOf(file);
		if (inside(file) && owners.length === 0) {
			const archivedPath = toPosix(relative(directory, file));
			if (!archived.has(archivedPath))
				throw new Error(
					`The npm archive of the local runtime package at ${directory} omits ${archivedPath}. Include this file in the package.`,
				);
			const real = await canonical(file);
			for (const parent of parents.get(file) ?? []) {
				if (!inside(parent)) continue;
				for (const request of requests
					.get(real)
					?.get(await canonical(parent)) ?? []) {
					// A fixed lookup base fails after deployment, by name too.
					if (request.fixed) throw fixedPathLoad(file);
					if (!("path" in request)) continue;
					if (
						!(await everyLocation((from) =>
							reachesFrom(
								parent,
								request,
								from,
								posix.join(from, archivedPath),
								manifestAt(from),
							),
						))
					)
						throw leavingPathLoad(file);
				}
			}
			continue;
		}
		// Only this package's own files load through its archive, including a
		// vendored file it packs that another planned package also holds.
		const loaders: string[] = [];
		for (const parent of parents.get(file) ?? [])
			if (
				inside(parent) &&
				((await ownersOf(parent)).length === 0 ||
					archived.has(toPosix(relative(directory, parent))))
			)
				loaders.push(parent);
		if (loaders.length === 0) continue;
		if (owners.length === 0)
			throw new Error(
				`The local runtime package at ${directory} loads ${file}, which is outside the package and absent from its npm archive. Move the file into the package or depend on its own package.`,
			);
		const real = await canonical(file);
		const recordedFor = async (parent: string) =>
			requests.get(real)?.get(await canonical(parent)) ?? [];
		// Node reaches the file the way each loader asked for it: a package
		// lookup must find its owner, and a path must keep its layout.
		for (const parent of loaders) {
			const recorded = await recordedFor(parent);
			// nft adds an owner's manifest, and the link to its folder, for Node's
			// package lookup with no request from the loader; the files loaded
			// through that folder carry their own requests and are checked below.
			if (
				recorded.length === 0 &&
				owners.some(
					({ inner }) =>
						inner === "package.json" || inner === "",
				)
			)
				continue;
			// A file nft emits without a recorded request is checked by path.
			const checks: readonly ModuleRequest[] = recorded.length
				? recorded
				: [{ path: file }];
			// A package this one bundles ships in this archive, under its own
			// packing rules, so the archive must hold the file it loads.
			if (
				inside(file) &&
				owners.some(
					({ inBundle, root }) =>
						inBundle && within(directory, root),
				) &&
				!archived.has(toPosix(relative(directory, file)))
			)
				throw new Error(
					`The npm archive of the local runtime package at ${directory} omits ${toPosix(relative(directory, file))}, which a package it bundles holds. Include this file in that package.`,
				);
			for (const request of checks) {
				// The artifact relocates the package, so a load that names the
				// build machine's path cannot reach the file after deployment.
				if (request.fixed) throw fixedPathLoad(file);
				if ("name" in request) {
					// A self-reference loads the file from this package's archive,
					// which must hold it.
					if (request.name === selfName(parent)) {
						const target = toPosix(relative(directory, file));
						if (inside(file) && archived.has(target)) continue;
						throw new Error(
							`The npm archive of the local runtime package at ${directory} omits ${target}. Include this file in the package.`,
						);
					}
					// Node starts the lookup at the loader's folder, or at the
					// declaring package's for an imports-map target, wherever the
					// artifact places this package.
					const lookup = toPosix(
						relative(directory, request.from ?? dirname(parent)),
					);
					const found = (from: string) =>
						owners.some(
							(owner) =>
								emittedBinding(
									packages,
									lookup === "" ||
										lookup === ".." ||
										lookup.startsWith("../") ||
										posix.isAbsolute(lookup)
										? from
										: posix.join(from, lookup),
									request.name,
									request.passed,
								) === owner.location,
						);
					if (!emittedAt.every(found))
						throw new Error(
							`The local runtime package at ${directory} imports "${request.name}", but the artifact places ${file} where that import cannot reach it.`,
						);
					continue;
				}
				const requested = request.path;
				const deliverers = await ownersOf(requested);
				if (inside(requested)) {
					// This package's archive delivers the file at the requested
					// path, whichever package also holds it. npm pack omits links,
					// so a path through one is not delivered.
					const archivedPath = toPosix(
						relative(directory, requested),
					);
					if (archived.has(archivedPath)) {
						if (
							!(await everyLocation((from) =>
								reachesFrom(
									parent,
									request,
									from,
									posix.join(from, archivedPath),
									manifestAt(from),
								),
							))
						)
							throw leavingPathLoad(file);
						continue;
					}
					if (deliverers.length === 0)
						throw new Error(
							`The npm archive of the local runtime package at ${directory} omits ${archivedPath}. Include this file in the package.`,
						);
				}
				const kept = async (from: string) =>
					(
						await Promise.all(
							deliverers.map((owner) =>
								reachesFrom(
									parent,
									request,
									from,
									posix.join(owner.location, owner.inner),
									manifestAt(from),
								),
							),
						)
					).some(Boolean);
				if (!(await everyLocation(kept)))
					throw new Error(
						`The local runtime package at ${directory} loads ${file}, but the artifact places its package where that load cannot reach it. Depend on that package by name instead of a relative path.`,
					);
			}
		}
	}
}
