import { createRequire } from "node:module";
import {
	basename,
	dirname,
	join,
	relative,
	isAbsolute,
	posix,
	resolve,
	sep,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { existsSync, realpathSync } from "node:fs";
import { constants, open, realpath } from "node:fs/promises";

import type { PackageJson } from "pkg-types";
import npa from "npm-package-arg";
import semver from "semver";
import ssri from "ssri";
import {
	externalBundledPeers,
	installedFromArchive,
	packLocalDirectory,
} from "./Archive.ts";
import {
	readFileText,
	readInstalledSource,
	readInstalledProvenance,
	readInstallationManagers,
	pnpmPatched,
	readPnpmInstallationBindings,
	readPnpmHoistedLocators,
	withoutPeers,
	createNpmOriginReader,
	inspectInstalledSource,
	readInstalledBindingPath,
	resolvePnpmCatalogs,
	stripJsonBom,
	parseRuntimeRequirement,
	pnpmTarballUrl,
	type PnpmOwner,
	type PnpmWorkspaceRequest,
	type InstalledSource,
} from "./Source.ts";

import {
	compareNames,
	exactDependencyVersion,
	type ResolvedRuntimeDependency,
} from "./Metadata.ts";
import {
	isRegistryTag,
	isRegistryAlias,
	readRegistryTarball,
	hasInstallLifecycleScripts,
	normalizePackageBin,
	normalizeBundleDependencies,
	satisfiesRequirement,
	NoEligibleVersion,
	enginesAllow,
	type Registry,
	type RegistryVersionMetadata,
} from "./Registry.ts";

import {
	ApplicationOverrides,
	applicationDependencyRequirement,
	declared,
	PnpmOverrides,
} from "./.overrides.ts";

interface DependencySource {
	inBundle?: boolean;
	bundleRoot?: string;
	overrides?: ApplicationOverrides;
	registryName?: string;
	version: string;
	directory?: string;
	location?: string;
	lockLocation?: string;
	metadata?: RegistryVersionMetadata;
	local?: boolean;
	/** The pnpm lockfile key that pins a package this host does not have. */
	pnpm?: { directories: readonly string[]; key: string };
}

/**
 * Pins installed contexts, retaining absent optional packages for other
 * platforms. `bindings` names the folder whose node_modules supplied the copy
 * of a direct dependency that the trace loaded; the application's own lookup
 * finds one it does not name.
 */
export async function resolvePinnedRuntimeDependencies(
	root: URL,
	directDependencyNames: Set<string>,
	registry: Registry,
	includeLocal = false,
	bindings: ReadonlyMap<string, string | null> = new Map(),
): Promise<ResolvedRuntimeDependency[]> {
	if (directDependencyNames.size === 0) return [];
	const appDirectory = await realpath(fileURLToPath(root));
	const appRoot = pathToFileURL(appDirectory + sep);
	const appManifestPath = join(appDirectory, "package.json");
	const managedAt =
		await readInstallationManagers(appManifestPath);
	const lock = await readLocalLock(appDirectory).catch(
		(cause: unknown) => {
			// pnpm never reads an npm lockfile left beside its installation.
			const managers = (
				createRequire(appManifestPath).resolve.paths(
					"package",
				) ?? []
			).map(
				(modules) =>
					managedAt(join(modules, "package"))?.manager,
			);
			if (managers.includes("pnpm") && !managers.includes("npm"))
				return undefined;
			throw cause;
		},
	);
	const application = await resolvePnpmCatalogs(
		await readJsonFile<PackageJson>(appManifestPath),
		appManifestPath,
	);
	const overrideOwner = await readWorkspaceOverrideManifest(
		lock,
		appDirectory,
		application?.name,
	);
	const overrides = new ApplicationOverrides(
		overrideOwner?.manifest ?? application ?? {},
	);
	const overrideDirectory =
		overrideOwner?.directory ?? appDirectory;
	const installations = new Map<
		string,
		ReturnType<typeof managedAt>
	>();
	// A workspace member's own node_modules has no install marker; its links
	// lead to the store of the installation that owns them.
	const installedAt: typeof managedAt = (location) => {
		if (!installations.has(location))
			installations.set(
				location,
				managedAt(location) ??
					managedAt(canonicalPath(location)),
			);
		return installations.get(location);
	};
	const installationManager = (location: string) =>
		installedAt(location)?.manager;
	// npm's hidden lockfile describes only npm installations; a leftover one
	// beside a pnpm slot says nothing about it.
	const readNpmOrigin = createNpmOriginReader();
	const npmOrigin: typeof readNpmOrigin = (
		location,
		manifest,
	) =>
		installationManager(location) === "pnpm"
			? Promise.resolve(undefined)
			: readNpmOrigin(location, manifest);
	// npm reads a linked slot as its target's node, whose row records the
	// origin; the link row stands in when that row is unavailable.
	const npmCurrentOrigin: typeof readNpmOrigin = async (
		location,
		manifest,
	) => {
		const linked = await npmOrigin(location, manifest);
		if (linked?.entry.link !== true) return linked;
		return (
			(await npmOrigin(
				resolve(linked.directory, linked.resolved),
				manifest,
			)) ?? linked
		);
	};
	// npm resolves an archive-installed package's relative requests beside the
	// archive, and a directory-installed package's requests from its folder.
	// When only a package-lock.json row names an archive that no longer
	// exists, either may hold: the child's own records decide between them.
	const installedRequestBases = async (
		source: DependencySource & { directory: string },
		packageName: string,
	): Promise<string[]> => {
		if (!source.location) return [source.directory];
		// npm's fresh hidden lockfile describes the installed tree; package-lock.json
		// can predate it. npm reads a linked slot as its target's node, whose
		// row records the origin.
		const row = activeLockEntry(source.location);
		const locked =
			row?.link && typeof row.resolved === "string" && lock
				? (lock.packages?.[row.resolved] ?? row)
				: row;
		const identity = {
			name: source.registryName ?? packageName,
			version: source.version,
		};
		const current = await npmCurrentOrigin(
			source.location,
			identity,
		);
		// A package-lock.json row describes this package only while its
		// identity and version match the installed one.
		const origin =
			current ??
			(lock &&
			locked?.resolved &&
			locked.version === source.version &&
			(locked.name ?? packageName) ===
				(source.registryName ?? packageName)
				? {
						resolved: locked.resolved,
						directory: lock.directory,
					}
				: undefined);
		const archive =
			origin &&
			localRequestPath(
				packageName,
				origin.resolved,
				origin.directory,
			);
		return archiveBases(
			archive,
			current !== undefined,
			source.directory,
			locked?.integrity,
		);
	};
	/**
	 * The folders an installed package's relative requests resolve from: its
	 * archive's folder when npm installed it from that archive, else its own.
	 */
	const archiveBases = async (
		archive:
			{ path: string; type: "file" | "directory" } | undefined,
		current: boolean,
		installedDirectory: string,
		integrity: unknown,
	): Promise<string[]> => {
		if (archive?.type !== "file") return [installedDirectory];
		if (current) return [dirname(archive.path)];
		// package-lock.json can predate the install, and a registry copy can
		// share the locked archive's version: an archive that still exists must
		// hold the copy.
		// A removed archive, or one rebuilt since the row recorded its digest,
		// no longer shows what npm installed: either base may hold.
		if ((await existingRealPath(archive.path)) === undefined)
			return [dirname(archive.path), installedDirectory];
		const matches = await sourceMatches(
			archive.path,
			"file",
			installedDirectory,
			integrity,
		);
		// A digest-confirmed archive beside changed installed files still is
		// what npm installed: both bases stay possible.
		if (matches === undefined || matches === "changed")
			return [dirname(archive.path), installedDirectory];
		return matches === true
			? [dirname(archive.path)]
			: [installedDirectory];
	};
	const pnpmBindings = new Map<
		string,
		ReturnType<typeof readPnpmInstallationBindings>
	>();
	// pnpm applies the rules of the installation that recorded the package,
	// relative paths included, against that installation's root.
	const pnpmOverrides = async (
		directories: readonly string[],
		owner: PnpmOwner,
	) => {
		const { overrides, root } = (
			await pnpmLocalBindings(directories)
		).overridesOf(owner);
		return new PnpmOverrides(overrides, root);
	};
	// The pnpm installation whose lockfile describes a package's edges: the one
	// that installed or skipped it, or, for a workspace project outside any
	// node_modules, the one that lists it.
	const pnpmInstallation = async (
		source: DependencySource,
		owner: PnpmOwner,
	): Promise<readonly string[] | undefined> => {
		if (source.pnpm) return source.pnpm.directories;
		if (!source.directory) return undefined;
		const installation = installedAt(
			source.location ?? source.directory,
		);
		if (installation)
			return installation.manager === "pnpm"
				? installation.directories
				: undefined;
		for (const modules of createRequire(
			appManifestPath,
		).resolve.paths("package") ?? []) {
			const found = managedAt(join(modules, "package"));
			if (
				found?.manager === "pnpm" &&
				(await pnpmLocalBindings(found.directories)).records(
					owner,
				)
			)
				return found.directories;
		}
		return undefined;
	};
	// Whether an installed copy can be the one that a lockfile key names: pnpm
	// keeps one copy of a version for each set of peers.
	const holdsPnpmKey = async (
		source: DependencySource,
		key: string,
	): Promise<boolean> => {
		if (!source.directory) return true;
		const location = source.location ?? source.directory;
		const installation = installedAt(location);
		// A copy no manager records shows no peers either.
		if (!installation) return withoutPeers(key) === key;
		// Another manager installed this copy, with its own peers.
		if (installation.manager !== "pnpm")
			return withoutPeers(key) === key;
		const recorded = (
			await pnpmLocalBindings(installation.directories)
		).keyOf(source.directory, location);
		// Without a recorded key, only a pin without peers can match.
		return recorded === undefined
			? withoutPeers(key) === key
			: recorded === key;
	};
	const pnpmLocalBindings = (directories: readonly string[]) => {
		const id = directories.join("\0");
		let lookup = pnpmBindings.get(id);
		if (!lookup) {
			lookup = readPnpmInstallationBindings(directories);
			pnpmBindings.set(id, lookup);
		}
		return lookup;
	};
	const hasPnpmLocalBinding = async (
		owner: string | undefined,
		slot: string,
		child: InstalledSource,
		fileRequest: (
			ownerSource: string,
		) => string | PnpmWorkspaceRequest | undefined,
		requested?: string,
		ownerManifest?: { name?: string; version?: string },
	): Promise<boolean | undefined> => {
		const installation = installedAt(child.location);
		if (!owner || installation?.manager !== "pnpm")
			return undefined;
		return (await pnpmLocalBindings(installation.directories))(
			owner,
			slot,
			child,
			fileRequest,
			requested,
			ownerManifest,
		);
	};
	// Prefer the nearest installation's metadata over the manifest's package manager hint.
	const developmentFirst = (location: string) =>
		installationManager(location) !== "pnpm";
	const shrinkwraps = new Map<string, Promise<boolean>>();
	// npm's Node.inShrinkwrap: a tree parent owns or is inside a published shrinkwrap.
	const inPublishedShrinkwrap = async (
		directory: string,
	): Promise<boolean> => {
		const modules = `${sep}node_modules${sep}`;
		const index = directory.lastIndexOf(modules);
		const parent =
			index === -1 ? undefined : directory.slice(0, index);
		if (
			!parent ||
			parent === appDirectory ||
			!parent.includes(modules)
		)
			return false;
		let result = shrinkwraps.get(parent);
		if (!result) {
			result = (async () =>
				(await existingRealPath(
					join(parent, "npm-shrinkwrap.json"),
				)) !== undefined || inPublishedShrinkwrap(parent))();
			shrinkwraps.set(parent, result);
		}
		return result;
	};
	// npm's Edge.satisfiedBy checks the raw request when the target has its own
	// published shrinkwrap or sits inside one.
	// pnpm does not read the npm-shrinkwrap.json files of the packages it
	// installs, including ones it links from outside its installation.
	const usesRawRequest = async (
		directory: string,
		location: string,
	): Promise<boolean> =>
		installationManager(location) !== "pnpm" &&
		((await existingRealPath(
			join(directory, "npm-shrinkwrap.json"),
		)) !== undefined ||
			(await inPublishedShrinkwrap(directory)));
	// pnpm never reads package-lock.json, so an npm lock beside its installation is stale.
	const activeLockEntry = (location: string) =>
		lock && installationManager(location) !== "pnpm"
			? lock.packages?.[lockKey(lock, location)]
			: undefined;
	// Each slot Node may search is checked: an ancestor slot can belong to a
	// different installation than the nearest one.
	const findActiveLockedChild = (
		directory: string,
		name: string,
	) =>
		lock
			? findLockedPackage(
					lock,
					directory,
					name,
					(location) => installationManager(location) !== "pnpm",
					// Node binds an installed pnpm slot before any farther one.
					(location) =>
						installationManager(location) === "pnpm" &&
						existsSync(join(location, "package.json")),
				)
			: undefined;
	const pnpmLocators = new Map<
		string,
		Promise<ReadonlyMap<string, string>>
	>();
	// The installing package manager records whether a folder holds a local copy:
	// pnpm's hoisted linker can serve a registry range from a file: package.
	const recordedOrigin = async (
		location: string,
		manifest: PackageJson,
		requirement?: string,
	): Promise<"local" | "registry" | "other" | undefined> => {
		const installation = installedAt(location);
		if (installation?.manager === "pnpm") {
			let locators = pnpmLocators.get(installation.directory);
			if (!locators) {
				locators = readPnpmHoistedLocators(
					installation.directory,
				);
				pnpmLocators.set(installation.directory, locators);
			}
			// pnpm applied a patch: the installed contents are not the registry's.
			const bound = (
				await pnpmLocalBindings(installation.directories)
			).keyOf(
				await realpath(location).catch(() => location),
				location,
			);
			// A patch recorded for another version is left from an earlier install.
			if (
				bound !== undefined &&
				pnpmPatched(bound) &&
				(
					await pnpmLocalBindings(installation.directories)
				).versionOfAt(
					bound,
					await realpath(location).catch(() => location),
					location,
				) === manifest.version &&
				withoutPeers(bound).slice(0, bound.indexOf("@", 1)) ===
					manifest.name
			)
				return "local";
			// The hoisted linker records a folder's key by location; an isolated
			// install's key comes from its identity-checked store folder.
			const key = (await locators).get(location) ?? bound;
			if (key === undefined) return undefined;
			// Metadata left from an earlier install describes another version.
			const recordedVersion = (
				await pnpmLocalBindings(installation.directories)
			).versionOfAt(
				key,
				await realpath(location).catch(() => location),
				location,
			);
			const recordedName = withoutPeers(key).slice(
				0,
				key.indexOf("@", 1),
			);
			if (
				(recordedVersion !== undefined &&
					recordedVersion !== manifest.version) ||
				(typeof manifest.name === "string" &&
					recordedName !== manifest.name)
			)
				return undefined;
			const reference = withoutPeers(key).slice(
				key.indexOf("@", 1) + 1,
			);
			// A Git or remote tarball copy, such as one an override installs for
			// a registry range, holds contents the registry does not serve.
			const bindings = await pnpmLocalBindings(
				installation.directories,
			);
			const real = await realpath(location).catch(
				() => location,
			);
			return /^(?:file|link):/.test(reference) ||
				bindings.gitOrigin(real, location, manifest) !==
					undefined ||
				bindings.remoteOrigin(real, location, manifest) !==
					undefined
				? "local"
				: semver.valid(reference)
					? "registry"
					: "other";
		}
		const origin = await npmCurrentOrigin(location, manifest);
		if (!origin) return undefined;
		// npm records a remote tarball request by its URL, which reads like a
		// registry mirror's; for that request it is the local source.
		if (
			requirement !== undefined &&
			/^https?:\/\//i.test(requirement) &&
			origin.resolved === requirement
		)
			return "local";
		if (
			origin.resolved.startsWith("file:") ||
			origin.entry.link === true ||
			/^(?:git(?:\+[a-z]+)?|github|gitlab|bitbucket|gist):/.test(
				origin.resolved,
			)
		)
			return "local";
		return hasLocalLockOrigin({ resolved: origin.resolved })
			? "other"
			: "registry";
	};
	// A local tarball or folder whose package.json names the installed package
	// and version: evidence, without install records, that it supplied the copy.
	const localSourceMatches = async (
		name: string,
		requirement: string,
		directory: string,
		installedDirectory: string,
		useOverrideBase = false,
		declarerSlot?: string,
	): Promise<boolean> => {
		// npm's rows say nothing about a declarer pnpm linked into its slot,
		// such as a workspace folder: its requests resolve from that folder.
		const pnpmDeclarer =
			declarerSlot !== undefined &&
			installationManager(declarerSlot) === "pnpm";
		// npm resolves an archive-installed declarer's requests beside its
		// archive, which package-lock.json records for the declarer's folder.
		// Only a record of the installed declarer names its archive: npm's
		// hidden lockfile first, then a package-lock.json row of its version.
		const declarerManifest = await readJsonFile<{
			name?: string;
			version?: string;
		}>(join(directory, "package.json")).catch(() => undefined);
		const current =
			declarerManifest && !pnpmDeclarer
				? await npmOrigin(directory, declarerManifest)
				: undefined;
		const declarerRow = pnpmDeclarer
			? undefined
			: activeLockEntry(directory);
		const declarer = current
			? {
					resolved: current.resolved,
					directory: current.directory,
				}
			: lock &&
				  declarerRow !== undefined &&
				  declarerRow.version === declarerManifest?.version &&
				  (declarerRow.name ?? slotNameOf(directory)) ===
						declarerManifest?.name
				? {
						resolved: declarerRow.resolved,
						directory: lock.directory,
					}
				: undefined;
		const archive = declarer?.resolved
			? localRequestPath(
					name,
					declarer.resolved,
					declarer.directory,
				)
			: undefined;
		// npm's current record decides the base; an older row's archive that
		// still exists must hold the installed declarer.
		// npm resolves an overridden edge's request from the override root,
		// as the resolver does.
		const bases = useOverrideBase
			? [overrideDirectory]
			: await archiveBases(
					archive,
					current !== undefined,
					directory,
					current ? undefined : declarerRow?.integrity,
				);
		return someBase(bases, async (base) => {
			const request =
				base === undefined
					? undefined
					: localRequestPath(name, requirement, base);
			return (
				request !== undefined &&
				(await sourceMatches(
					request.path,
					request.type,
					installedDirectory,
				)) === true
			);
		});
	};
	const provenance = await readInstalledProvenance(
		appRoot,
		developmentFirst,
		overrides,
		usesRawRequest,
		recordedOrigin,
		localSourceMatches,
	);
	const findInstalledPackage = async (
		base: string,
		name: string,
		runtimeRequirement?: string,
		compatible?: (candidate: InstalledSource) => boolean,
	) => {
		const installed = await readInstalledSource(
			base,
			name,
			includeLocal,
			runtimeRequirement,
			provenance,
			appRoot,
			compatible,
		);
		if (!installed || installed.local) return installed;
		// npm's fresh hidden lockfile describes the current copy; an older
		// package-lock.json row decides only without it.
		const current = await npmCurrentOrigin(
			installed.location,
			installed.manifest,
		);
		const entry = activeLockEntry(installed.location);
		// An older row's archive or folder that still exists must hold this
		// copy: a registry copy can share the version of a fork it replaced.
		const contradicted = async () => {
			const located =
				lock && entry?.resolved && !entry.link
					? localRequestPath(
							name,
							entry.resolved,
							lock.directory,
						)
					: undefined;
			// An archive rebuilt since the row recorded its digest no longer
			// shows what npm installed.
			const matches =
				located !== undefined &&
				(await existingRealPath(located.path)) !== undefined
					? await sourceMatches(
							located.path,
							located.type,
							installed.directory,
							entry?.integrity,
						)
					: undefined;
			// An archive that still has the digest npm recorded is what npm
			// installed: a copy that differs from it may have changed after the
			// install, so it stays a local copy, delivered as installed, rather
			// than a registry tarball. A path that is no archive checks nothing.
			return matches === "unread" || matches === false;
		};
		if (
			current
				? !hasLocalLockOrigin({
						resolved: current.resolved,
						link: current.entry.link === true,
					})
				: !lock ||
					!entry ||
					!hasLocalLockOrigin(entry) ||
					!(await matchesLockedInstallation(
						lock,
						entry,
						installed,
					)) ||
					(await contradicted())
		)
			return installed;
		if (!includeLocal && (compatible?.(installed) ?? true))
			throw localRuntimeSourceRequired(name);
		return { ...installed, local: true };
	};
	// npm's fresh hidden lockfile decides a lock-only owner's child before an
	// older package-lock.json row does.
	const ownsCurrentLocalChild = async (
		specBase: string | undefined,
		name: string,
		spec: string,
		installed: InstalledSource,
	): Promise<boolean> => {
		const request = specBase
			? localRequestPath(name, spec, specBase)
			: undefined;
		const current =
			request &&
			(await npmOrigin(installed.location, installed.manifest));
		// npm records a linked folder by its target, relative to the lockfile.
		if (request && current)
			return samePath(
				current.entry.link === true
					? resolve(current.directory, current.resolved)
					: current.resolved.startsWith("file:")
						? localRequestPath(
								name,
								current.resolved,
								current.directory,
							)?.path
						: undefined,
				request.path,
			);
		// npm's hidden lockfile records a remote tarball's current URL.
		const remote = request
			? undefined
			: remoteRequest(name, spec);
		const recordedRemote =
			remote &&
			(await npmOrigin(installed.location, installed.manifest));
		if (remote && recordedRemote)
			return recordedRemote.resolved === remote;
		// npm's hidden lockfile also records a Git dependency's current commit.
		const git = request ? undefined : gitRequest(name, spec);
		const recordedGit =
			git &&
			(await npmOrigin(installed.location, installed.manifest));
		if (git && recordedGit)
			return satisfiesGitRequest(
				git,
				recordedGit.resolved,
				installed.version,
			);
		// npm's rows say nothing about a pnpm slot: pnpm's own record names a
		// Git commit or remote tarball URL, and only its contents can show a
		// local source supplied it.
		const installation = installedAt(installed.location);
		if (installation?.manager === "pnpm") {
			const remote = request
				? undefined
				: remoteRequest(name, spec);
			if (remote)
				return (
					(
						await pnpmLocalBindings(installation.directories)
					).remoteOrigin(
						installed.directory,
						installed.location,
						installed.manifest,
					) === pnpmTarballUrl(remote)
				);
			if (git) {
				const origin = (
					await pnpmLocalBindings(installation.directories)
				).gitOrigin(
					installed.directory,
					installed.location,
					installed.manifest,
				);
				return (
					origin !== undefined &&
					satisfiesGitRequest(
						git,
						origin,
						installed.version,
						true,
					)
				);
			}
			// pnpm's record of a registry copy refutes a local request.
			if (
				(
					await pnpmLocalBindings(installation.directories)
				).registryInstall(
					installed.directory,
					installed.location,
					installed.manifest,
				)
			)
				return false;
			return (
				request !== undefined &&
				(await sourceMatches(
					request.path,
					request.type,
					installed.directory,
				)) === true
			);
		}
		return ownsLockOnlyLocalChild(
			lock,
			specBase,
			name,
			spec,
			installed,
		);
	};
	const lockedOrigin = (
		installed: InstalledSource,
	): string | undefined => {
		const row = activeLockEntry(installed.location);
		// npm omits a row's name when it matches the slot's.
		return row?.resolved &&
			row.version === installed.version &&
			(row.name ?? slotNameOf(installed.location)) ===
				installed.manifest.name
			? row.resolved
			: undefined;
	};
	// What npm's current record, or the existing requested source, says about
	// an installed owner's local child: it agrees, contradicts, or says nothing.
	const localChildEvidence = async (
		specBase: string | undefined,
		name: string,
		spec: string,
		installed: InstalledSource,
	): Promise<"agrees" | "contradicts" | "none"> => {
		const request = specBase
			? localRequestPath(name, spec, specBase)
			: undefined;
		// npm's current row also records a Git dependency's commit.
		const git = request ? undefined : gitRequest(name, spec);
		if (git) {
			// pnpm records the commit of a slot it installed itself, and a
			// registry install there is no Git request's copy.
			const installation = installedAt(installed.location);
			if (
				installation?.manager === "pnpm" &&
				(
					await pnpmLocalBindings(installation.directories)
				).registryInstall(
					installed.directory,
					installed.location,
					installed.manifest,
				)
			)
				return "contradicts";
			// A pnpm record of another version than the folder holds conflicts
			// with the copy: pnpm did not install what is there now.
			let pnpmKey: string | undefined;
			if (installation?.manager === "pnpm") {
				const bindings = await pnpmLocalBindings(
					installation.directories,
				);
				const key = bindings.keyOf(
					installed.directory,
					installed.location,
				);
				pnpmKey = key;
				const recorded =
					key === undefined
						? undefined
						: bindings.versionOfAt(
								key,
								installed.directory,
								installed.location,
							);
				if (
					recorded !== undefined &&
					recorded !== installed.version
				)
					return "contradicts";
			}
			const recordedGit =
				installation?.manager === "pnpm"
					? (
							await pnpmLocalBindings(installation.directories)
						).gitOrigin(
							installed.directory,
							installed.location,
							installed.manifest,
						)
					: ((
							await npmOrigin(
								installed.location,
								installed.manifest,
							)
						)?.resolved ??
						// Without npm's hidden lockfile, package-lock.json records
						// the installed copy's commit while its identity matches.
						lockedOrigin(installed));
			// pnpm's current record of another kind, such as a file: archive,
			// is no Git request's copy; only a slot without a record leaves the
			// other checks to decide.
			if (recordedGit === undefined)
				return pnpmKey === undefined ? "none" : "contradicts";
			return satisfiesGitRequest(
				git,
				recordedGit,
				installed.version,
				installation?.manager === "pnpm",
			)
				? "agrees"
				: "contradicts";
		}
		// npm's dep-valid compares a remote tarball request with the URL it
		// recorded for the installed copy.
		const remote = request
			? undefined
			: remoteRequest(name, spec);
		if (!request && !remote) return "none";
		// pnpm's record of a registry copy refutes a local or remote tarball
		// request, also below an owner pnpm did not install.
		const pnpm = installedAt(installed.location);
		if (
			pnpm?.manager === "pnpm" &&
			(
				await pnpmLocalBindings(pnpm.directories)
			).registryInstall(
				installed.directory,
				installed.location,
				installed.manifest,
			)
		)
			return "contradicts";
		if (remote) {
			const bindings =
				pnpm?.manager === "pnpm"
					? await pnpmLocalBindings(pnpm.directories)
					: undefined;
			const recorded = bindings
				? bindings.remoteOrigin(
						installed.directory,
						installed.location,
						installed.manifest,
					)
				: ((
						await npmOrigin(
							installed.location,
							installed.manifest,
						)
					)?.resolved ?? lockedOrigin(installed));
			// pnpm's current record of another kind, such as a file: archive, is
			// no remote request's copy; only a slot without a record leaves the
			// other checks to decide.
			if (recorded === undefined)
				return bindings?.keyOf(
					installed.directory,
					installed.location,
				) === undefined
					? "none"
					: "contradicts";
			return recorded ===
				(bindings ? pnpmTarballUrl(remote) : remote)
				? "agrees"
				: "contradicts";
		}
		if (!request) return "none";
		const current = await npmOrigin(
			installed.location,
			installed.manifest,
		);
		// Without a current record, an existing requested archive or folder
		// must have supplied the copy: by link, or by its packed contents.
		if (!current) {
			const source = await existingRealPath(request.path);
			// A removed archive leaves the row describing this copy to decide.
			if (source === undefined) {
				const recordedPath =
					lock && lockedOrigin(installed)?.startsWith("file:")
						? localRequestPath(
								name,
								lockedOrigin(installed)!,
								lock.directory,
							)?.path
						: undefined;
				if (recordedPath === undefined) return "none";
				return (await samePath(recordedPath, request.path))
					? "agrees"
					: "contradicts";
			}
			if (source === installed.directory) return "agrees";
			// A lock row for this archive keeps its digest: a rebuilt archive
			// no longer shows what npm installed.
			const row = activeLockEntry(installed.location);
			const integrity =
				lock &&
				row?.resolved &&
				// Only a row describing this copy vouches for its archive.
				row.version === installed.version &&
				(row.name ?? slotNameOf(installed.location)) ===
					installed.manifest.name &&
				(await samePath(
					localRequestPath(name, row.resolved, lock.directory)
						?.path,
					request.path,
				))
					? row.integrity
					: undefined;
			const matches = await sourceMatches(
				request.path,
				request.type,
				installed.directory,
				integrity,
			);
			// A digest-confirmed archive is what npm installed, even where a
			// postinstall step changed the copy since.
			return matches === undefined
				? "none"
				: matches === true || matches === "changed"
					? "agrees"
					: "contradicts";
		}
		const recorded =
			current.entry.link === true
				? resolve(current.directory, current.resolved)
				: current.resolved.startsWith("file:")
					? localRequestPath(
							name,
							current.resolved,
							current.directory,
						)?.path
					: undefined;
		return recorded !== undefined &&
			(recorded === request.path ||
				((await existingRealPath(recorded)) ?? recorded) ===
					((await existingRealPath(request.path)) ??
						request.path))
			? "agrees"
			: "contradicts";
	};
	const lockedInstallation = async (
		locked: LockedSelection,
		base: string,
		name: string,
	): Promise<InstalledSource | undefined> => {
		if (!lock || !hasLocalLockOrigin(locked.metadata))
			return undefined;
		const installed = await inspectInstalledSource(
			base,
			name,
			undefined,
			provenance,
			appRoot,
		);
		if (
			!installed?.version ||
			installed.location !== locked.location
		)
			return undefined;
		const source = {
			...installed,
			version: installed.version,
			local: true,
		};
		return (await matchesLockedInstallation(
			lock,
			locked.metadata,
			source,
		))
			? source
			: undefined;
	};
	const selectLockedChild = async (
		locked: LockedSelection,
		childBase: string,
		name: string,
		optional: boolean,
	): Promise<DependencySource> => {
		const { location, metadata } = locked;
		if (hasLocalLockOrigin(metadata)) {
			if (!includeLocal) throw localRuntimeSourceRequired(name);
			const installed = await lockedInstallation(
				locked,
				childBase,
				name,
			);
			if (!installed) throw localRuntimeSourceRequired(name);
			return installed;
		}
		// An installed lock slot is one binding, whichever edge discovers it first.
		const installed = await inspectInstalledSource(
			childBase,
			name,
			undefined,
			provenance,
			appRoot,
		).catch((cause: unknown) => {
			// The lockfile still pins an optional package whose installed copy
			// cannot be read.
			if (optional) return undefined;
			throw cause;
		});
		if (
			installed?.version &&
			!installed.local &&
			installed.location === location &&
			installed.version === metadata.version &&
			(installed.registryName ?? name) ===
				(metadata.name ?? name)
		)
			return { ...installed, version: installed.version };
		return {
			version: metadata.version,
			...(metadata.name && metadata.name !== name
				? { registryName: metadata.name }
				: {}),
			metadata,
			lockLocation: location,
		};
	};
	const nodes = new Map<
		string,
		{
			source: DependencySource;
			dependency: ResolvedRuntimeDependency;
			edges: Array<{ location: string; optional: boolean }>;
			ancestry: string[];
		}
	>();
	// The first location each installed folder is emitted at, which a lock
	// reference to that folder reuses.
	const emittedBindings = new Map<string, string>();
	// Each name an installed folder is emitted under, and where: pnpm can link
	// one workspace folder under two names, such as an alias.
	const emittedSlots = new Map<string, Map<string, string>>();
	const pending: string[] = [];
	const roots: string[] = [];
	type Child = {
		peer: boolean;
		name: string;
		source: DependencySource;
		optional: boolean;
		/** The range a published shrinkwrap's owner keeps for its child. */
		declared?: string;
	};
	// Peer checks must not depend on whether their child nodes have been queued yet.
	const resolvedSources = new Map<
		string,
		Promise<{
			metadata: RegistryVersionMetadata;
			children: Child[];
			/** Bundled children's peers that the emitted ancestors must supply. */
			externalPeers: ReturnType<typeof externalBundledPeers>;
		}>
	>();
	const bundlePeers = new Map<
		string,
		Promise<ReturnType<typeof externalBundledPeers>>
	>();
	const identity = (name: string, source: DependencySource) =>
		source.directory ??
		source.lockLocation ??
		`${source.registryName ?? name}@${source.version}${source.overrides?.identity ?? ""}${pnpmContext(source)}`;
	// A lock reference can name a binding whose installed contents were already selected.
	const reconcileSource = (
		name: string,
		source: DependencySource,
	): DependencySource => {
		if (source.directory || !source.lockLocation) return source;
		const installed = nodes.get(
			emittedBindings.get(source.lockLocation) ?? "",
		)?.source;
		if (
			!installed?.directory ||
			installed.version !== source.version ||
			(installed.registryName ?? name) !==
				(source.registryName ?? name)
		)
			return source;
		return { ...installed, overrides: source.overrides };
	};

	const resolveSource = (
		packageName: string,
		source: DependencySource,
	) => {
		source = reconcileSource(packageName, source);
		// The slot name decides which bundled peers the package itself
		// provides, so an alias of the same release resolves on its own.
		const key = JSON.stringify([
			identity(packageName, source),
			source.directory,
			source.overrides?.identity,
			packageName,
		]);
		let result = resolvedSources.get(key);
		if (!result) {
			result = (async () => {
				// Use the same catalog-aware manifest as source discovery.
				const local = source.directory
					? await resolvePnpmCatalogs(
							await readJsonFile<PackageJson>(
								join(source.directory, "package.json"),
							),
							join(source.directory, "package.json"),
						)
					: undefined;
				const locked = source.directory
					? activeLockEntry(source.directory)
					: undefined;
				// An older package-lock.json row must not describe a copy that
				// npm's current hidden lockfile records from another origin.
				// npm's fresh hidden lockfile row describes the installed copy and
				// pins its tarball; an older package-lock.json row is a fallback.
				// A linked slot's own row names only its folder; its target's row
				// records the origin.
				const current =
					source.directory && source.location
						? await npmCurrentOrigin(source.location, {
								name: source.registryName ?? packageName,
								version: source.version,
							})
						: undefined;
				// A current registry row without its URL leaves the pin to the registry.
				// A copy planned from the registry never takes a local row's origin.
				// A public registry row with the current row's digest still names
				// the tarball that the current row leaves out.
				const confirmedPublic =
					current?.resolved === "" &&
					locked?.resolved &&
					!hasLocalLockOrigin(locked) &&
					locked.version === source.version &&
					(locked.name ?? packageName) ===
						(source.registryName ?? packageName) &&
					typeof locked.integrity === "string" &&
					// ssri reads an unparseable digest as none.
					typeof current.entry.integrity === "string" &&
					ssri
						.parse(current.entry.integrity)
						?.match(locked.integrity)
						? locked
						: undefined;
				const entry = current
					? current.resolved === "" ||
						current.resolved.startsWith("file:")
						? confirmedPublic
						: (current.entry as LockedPackage)
					: locked && !source.local && hasLocalLockOrigin(locked)
						? undefined
						: locked;
				const selected =
					(source.local || source.inBundle
						? (local as RegistryVersionMetadata)
						: undefined) ??
					source.metadata ??
					(entry?.version === source.version &&
					(entry.name ?? packageName) ===
						(source.registryName ?? packageName)
						? entry
						: await registry.resolve(
								source.registryName ?? packageName,
								source.version,
								appRoot,
							));
				// A row without its URL still records the installed tarball's
				// digest: the registry must serve those bytes.
				const installedIntegrity =
					current?.resolved === "" &&
					!source.local &&
					!source.inBundle &&
					typeof current.entry.integrity === "string" &&
					ssri.parse(current.entry.integrity)
						? current.entry.integrity
						: undefined;
				// Digests of a shared algorithm must agree; npm verifies the tarball
				// against the installed digest, which stays the pin.
				const served = selected.integrity
					? ssri.parse(selected.integrity)
					: undefined;
				const recorded = installedIntegrity
					? ssri.parse(installedIntegrity)
					: undefined;
				if (
					served &&
					recorded &&
					Object.keys(recorded).some(
						(algorithm) => algorithm in served,
					) &&
					!recorded.match(served)
				)
					throw new Error(
						`The configured npm registry serves ${source.registryName ?? packageName}@${source.version} with other contents than the installed copy that npm recorded. Reinstall the dependency and build again.`,
					);
				const metadata = {
					...selected,
					...(installedIntegrity
						? { integrity: installedIntegrity }
						: {}),
					// npm's hidden lockfile omits libc; the installed manifest keeps
					// it, as one string or a list.
					...(selected.libc === undefined &&
					local?.libc !== undefined
						? {
								libc: [local.libc as string | string[]].flat(),
							}
						: {}),
					bin: normalizePackageBin(
						source.registryName ?? packageName,
						local?.bin === undefined ? selected.bin : local.bin,
					),
					...(hasInstallLifecycleScripts(local?.scripts)
						? { hasInstallScript: true }
						: {}),
					...Object.fromEntries(
						[
							"dependencies",
							"optionalDependencies",
							"peerDependencies",
							"peerDependenciesMeta",
						].flatMap((field) =>
							local?.[field] === undefined
								? []
								: [[field, local[field]]],
						),
					),
				};
				// pnpm applies its recorded overrides while reading the installed
				// manifest, which keeps the declared ranges; npm's overrides say
				// nothing about a pnpm installation.
				const parentPackage = {
					name: source.registryName ?? packageName,
					version: source.version,
				};
				const pnpmOwner: PnpmOwner = {
					...parentPackage,
					...(source.pnpm
						? { key: source.pnpm.key }
						: {
								directory: source.directory,
								location: source.location,
							}),
				};
				const pnpmDirectories = await pnpmInstallation(
					source,
					pnpmOwner,
				);
				const pnpmRules =
					pnpmDirectories &&
					(await pnpmOverrides(pnpmDirectories, pnpmOwner));
				// A "-" override deletes the dependency from the field that declares
				// it, a peer included, as pnpm 10.33.2's overrideDeps does.
				if (pnpmRules)
					for (const field of [
						"dependencies",
						"optionalDependencies",
						"peerDependencies",
					] as const) {
						const declared = metadata[field];
						if (!declared) continue;
						const kept = Object.fromEntries(
							Object.entries(declared).filter(
								([name, range]) =>
									pnpmRules.forDependency(
										parentPackage,
										name,
										range,
									) !== undefined,
							),
						);
						if (
							Object.keys(kept).length !==
							Object.keys(declared).length
						)
							metadata[field] = kept;
					}
				metadata.bundleDependencies =
					normalizeBundleDependencies(
						local?.bundleDependencies ??
							local?.bundledDependencies ??
							selected.bundleDependencies,
						metadata.dependencies,
						metadata.optionalDependencies,
					);

				// pnpm's packageExtensions can add peers, which only its lockfile
				// records, keeping the manifest's own peerDependenciesMeta.
				// Peers that only pnpm's lockfile records, with its overrides applied.
				const lockedPeers = new Set<string>();
				if (pnpmDirectories) {
					const locked = (
						await pnpmLocalBindings(pnpmDirectories)
					).lockedPeers(pnpmOwner);
					const added = Object.entries(
						locked.peerDependencies,
					).filter(
						([name]) =>
							declared(metadata.peerDependencies, name) ===
							undefined,
					);
					for (const [name] of added) lockedPeers.add(name);
					if (added.length > 0)
						metadata.peerDependencies = {
							...metadata.peerDependencies,
							...Object.fromEntries(added),
						};
					// pnpm merges an extension's peerDependenciesMeta on its own,
					// also for a peer the manifest already declares.
					const meta = Object.entries(
						locked.peerDependenciesMeta,
					).filter(
						([name]) =>
							declared(metadata.peerDependencies, name) !==
								undefined &&
							declared(metadata.peerDependenciesMeta, name) ===
								undefined,
					);
					if (meta.length > 0)
						metadata.peerDependenciesMeta = {
							...metadata.peerDependenciesMeta,
							...Object.fromEntries(meta),
						};
				}

				const children: Child[] = [];
				const externalPeers: ReturnType<
					typeof externalBundledPeers
				> = [];
				const ranges = new Map<
					string,
					{
						range: string;
						optional: boolean;
						peer: boolean;
						added?: true;
					}
				>();
				for (const [name, range] of Object.entries(
					metadata.peerDependencies ?? {},
				))
					ranges.set(name, {
						range,
						optional:
							declared(metadata.peerDependenciesMeta, name)
								?.optional === true,
						peer: true,
						...(lockedPeers.has(name)
							? { added: true as const }
							: {}),
					});
				for (const [name, range] of Object.entries(
					metadata.dependencies ?? {},
				))
					ranges.set(name, {
						range,
						optional: false,
						peer: false,
					});
				for (const [name, range] of Object.entries(
					metadata.optionalDependencies ?? {},
				))
					ranges.set(name, {
						range,
						optional: true,
						peer: false,
					});
				// pnpm's packageExtensions add dependencies that the package's own
				// manifest omits. Its lockfile alone records them, with overrides
				// already applied, as the exact reference that pnpm resolved.
				if (pnpmDirectories)
					for (const [name, { optional, reference }] of (
						await pnpmLocalBindings(pnpmDirectories)
					).lockedNames(pnpmOwner)) {
						const declared = ranges.get(name);
						// pnpm makes an edge optional that an extension lists as
						// optional, also beside the manifest's own entry.
						// It then pins that declaration, which can ask for another
						// range than the manifest's.
						if (
							declared &&
							!declared.peer &&
							optional &&
							!declared.optional
						) {
							const superseding = lockedRange(name, reference);
							// A folder, link or archive has no registry release to
							// pin, and the manifest's range is no longer the request,
							// so the optional edge stays absent, as where pnpm
							// skipped it.
							if (superseding === undefined) ranges.delete(name);
							else
								ranges.set(name, {
									range: superseding,
									optional: true,
									peer: false,
									added: true,
								});
							continue;
						}
						// A peer is in the ranges already; peer metadata alone makes
						// no edge a peer, as pnpm's lockfile shows.
						if (declared) continue;
						const range = lockedRange(name, reference);
						// A folder, link or archive that an extension adds has no
						// registry release to pin, and its copy is pnpm's alone.
						// An optional one stays absent, as where pnpm skipped it.
						if (range === undefined && optional) continue;
						if (range === undefined)
							throw new Error(
								`The "install" dependency strategy cannot pin ${name} for ${packageName}: pnpm's packageExtensions add it from ${reference}, which has no registry release. Declare ${name} in the application or in ${packageName}'s own manifest.`,
							);
						ranges.set(name, {
							range,
							optional,
							peer: false,
							added: true,
						});
					}
				for (const [name, { range, optional, peer, added }] of [
					...ranges,
				].sort(([a], [b]) => compareNames(a, b))) {
					let override: ReturnType<
						ApplicationOverrides["forDependency"]
					>;
					// pnpm applied its overrides before it locked an added edge.
					if (added)
						override = {
							spec: range,
							context: source.overrides ?? overrides,
						};
					else if (pnpmRules) {
						const spec = pnpmRules.forDependency(
							parentPackage,
							name,
							range,
						);
						// A "-" override removes the dependency.
						if (spec === undefined) continue;
						override = {
							spec,
							context: source.overrides ?? overrides,
						};
					} else
						override = (
							source.overrides ?? overrides
						).forDependency(name, range);
					let locked =
						!source.directory && source.lockLocation
							? findActiveLockedChild(source.lockLocation, name)
							: undefined;
					const bundleMember =
						!peer && metadata.bundleDependencies?.includes(name);
					if (bundleMember && !source.directory) continue;

					const childBase = join(
						source.directory ??
							source.lockLocation ??
							appDirectory,
						"package.json",
					);
					let installed = locked
						? undefined
						: source.directory &&
							  !bundleMember &&
							  !source.inBundle
							? await findInstalledPackage(
									childBase,
									name,
									bundleMember || source.inBundle
										? range
										: override.spec,
									// The repeated lookup below applies the local-source gate once
									// this edge's compatibility is known.
									() => false,
								).catch((cause: unknown) => {
									// An optional child that cannot be read, or has no exact
									// version, is absent: a local edge is skipped below and a
									// registry edge falls back to its lock pin. A required one
									// still fails here.
									if (!optional) throw cause;
									return undefined;
								})
							: await inspectInstalledSource(
									childBase,
									name,
									range,
									provenance,
									appRoot,
								).catch((cause: unknown) => {
									// The same holds below a lock-only or bundled parent.
									if (!optional) throw cause;
									return undefined;
								});
					// Only a copy inside the bundling package came from its archive; a
					// listed member the archive omitted resolves like any dependency.
					const inBundle = Boolean(
						installed &&
						!peer &&
						((bundleMember &&
							source.directory &&
							bundleRelativePath(
								source.directory,
								installed.directory,
							) !== undefined) ||
							(source.inBundle &&
								source.bundleRoot &&
								bundleRelativePath(
									source.bundleRoot,
									installed.directory,
								) !== undefined)),
					);
					// Like a bundle, npm checks a shrinkwrapped binding against the raw range.
					const shrinkwrapped =
						!inBundle &&
						installed !== undefined &&
						(await usesRawRequest(
							installed.directory,
							installed.location,
						));
					const edgeSpec =
						inBundle || shrinkwrapped ? range : override.spec;
					// npm 10.9.0's dep-valid resolves even a raw bundled or shrinkwrapped
					// request from the override root when an override matches the edge
					// (from-path.js reads the edge's override, not the spec it checks).
					const useOverrideBase = override.useOverrideBase;
					const requirement = parseRuntimeRequirement(
						name,
						edgeSpec,
					);
					const compatible = (candidate: {
						version: string;
						registryName?: string;
					}) =>
						(requirement.requirement === undefined ||
							requirement.requirement === "*" ||
							isRegistryTag(requirement.requirement) ||
							semver.satisfies(
								candidate.version,
								requirement.requirement,
								{ loose: true },
							)) &&
						((!isRegistryAlias(edgeSpec) &&
							requirement.name === name) ||
							(candidate.registryName ?? name) ===
								requirement.name);
					if (
						installed &&
						source.directory &&
						!inBundle &&
						!requirement.local
					)
						installed = await findInstalledPackage(
							childBase,
							name,
							shrinkwrapped ? range : override.spec,
							compatible,
						);

					if (!inBundle && requirement.local) {
						const specBases = useOverrideBase
							? [overrideDirectory]
							: source.directory
								? await installedRequestBases(
										{ ...source, directory: source.directory },
										packageName,
									)
								: [
										localDependencyBase(
											lock,
											source,
											packageName,
										),
									];
						const pnpmFileRequest = (
							ownerSource: string,
						): string | PnpmWorkspaceRequest | undefined => {
							// A workspace: range names a workspace project, not a path.
							if (/^workspace:(?!\.)/.test(edgeSpec)) {
								const target = parseRuntimeRequirement(
									name,
									edgeSpec,
								);
								return {
									workspace: target.name,
									range: target.requirement,
								};
							}
							return localRequestPath(
								name,
								edgeSpec,
								useOverrideBase
									? overrideDirectory
									: ownerSource,
							)?.path;
						};
						if (optional) {
							const candidate =
								installed ??
								(await inspectInstalledSource(
									childBase,
									name,
									edgeSpec,
									provenance,
									appRoot,
								).catch(() => undefined));
							if (!candidate?.version) continue;
							const installedSource = {
								...candidate,
								version: candidate.version,
							};
							// pnpm's own record decides for a package it installed; npm's rules
							// apply where pnpm's metadata does not describe the owner. A Git
							// request's commit is checked against pnpm's record below.
							const pnpmBinding = gitRequest(name, edgeSpec)
								? undefined
								: await hasPnpmLocalBinding(
										source.directory,
										name,
										installedSource,
										pnpmFileRequest,
										remoteRequest(name, edgeSpec),
										{
											name: source.registryName ?? packageName,
											version: source.version,
										},
									);
							// pnpm's record of a registry copy is no local request's copy.
							const candidateInstall = installedAt(
								candidate.location,
							);
							if (
								pnpmBinding === undefined &&
								!gitRequest(name, edgeSpec) &&
								candidateInstall?.manager === "pnpm" &&
								(
									await pnpmLocalBindings(
										candidateInstall.directories,
									)
								).registryInstall(
									installedSource.directory,
									installedSource.location,
									installedSource.manifest,
								)
							)
								continue;
							// pnpm records the commit of a Git child, or the URL of a remote
							// tarball child, in a slot it installed, also below an owner it
							// did not install.
							const pnpmRecord =
								pnpmBinding === undefined &&
								(gitRequest(name, edgeSpec) ||
									remoteRequest(name, edgeSpec)) &&
								installedAt(candidate.location)?.manager ===
									"pnpm"
									? await localChildEvidence(
											undefined,
											name,
											edgeSpec,
											installedSource,
										)
									: undefined;
							if (
								pnpmRecord !== undefined && pnpmRecord !== "none"
									? pnpmRecord === "contradicts"
									: pnpmBinding === undefined
										? !(await someBase(specBases, (specBase) =>
												matchesOptionalLocalRequest(
													activeLockEntry(candidate.location)
														? lock
														: undefined,
													specBase,
													source.directory,
													name,
													edgeSpec,
													installedSource,
													npmOrigin,
												),
											))
										: !pnpmBinding
							)
								continue;
						}
						const selected = await findInstalledPackage(
							childBase,
							name,
							edgeSpec,
						);
						// pnpm's record of a required local edge decides as for an
						// optional one.
						const pnpmBinding =
							selected?.version &&
							source.directory &&
							!gitRequest(name, edgeSpec)
								? await hasPnpmLocalBinding(
										source.directory,
										name,
										{ ...selected, version: selected.version },
										pnpmFileRequest,
										remoteRequest(name, edgeSpec),
										{
											name: source.registryName ?? packageName,
											version: source.version,
										},
									)
								: undefined;
						if (pnpmBinding === false)
							throw unresolved(name, packageName, range, peer);
						// An optional edge already proved or skipped its candidate.
						if (
							!optional &&
							selected &&
							pnpmBinding === undefined &&
							(source.directory
								? await contradictedForEveryBase(
										specBases,
										// A copy that a farther folder holds can be another
										// package's; only evidence makes it this owner's.
										// The application's override asks for every copy in its
										// reach, and workspace: names a project to link.
										!useOverrideBase &&
											!/^workspace:/.test(edgeSpec) &&
											![source.location, source.directory].some(
												(owner) =>
													owner !== undefined &&
													selected.location ===
														join(owner, "node_modules", name),
											),
										(specBase) =>
											localChildEvidence(
												specBase,
												name,
												edgeSpec,
												selected,
											),
									)
								: !(await someBase(specBases, (specBase) =>
										ownsCurrentLocalChild(
											specBase,
											name,
											edgeSpec,
											selected,
										),
									)))
						)
							throw unresolved(name, packageName, range, peer);
						installed = selected;
					}
					// An entry that cannot satisfy this edge is not its binding, local or not.
					if (
						locked &&
						!compatible({
							version: locked.metadata.version,
							registryName: locked.metadata.name,
						})
					)
						locked = undefined;
					let child: DependencySource | undefined =
						locked && !requirement.local
							? await selectLockedChild(
									locked,
									childBase,
									name,
									optional,
								)
							: installed?.version &&
								  (!installed.local || includeLocal || inBundle)
								? { ...installed, version: installed.version }
								: undefined;
					if (child && inBundle)
						child = {
							...child,
							local: false,
							inBundle: true,
							bundleRoot: source.bundleRoot ?? source.directory,
						};

					// pnpm's lockfile pins the variants it skipped on this host.
					const pin =
						pnpmDirectories && !inBundle
							? (
									await pnpmLocalBindings(pnpmDirectories)
								).registryPin(pnpmOwner, name)
							: undefined;
					const pinned =
						pin &&
						compatible({
							version: pin.version,
							registryName: pin.name,
						})
							? pin
							: undefined;
					// An optional peer that pnpm did not pin may stay absent.
					if (!child && peer && optional && !pinned) continue;
					if (
						!inBundle &&
						requirement.local &&
						(!includeLocal || !child)
					)
						throw localRuntimeSourceRequired(name);
					if (child && !compatible(child)) {
						// An installed parent's optional registry edge can still have a
						// contextual lock pin that npm skipped on this platform.
						if (
							(source.directory &&
								!optional &&
								!(added && pinned)) ||
							requirement.local ||
							// Another edge's local copy gives way to this edge's pin.
							(child.local && !(optional && pinned))
						)
							throw unresolved(name, packageName, range);
						child = undefined;
					}
					// The lookup past a skipped variant, or for a skipped owner, can
					// reach another version that a farther folder holds, which is not
					// this owner's. An added edge names no range to check it by.
					if (
						child &&
						pinned &&
						(source.pnpm || optional || added) &&
						!requirement.local &&
						(child.version !== pinned.version ||
							(child.registryName ?? name) !== pinned.name ||
							!(await holdsPnpmKey(child, pinned.key)))
					)
						child = undefined;
					if (!child) {
						if (peer && optional && !pinned) continue;
						if (
							requirement.local ||
							(source.directory &&
								!optional &&
								!(added && pinned))
						)
							throw unresolved(name, packageName, range, peer);
						// A required edge that only pnpm's lockfile records needs its
						// target there; a missing one shows an incomplete lockfile.
						if (
							added &&
							!pinned &&
							!source.directory &&
							!optional
						)
							throw unresolved(name, packageName, range, peer);
						// A patched package's contents are not the registry's.
						if (pinned?.patched)
							throw localRuntimeSourceRequired(name);
						locked = pinned
							? undefined
							: findActiveLockedChild(
									source.directory ??
										source.lockLocation ??
										appDirectory,
									name,
								);
						if (
							locked &&
							!compatible({
								version: locked.metadata.version,
								registryName: locked.metadata.name,
							})
						)
							locked = undefined;
						if (locked)
							child = await selectLockedChild(
								locked,
								childBase,
								name,
								optional,
							);
						// npm ci rejects a lock whose package lacks a regular dependency; only
						// optional and peer edges may be absent from a valid lock.
						else if (
							!pinned &&
							source.lockLocation &&
							!optional &&
							!peer
						)
							throw unresolved(name, packageName, range);
						else {
							// npm would install an unpinned child fresh, so its before
							// cutoff applies.
							let childMetadata: RegistryVersionMetadata;
							try {
								childMetadata = pinned
									? await registry.resolve(
											pinned.name,
											pinned.version,
											appRoot,
										)
									: await registry.resolve(
											requirement.name,
											requirement.requirement,
											appRoot,
											true,
										);
							} catch (cause) {
								// npm installs the owner without an optional dependency that
								// the registry does not serve, or that its cutoff rules out;
								// any other failure still stops.
								// An optional peer whose pinned release is gone stays absent.
								if (
									optional &&
									cause instanceof NoEligibleVersion
								)
									continue;
								throw cause;
							}
							const version =
								pinned?.version ??
								childMetadata.version ??
								semver.valid(requirement.requirement);
							if (!version)
								throw new Error(
									`The "install" dependency strategy cannot pin ${name}@${range} to an exact version.`,
								);
							if (
								!compatible({
									version,
									registryName:
										childMetadata.name ??
										pinned?.name ??
										requirement.name,
								})
							)
								throw unresolved(name, packageName, range);
							child = {
								version,
								...((childMetadata.name ??
									pinned?.name ??
									requirement.name) !== name
									? {
											registryName:
												childMetadata.name ??
												pinned?.name ??
												requirement.name,
										}
									: {}),
								// The registry must serve the bytes pnpm locked.
								metadata: {
									...childMetadata,
									...(pinned?.integrity
										? { integrity: pinned.integrity }
										: {}),
								},
								...(pinned
									? {
											pnpm: {
												directories: pinned.directories,
												key: pinned.key,
											},
										}
									: {}),
							};
						}
					}
					children.push({
						name,
						source: { ...child, overrides: override.context },
						optional,
						peer,
						// A bundle owner, like a shrinkwrap, keeps its raw range for a
						// child its archive supplies.
						...((shrinkwrapped || child.inBundle) &&
						!child.local &&
						semver.validRange(range, { loose: true }) !== null
							? { declared: range }
							: {}),
					});
				}
				if (
					!source.directory &&
					metadata.bundleDependencies?.length
				) {
					const specifier =
						metadata.resolved ??
						`${source.registryName ?? packageName}@${source.version}`;
					const key = JSON.stringify([
						specifier,
						metadata.integrity,
					]);
					let required = bundlePeers.get(key);
					if (!required) {
						required = readRegistryTarball(
							specifier,
							appRoot,
						).then((bytes) =>
							externalBundledPeers(bytes, metadata.integrity),
						);
						bundlePeers.set(key, required);
					}
					for (const {
						child,
						name,
						range,
						optional,
					} of await required) {
						// Node resolves a bundled child's peer to the enclosing owner when the
						// owner is installed under that peer's name.
						if (
							name === packageName &&
							satisfiesRequirement(name, range, {
								name: source.registryName ?? packageName,
								version: source.version,
							})
						)
							continue;
						// A required peer needs a provider that is always installed.
						const provider = children.find(
							(edge) =>
								edge.name === name &&
								(optional || !edge.optional),
						);
						// Without an own provider, Node looks the peer up from where the
						// owner is emitted; that is checked once every node is placed.
						if (!provider) {
							externalPeers.push({
								child,
								name,
								range,
								optional,
							});
							continue;
						}
						if (
							!satisfiesRequirement(name, range, {
								name: provider.source.registryName ?? name,
								version: provider.source.version,
							})
						)
							throw new Error(
								`The install dependency strategy cannot pin ${packageName}: bundled ${child} needs external peer ${name}@${range}. Declare that peer on the bundle owner or install the owner before building.`,
							);
					}
				}
				return { metadata, children, externalPeers };
			})();
			resolvedSources.set(key, result);
		}
		return result;
	};
	// Reusing one installed binding must retain every caller's effective children.
	const sameDependencyContext = async (
		name: string,
		left: DependencySource,
		right: DependencySource,
		seen = new Set<string>(),
	): Promise<boolean> => {
		left = reconcileSource(name, left);
		right = reconcileSource(name, right);
		const binding = (source: DependencySource) => [
			source.directory,
			source.lockLocation,
			source.registryName ?? name,
			source.version,
			source.local ?? false,
			source.inBundle ?? false,
			source.bundleRoot,
			pnpmContext(source),
		];
		const leftBinding = JSON.stringify(binding(left));
		const rightBinding = JSON.stringify(binding(right));
		if (leftBinding !== rightBinding) return false;
		if (left.overrides?.identity === right.overrides?.identity)
			return true;
		const pair = JSON.stringify([
			leftBinding,
			left.overrides?.identity,
			right.overrides?.identity,
		]);
		if (seen.has(pair)) return true;
		seen.add(pair);
		const [a, b] = await Promise.all([
			resolveSource(name, left),
			resolveSource(name, right),
		]);
		if (a.children.length !== b.children.length) return false;
		for (const [index, child] of a.children.entries()) {
			const other = b.children[index]!;
			if (
				child.name !== other.name ||
				child.optional !== other.optional ||
				child.peer !== other.peer ||
				!(await sameDependencyContext(
					child.name,
					child.source,
					other.source,
					seen,
				))
			)
				return false;
		}
		return true;
	};

	// Slots that must hold nothing for an absent optional peer, found while an
	// earlier layout hoisted another package's copy there.
	const keptAbsent = new Set<string>();
	const packageLocation = (scope: string, name: string) =>
		`${scope ? `${scope}/` : ""}node_modules/${name}`;
	// Installed bindings constrain peers even before their output nodes are emitted.
	const contexts = new Map<string, string | undefined>();
	const reservations = new Set<string>();
	const reserve = (
		location: string,
		key: string | undefined,
	) => {
		contexts.set(location, key);
		reservations.add(location);
	};
	const installedBindings = new Map<
		string,
		Promise<string | undefined>
	>();
	const bindingAt = (scope: string, name: string) => {
		const location = packageLocation(scope, name);
		let result = installedBindings.get(location);
		if (!result) {
			result = (async () => {
				const owner = nodes.get(scope)?.source;
				const locked =
					!owner?.directory && owner?.lockLocation
						? findActiveLockedChild(owner.lockLocation, name)
						: undefined;
				const base = scope
					? join(
							owner?.directory ??
								owner?.lockLocation ??
								appDirectory,
							"package.json",
						)
					: appManifestPath;
				if (locked) {
					const installed = await lockedInstallation(
						locked,
						base,
						name,
					);
					return installed?.directory ?? locked.location;
				}
				return readInstalledBindingPath(base, name);
			})();
			installedBindings.set(location, result);
		}
		return result;
	};
	const contextIdentity = async (
		scope: string,
		name: string,
	) => {
		const location = packageLocation(scope, name);
		if (!contexts.has(location)) {
			const installed = await bindingAt(scope, name);
			if (installed) contexts.set(location, installed);
		}
		return contexts.get(location);
	};
	const place = async (
		name: string,
		source: DependencySource,
		parent = "",
	): Promise<string> => {
		source = reconcileSource(name, source);
		// The parent tarball, rather than hoisting, owns these filesystem locations.
		if (
			source.inBundle &&
			source.bundleRoot &&
			source.directory
		) {
			const bundledPath = bundleRelativePath(
				source.bundleRoot,
				source.directory,
			);
			let owner = parent;
			while (
				owner &&
				nodes.get(owner)?.source.directory !== source.bundleRoot
			)
				owner = parentLocation(owner);
			if (owner && bundledPath !== undefined)
				parent = parentLocation(
					`${owner}/${bundledPath.split("\\").join("/")}`,
				);
		}

		const key = identity(name, source);
		const { metadata, children } = await resolveSource(
			name,
			source,
		);
		// npm's ordinary edge replaces a peer edge of the same name.
		const peers = Object.keys(metadata.peerDependencies ?? {})
			.filter(
				(peer) =>
					declared(metadata.dependencies, peer) === undefined &&
					declared(metadata.optionalDependencies, peer) ===
						undefined,
			)
			.map((peer) => {
				const child = children.find(({ name }) => name === peer);
				return [
					peer,
					child ? identity(peer, child.source) : undefined,
				] as const;
			});
		let ancestor = parent;
		const available: string[] = [];
		let reused: string | undefined;
		while (true) {
			const location = packageLocation(ancestor, name);
			if (ancestor !== parent && keptAbsent.has(location)) break;
			const actual = await contextIdentity(ancestor, name);
			if (contexts.has(location) && actual !== key) break;
			let peersMatch = true;
			for (const [peer, expected] of peers) {
				const actual = await contextIdentity(ancestor, peer);
				if (
					(contexts.has(packageLocation(ancestor, peer)) &&
						actual !== expected) ||
					// Standing here would put this peer where another package
					// needs none.
					(ancestor !== parent &&
						expected !== undefined &&
						keptAbsent.has(packageLocation(ancestor, peer)))
				)
					peersMatch = false;
			}
			if (!peersMatch) break;
			available.push(ancestor);
			const existing = nodes.get(location);
			if (existing) {
				if (
					!(await sameDependencyContext(
						name,
						existing.source,
						source,
					))
				)
					throw unresolved(name);
				reused = location;
				break;
			}
			if (!ancestor || source.inBundle) break;
			ancestor = parentLocation(ancestor);
		}
		const location =
			reused ??
			packageLocation(available.at(-1) ?? parent, name);
		if (
			reservations.has(location) &&
			contexts.get(location) !== key
		)
			throw unresolved(name);
		const ancestry = nodes.get(parent)?.ancestry ?? [];
		if (!reused && ancestry.includes(key))
			throw new Error(
				`The "install" dependency strategy cannot preserve the installed dependency cycle at ${name}@${source.version}: a different installed context shadows the earlier instance. Artifact generation stopped before expanding another copy. Use "bundle" where supported or change the installed layout; no dependency versions were reselected.`,
			);
		if (!reused && nodes.has(location)) throw unresolved(name);
		if (source.directory) {
			let slots = emittedSlots.get(source.directory);
			if (!slots)
				emittedSlots.set(
					source.directory,
					(slots = new Map<string, string>()),
				);
			const emitted = slots.get(name);
			// One folder under one name has a single installed context.
			if (emitted && emitted !== location)
				throw unresolved(name);
			slots.set(name, location);
			if (!emittedBindings.has(source.directory))
				emittedBindings.set(source.directory, location);
		}
		reserve(location, key);
		// An absent peer must stay absent even past this package's hoist barrier.
		for (const [peer, expected] of peers) {
			if (expected !== undefined) {
				reserve(packageLocation(location, peer), expected);
				continue;
			}
			let scope = location;
			while (true) {
				const slot = packageLocation(scope, peer);
				if (
					reservations.has(slot) &&
					contexts.get(slot) !== undefined
				)
					throw new AbsentPeerConflict(
						slot,
						unresolved(
							peer,
							name,
							declared(metadata.peerDependencies, peer),
						),
					);
				reserve(slot, undefined);
				if (!scope) break;
				scope = parentLocation(scope);
			}
		}
		// Protect the whole lookup path, including when reusing an existing node.
		for (const scope of available) {
			reserve(packageLocation(scope, name), key);
			for (const [peer, expected] of peers)
				reserve(packageLocation(scope, peer), expected);
		}
		if (reused) return reused;
		nodes.set(location, {
			source,
			dependency: {
				name,
				...(source.inBundle ? { inBundle: true } : {}),
				...(includeLocal && source.directory
					? { installedDirectory: source.directory }
					: {}),
				...(source.local
					? { localDirectory: source.directory }
					: {}),
				location,
				version: source.version,
				...(source.registryName
					? { registryName: source.registryName }
					: {}),
			},
			edges: [],
			ancestry: [...ancestry, key],
		});
		pending.push(location);
		return location;
	};
	const layOut = async () => {
		for (const name of [...directDependencyNames].sort(
			compareNames,
		)) {
			// require can pass a nearer folder without an entry and load a farther
			// package, which the trace then names.
			const binding = bindings.get(name);
			if (binding === null)
				throw new Error(
					`The "install" dependency strategy cannot pin the runtime package "${name}": the server loads two installed copies of it, and the Function Artifact holds one. Reinstall the application so that one copy provides every load.`,
				);
			const source = await findInstalledPackage(
				binding === undefined
					? appManifestPath
					: join(binding, "package.json"),
				name,
			);
			if (!source) throw unresolved(name);
			roots.push(
				await place(name, {
					...source,
					// npm's overrides say nothing about a slot pnpm installed.
					overrides:
						installationManager(source.location) === "pnpm"
							? overrides
							: overrides.forDependency(
									name,
									applicationDependencyRequirement(
										application,
										name,
										developmentFirst(source.location),
									) ?? source.version,
								).context,
				}),
			);
		}
		while (pending.length) {
			const location = pending.shift()!;
			const node = nodes.get(location)!;
			const { source, dependency } = node;
			const { metadata, children } = await resolveSource(
				dependency.name,
				source,
			);
			for (const field of [
				"hasInstallScript",
				"bin",
				"bundleDependencies",
				"resolved",
				"integrity",
				"license",
				"engines",
				"os",
				"cpu",
				"libc",
				"peerDependenciesMeta",
			] as const) {
				if (metadata[field] !== undefined)
					Object.assign(dependency, {
						[field]: metadata[field],
					});
			}
			const dependencies: Record<string, string> =
				Object.fromEntries(
					(metadata.bundleDependencies ?? []).flatMap((name) =>
						declared(metadata.dependencies, name) ===
							undefined ||
						declared(metadata.optionalDependencies, name) !==
							undefined
							? []
							: [[name, metadata.dependencies![name]!]],
					),
				);
			const optionalDependencies: Record<string, string> =
				Object.fromEntries(
					(metadata.bundleDependencies ?? []).flatMap((name) =>
						declared(metadata.optionalDependencies, name) ===
						undefined
							? []
							: [[name, metadata.optionalDependencies![name]!]],
					),
				);
			const peerDependencies = { ...metadata.peerDependencies };
			for (const {
				name,
				source: child,
				optional,
				peer,
				declared,
			} of children) {
				const childLocation = await place(
					name,
					child,
					peer && !source.directory
						? parentLocation(location)
						: location,
				);
				node.edges.push({ location: childLocation, optional });
				if (!peer || source.directory)
					(optional ? optionalDependencies : dependencies)[
						name
					] = declared ?? exactDependencyVersion(child);
				if (peer)
					peerDependencies[name] = exactDependencyVersion(child);
			}
			if (Object.keys(dependencies).length)
				dependency.dependencies = dependencies;
			if (Object.keys(optionalDependencies).length)
				dependency.optionalDependencies = optionalDependencies;
			if (Object.keys(peerDependencies).length)
				dependency.peerDependencies = peerDependencies;
		}
	};
	for (;;)
		try {
			await layOut();
			break;
		} catch (cause) {
			if (!(cause instanceof AbsentPeerConflict)) throw cause;
			// A copy that cannot stay below the slot conflicts for good.
			if (keptAbsent.has(cause.slot)) throw cause.unresolved;
			keptAbsent.add(cause.slot);
			nodes.clear();
			emittedBindings.clear();
			emittedSlots.clear();
			contexts.clear();
			reservations.clear();
			installedBindings.clear();
			pending.length = 0;
			roots.length = 0;
		}
	// Required reachability is per location: an optional discovery cannot demote a required edge.
	const required = new Set<string>();
	const requiredPending = [...roots];
	while (requiredPending.length) {
		const location = requiredPending.shift()!;
		if (required.has(location)) continue;
		required.add(location);
		requiredPending.push(
			...nodes
				.get(location)!
				.edges.filter((edge) => !edge.optional)
				.map((edge) => edge.location),
		);
	}
	// A bundled child's external peer binds the nearest emitted package of that
	// name, searched upward from its owner as Node does.
	for (const [location, { source, dependency }] of nodes) {
		const { externalPeers } = await resolveSource(
			dependency.name,
			source,
		);
		for (const {
			child,
			name,
			range,
			optional,
		} of externalPeers) {
			let providerLocation: string | undefined;
			for (
				let scope = location;
				;
				scope = parentLocation(scope)
			) {
				if (nodes.has(packageLocation(scope, name))) {
					providerLocation = packageLocation(scope, name);
					break;
				}
				if (!scope) break;
			}
			const provider =
				providerLocation === undefined
					? undefined
					: nodes.get(providerLocation)!;
			// An optional peer may have no provider; a present one must match.
			if (!provider && optional) continue;
			if (
				!provider ||
				!satisfiesRequirement(name, range, {
					name: provider.source.registryName ?? name,
					version: provider.source.version,
				}) ||
				// A required peer's provider must be installed wherever the owner
				// is: one that only an optional edge reaches may be skipped, as on
				// a platform its os, cpu or libc excludes, or under engines that
				// reject the function runtime.
				(!optional &&
					!required.has(providerLocation!) &&
					(required.has(location) ||
						!coversPlatforms(dependency, provider.dependency) ||
						!enginesAllow(provider.dependency)))
			)
				throw new Error(
					`The install dependency strategy cannot pin ${dependency.name}: bundled ${child} needs external peer ${name}@${range}. Declare that peer on the bundle owner or install the owner before building.`,
				);
		}
	}
	return [...nodes].map(([location, { dependency }]) =>
		required.has(location)
			? dependency
			: { ...dependency, optional: true },
	);
}

/**
 * The exact registry request for a reference that pnpm's lockfile records, or
 * undefined for a folder, link or archive.
 */
function lockedRange(
	name: string,
	reference: string,
): string | undefined {
	const locked = withoutPeers(`${name}@${reference}`).slice(
		name.length + 1,
	);
	if (semver.valid(locked)) return locked;
	const at = locked.lastIndexOf("@");
	// An alias names a registry package; link: and file: references can end
	// in a version too.
	return at > 0 &&
		/^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(
			locked.slice(0, at),
		) &&
		semver.valid(locked.slice(at + 1))
		? `npm:${locked}`
		: undefined;
}

/** An optional peer that must be absent finds another package's hoisted copy. */
class AbsentPeerConflict extends Error {
	readonly slot: string;
	readonly unresolved: Error;
	constructor(slot: string, unresolved: Error) {
		super(unresolved.message);
		this.slot = slot;
		this.unresolved = unresolved;
	}
}

/** Only real descendants can retain a location owned by the containing tarball. */
function bundleRelativePath(
	root: string,
	directory: string,
): string | undefined {
	const path = relative(root, directory);
	return path &&
		path !== ".." &&
		!path.startsWith(`..${sep}`) &&
		!isAbsolute(path)
		? path
		: undefined;
}

function unresolved(
	name: string,
	parent?: string,
	range?: string,
	peer = false,
): Error {
	return new Error(
		`The "install" dependency strategy cannot resolve ${peer ? "the required runtime peer" : "the runtime package"} "${name}"${parent ? ` (required by "${parent}" as "${range}")` : " imported by the Function Artifact"}. Install a matching application dependency so its exact version can be written to the Function Artifact.`,
	);
}

function parentLocation(location: string): string {
	const index = location.lastIndexOf("/node_modules/");
	return index === -1 ? "" : location.slice(0, index);
}

async function readJsonFile<T>(
	filePath: string,
): Promise<T | undefined> {
	try {
		return JSON.parse(
			stripJsonBom(await readFileText(filePath)),
		) as T;
	} catch (error) {
		if (
			["ENOENT", "ENOTDIR"].includes(
				(error as NodeJS.ErrnoException).code ?? "",
			)
		)
			return undefined;
		throw new Error(
			`Cannot read dependency metadata at ${filePath}.`,
			{ cause: error },
		);
	}
}

type LockedPackage = RegistryVersionMetadata & {
	link?: boolean;
};

interface LocalLock {
	directory: string;
	packages?: Record<string, LockedPackage>;
}

function lockKey(lock: LocalLock, location: string): string {
	return relative(lock.directory, location).replaceAll(
		"\\",
		"/",
	);
}

async function readWorkspaceOverrideManifest(
	lock: LocalLock | undefined,
	applicationDirectory: string,
	name: string | undefined,
): Promise<
	{ manifest: PackageJson; directory: string } | undefined
> {
	if (
		!lock?.packages ||
		!name ||
		lock.directory === applicationDirectory
	)
		return undefined;
	const member = lockKey(lock, applicationDirectory);
	const entry = lock.packages[member];
	const link = lock.packages[`node_modules/${name}`];
	if (
		!entry ||
		(entry.name && entry.name !== name) ||
		!link?.link ||
		link.resolved !== member
	)
		return undefined;
	const owner = await readJsonFile<PackageJson>(
		join(lock.directory, "package.json"),
	);
	const workspaces = owner?.workspaces;
	const patterns = Array.isArray(workspaces)
		? workspaces
		: workspaces?.packages;
	const included: string[] = [];
	let excluded: string[] = [];
	for (const raw of patterns ?? []) {
		if (typeof raw !== "string") continue;
		const negation = raw.match(/^!+/)?.[0].length ?? 0;
		const pattern = raw
			.slice(negation)
			.replaceAll("\\", "/")
			.replace(/^\.?\/+|\/+$/g, "");
		if (!pattern) continue;
		if (negation % 2 === 1) excluded.push(pattern);
		else {
			// npm restores a whole earlier exclusion when a later include matches it.
			excluded = excluded.filter(
				(negative) => !posix.matchesGlob(pattern, negative),
			);
			included.push(pattern);
		}
	}
	const matches =
		!excluded.some((pattern) =>
			posix.matchesGlob(member, pattern),
		) &&
		included.some(
			(pattern) =>
				posix.matchesGlob(member, pattern) &&
				!excluded.some((negative) =>
					posix.matchesGlob(pattern, negative),
				),
		);
	return matches && owner
		? { manifest: owner, directory: lock.directory }
		: undefined;
}

function localRequestPath(
	name: string,
	value: string,
	base: string,
) {
	const spec = /^(link:|workspace:(?=\.))/.test(value)
		? value.replace(/^(link|workspace):/, "file:")
		: value;
	try {
		const request = npa.resolve(name, spec, base);
		if (
			(request.type === "file" ||
				request.type === "directory") &&
			typeof request.fetchSpec === "string"
		)
			return { path: request.fetchSpec, type: request.type };
	} catch {
		// Unrecognized local protocols cannot prove file or directory identity.
	}
	return undefined;
}

/**
 * Whether a local tarball or folder supplied an installed copy: the copy
 * holds every file npm packs from it, byte for byte. Name and version alone
 * cannot tell a fork from the registry package it forks.
 */
/**
 * Whether the evidence rejects every candidate request base: any agreeing
 * base accepts, and without any evidence `otherwise` decides.
 */
async function contradictedForEveryBase(
	bases: readonly (string | undefined)[],
	otherwise: boolean,
	evidence: (
		base: string | undefined,
	) => Promise<"agrees" | "contradicts" | "none">,
): Promise<boolean> {
	let contradicted = otherwise;
	for (const base of bases) {
		const found = await evidence(base);
		if (found === "agrees") return false;
		if (found === "contradicts") contradicted = true;
	}
	return contradicted;
}

/**
 * Whether two local paths name one source: the same spelling, or, while
 * both exist, the same real path, as through a link to the archive.
 */
async function samePath(
	recorded: string | undefined,
	requested: string,
): Promise<boolean> {
	if (recorded === undefined) return false;
	if (recorded === requested) return true;
	const real = await existingRealPath(recorded);
	return (
		real !== undefined &&
		real === (await existingRealPath(requested))
	);
}

/** The package name a node_modules folder holds by its path. */
function slotNameOf(directory: string): string {
	const parent = basename(dirname(directory));
	return parent.startsWith("@")
		? `${parent}/${basename(directory)}`
		: basename(directory);
}

/** Whether any candidate request base satisfies the check, in order. */
async function someBase(
	bases: readonly (string | undefined)[],
	check: (base: string | undefined) => Promise<boolean>,
): Promise<boolean> {
	for (const base of bases) if (await check(base)) return true;
	return false;
}

async function sourceMatches(
	path: string,
	type: "file" | "directory",
	installedDirectory: string,
	recordedIntegrity?: unknown,
): Promise<boolean | undefined | "unread" | "changed"> {
	// Only an absent source is no evidence; an unreadable one is an error.
	const absent = (cause: unknown) => {
		if (
			["ENOENT", "ENOTDIR", "EISDIR"].includes(
				(cause as NodeJS.ErrnoException).code ?? "",
			)
		)
			return undefined;
		throw cause;
	};
	// One non-blocking handle reads a regular archive; a pipe or device at the
	// path, even one swapped in after a check, is no archive.
	const readArchive = async (): Promise<
		Buffer | false | undefined
	> => {
		const handle = await open(
			path,
			constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
		).catch(absent);
		if (!handle) return undefined;
		try {
			if (!(await handle.stat()).isFile()) return false;
			return await handle.readFile();
		} finally {
			await handle.close();
		}
	};
	const read =
		type === "directory"
			? await packLocalDirectory(path).catch(absent)
			: await readArchive();
	// Nothing was read, so no digest was checked either.
	if (read === false) return "unread";
	const bytes = read;
	// One read decides both: an archive that no longer has the digest a lock
	// row recorded was rebuilt, and says nothing about the installed copy.
	// Only a digest ssri can read checks anything; with another, the bytes
	// decide as without one.
	const digest =
		typeof recordedIntegrity === "string" &&
		ssri.parse(recordedIntegrity)
			? recordedIntegrity
			: undefined;
	if (
		bytes !== undefined &&
		type === "file" &&
		digest !== undefined &&
		ssri.checkData(bytes, digest) === false
	)
		return undefined;
	// A source that disappeared before it was read says nothing.
	if (bytes === undefined) return undefined;
	if (await installedFromArchive(bytes, installedDirectory))
		return true;
	// An archive that still has its recorded digest is what npm installed,
	// even where the copy changed since; a folder is never checked against one.
	return type === "file" && digest !== undefined
		? "changed"
		: false;
}

async function existingRealPath(
	path: string,
): Promise<string | undefined> {
	try {
		return await realpath(path);
	} catch (error) {
		if (
			!["ENOENT", "ENOTDIR"].includes(
				(error as NodeJS.ErrnoException).code ?? "",
			)
		)
			throw error;
		return undefined;
	}
}

function localDependencyBase(
	lock: LocalLock | undefined,
	source: DependencySource,
	name: string,
): string | undefined {
	const located =
		lock && source.metadata?.resolved
			? localRequestPath(
					name,
					source.metadata.resolved,
					lock.directory,
				)
			: undefined;
	return located?.type === "file"
		? dirname(located.path)
		: source.lockLocation;
}

/** A path with its links resolved, or as given when it does not exist. */
function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** The installation and lockfile key that pin a skipped package's children. */
function pnpmContext(source: DependencySource): string {
	return source.pnpm
		? JSON.stringify([source.pnpm.key, source.pnpm.directories])
		: "";
}

/** Non-registry lock origins, including Git locators, need installed local contents. */
function hasLocalLockOrigin(entry: LockedPackage): boolean {
	return (
		entry.link === true ||
		/^(?:file|link|workspace|git(?:\+[a-z]+)?|github|gitlab|bitbucket|gist):/.test(
			entry.resolved ?? "",
		)
	);
}

/**
 * Whether a provider's os, cpu and libc fields allow every platform the
 * owner's allow, so npm installs the provider wherever it installs the owner.
 * Each field follows npm-install-checks' list rules; values neither list names
 * behave alike, so one stands for them all.
 */
function coversPlatforms(
	owner: ResolvedRuntimeDependency,
	provider: ResolvedRuntimeDependency,
): boolean {
	// npm rejects any libc list, even ["any"], where it detects no libc.
	if (provider.libc && !owner.libc) return false;
	return (["os", "cpu", "libc"] as const).every((field) => {
		const ownerList = [owner[field] ?? []].flat();
		const providerList = [provider[field] ?? []].flat();
		const values = new Set(
			[...ownerList, ...providerList, "\0unnamed"].map((entry) =>
				entry.replace(/^!/, ""),
			),
		);
		return [...values].every(
			(value) =>
				!allowsPlatform(value, ownerList) ||
				allowsPlatform(value, providerList),
		);
	});
}

/** npm-install-checks 7.1.0's checkList: an empty list or ["any"] allows all. */
function allowsPlatform(
	value: string,
	list: readonly string[],
): boolean {
	if (
		list.length === 0 ||
		(list.length === 1 && list[0] === "any")
	)
		return true;
	let negated = 0;
	let match = false;
	for (const entry of list) {
		if (entry.startsWith("!")) {
			negated++;
			if (value === entry.slice(1)) return false;
		} else match ||= value === entry;
	}
	return match || negated === list.length;
}

function localRuntimeSourceRequired(name: string): Error {
	return new Error(
		`Local runtime package "${name}" requires includeLocal and an installed local source.`,
	);
}

function lockedLinkTarget(
	lock: LocalLock,
	entry: LockedPackage,
) {
	if (!entry.link || !entry.resolved) return undefined;
	const location = resolve(lock.directory, entry.resolved);
	const metadata = lock.packages?.[lockKey(lock, location)];
	if (metadata?.version)
		return { location, metadata, version: metadata.version };
	return undefined;
}

async function matchesLockedInstallation(
	lock: LocalLock,
	entry: LockedPackage,
	installed: InstalledSource,
): Promise<boolean> {
	if (entry.link) {
		const target = lockedLinkTarget(lock, entry);
		return Boolean(
			target &&
			target.version === installed.version &&
			(await existingRealPath(target.location)) ===
				installed.directory &&
			(!target.metadata.name ||
				target.metadata.name === installed.manifest.name),
		);
	}
	return (
		entry.version === installed.version &&
		// npm omits a row's name where the slot already spells it.
		(installed.manifest.name === undefined
			? entry.name === undefined
			: (entry.name ?? slotNameOf(installed.location)) ===
				installed.manifest.name)
	);
}

async function ownsLockOnlyLocalChild(
	lock: LocalLock | undefined,
	specBase: string | undefined,
	name: string,
	requirement: string,
	installed: InstalledSource,
): Promise<boolean> {
	if (!lock) return false;
	const entry =
		lock.packages?.[lockKey(lock, installed.location)];
	if (
		!entry?.resolved ||
		!(await matchesLockedInstallation(lock, entry, installed))
	)
		return false;
	const requested =
		specBase && localRequestPath(name, requirement, specBase);
	if (entry.link)
		return requested
			? requested.type === "directory" &&
					(await existingRealPath(requested.path)) ===
						installed.directory
			: requirement.startsWith("workspace:");
	// package-lock.json can name a fork that a same-version registry copy
	// replaced: an existing archive or folder must still hold this copy.
	if (requested)
		return (
			(await samePath(
				localRequestPath(name, entry.resolved, lock.directory)
					?.path,
				requested.path,
			)) &&
			((await existingRealPath(requested.path)) === undefined ||
				(await (async () => {
					const matches = await sourceMatches(
						requested.path,
						requested.type,
						installed.directory,
						entry.integrity,
					);
					// A digest-confirmed archive is what npm installed, even where
					// a postinstall step changed the copy since.
					return (
						matches === true ||
						matches === undefined ||
						matches === "changed"
					);
				})()))
		);
	const git = gitRequest(name, requirement);
	if (git)
		return satisfiesGitRequest(
			git,
			entry.resolved,
			installed.version,
		);
	return (
		!/^(file|link|workspace):/.test(requirement) &&
		entry.resolved === requirement
	);
}

/** An optional local request can be absent even if Node finds a hoisted package in its slot. */
async function matchesOptionalLocalRequest(
	lock: LocalLock | undefined,
	specBase: string | undefined,
	ownerDirectory: string | undefined,
	name: string,
	spec: string,
	installed: InstalledSource,
	npmOrigin: ReturnType<typeof createNpmOriginReader>,
): Promise<boolean> {
	const request = specBase
		? localRequestPath(name, spec, specBase)
		: undefined;
	if (
		request?.type === "directory" &&
		(await existingRealPath(request.path)) ===
			installed.directory
	)
		return true;
	// npm's hidden lockfile records what it installed in this slot, including
	// hoisted workspace tarballs and --install-links copies. A different
	// recorded origin means the copy is stale or belongs to another request.
	const origin =
		request &&
		(await npmOrigin(installed.location, installed.manifest));
	if (origin)
		return (
			origin.resolved.startsWith("file:") &&
			(await samePath(
				localRequestPath(name, origin.resolved, origin.directory)
					?.path,
				request.path,
			))
		);
	// npm also records the resolved commit of a hoisted Git dependency there.
	const git = request ? undefined : gitRequest(name, spec);
	const recordedGit =
		git &&
		(await npmOrigin(installed.location, installed.manifest));
	if (git && recordedGit)
		return satisfiesGitRequest(
			git,
			recordedGit.resolved,
			installed.version,
		);
	// npm compares a remote tarball request with the URL it recorded,
	// preferring its hidden lockfile over an older package-lock.json row.
	const remote = request ? undefined : remoteRequest(name, spec);
	if (remote) {
		// An older row counts only while it describes this copy.
		const row = lock
			? lock.packages?.[lockKey(lock, installed.location)]
			: undefined;
		const recorded =
			(await npmOrigin(installed.location, installed.manifest))
				?.resolved ??
			(row?.resolved &&
			row.version === installed.version &&
			(row.name ?? slotNameOf(installed.location)) ===
				installed.manifest.name
				? row.resolved
				: undefined);
		// npm checks a remote tarball request against a recorded URL only.
		return recorded === remote;
	}
	// package-lock.json can predate a --no-package-lock run; the fresh hidden
	// lockfile above records the current install. An older row that does not
	// establish this copy leaves a local request to its contents below.
	if (lock) {
		const owned = await ownsLockOnlyLocalChild(
			lock,
			specBase,
			name,
			spec,
			installed,
		);
		if (owned || request === undefined) return owned;
	}
	// A nested installation belongs to the package declaring the edge. Without
	// a lock or matching local path, an ancestor's slot is not ownership
	// evidence, but npm can hoist the requested archive there.
	const nested =
		ownerDirectory !== undefined &&
		installed.location ===
			join(ownerDirectory, "node_modules", name);
	if (!nested && request === undefined) return false;
	// Without install records, the requested tarball or folder (npm's
	// --install-links copy) must hold exactly this copy's packed files.
	return (
		request === undefined ||
		(await sourceMatches(
			request.path,
			request.type,
			installed.directory,
		)) === true
	);
}

/** The URL of a remote tarball request, as npm-package-arg reads it. */
function remoteRequest(
	name: string,
	spec: string,
): string | undefined {
	try {
		const request = npa.resolve(name, spec);
		return request.type === "remote"
			? (request.fetchSpec ?? undefined)
			: undefined;
	} catch {
		return undefined;
	}
}

function gitRequest(
	name: string,
	spec: string,
): npa.Result | undefined {
	try {
		const request = npa.resolve(name, spec);
		return request.type === "git" ? request : undefined;
	} catch {
		return undefined;
	}
}

// @types/npm-package-arg omits hosted-git-info's URL builders.
type HostedRepository = {
	ssh(options: { noCommittish: boolean }): string | undefined;
};

/** npm's dep-valid Git check: one repository, the requested commit if exact, and its semver range. */
/** npm-package-arg's ::path: subdirectory, which its types leave out. */
type GitSubdirectory = { gitSubdir?: string };

function satisfiesGitRequest(
	request: npa.Result,
	resolved: string,
	version: string,
	installedByPnpm = false,
): boolean {
	let locked: npa.Result;
	try {
		locked = npa(resolved);
	} catch {
		return false;
	}
	// A remote tarball at the repository's URL is no Git record.
	if (locked.type !== "git") return false;
	const commit = request.gitCommittish ?? "";
	const options = { noCommittish: true };
	const lockedHost = locked.hosted as
		HostedRepository | undefined;
	const requestedHost = request.hosted as
		HostedRepository | undefined;
	// npm-package-arg keeps a non-hosted URL's commit out of fetchSpec. A full
	// object ID names one commit in either hex case.
	const sameRepository =
		(lockedHost
			? requestedHost?.ssh(options) === lockedHost.ssh(options)
			: locked.fetchSpec === request.fetchSpec) &&
		(!/^[a-fA-F0-9]{40}$/.test(commit) ||
			(locked.gitCommittish ?? "").toLowerCase() ===
				commit.toLowerCase()) &&
		// pnpm 10.33.2 resolves a shorter lowercase hex ref to a commit that
		// starts with it, or fails the install (GIT_AMBIGUOUS_REF).
		(!installedByPnpm ||
			!/^[0-9a-f]{7,39}$/.test(commit) ||
			(locked.gitCommittish ?? "")
				.toLowerCase()
				.startsWith(commit));
	// npm's dep-valid checks an installed Git binding's manifest version
	// against a #semver: range, whatever tag a fresh fetch would choose.
	// pnpm installs the requested subdirectory; npm's dep-valid ignores it.
	const subdirectory = (value: string | undefined) =>
		(value ?? "").replace(/^\/+/, "");
	return (
		sameRepository &&
		(!installedByPnpm ||
			subdirectory((request as GitSubdirectory).gitSubdir) ===
				subdirectory((locked as GitSubdirectory).gitSubdir)) &&
		(!request.gitRange ||
			semver.satisfies(version, request.gitRange, {
				loose: true,
			}))
	);
}

interface LockedSelection {
	location: string;
	metadata: LockedPackage & { version: string };
}

function findLockedPackage(
	lock: LocalLock,
	directory: string,
	name: string,
	active: (location: string) => boolean = () => true,
	binds: (location: string) => boolean = () => false,
): LockedSelection | undefined {
	for (const modules of createRequire(
		join(directory, "package.json"),
	).resolve.paths(`${name}/package.json`) ?? []) {
		const location = join(modules, name);
		if (binds(location)) return undefined;
		if (!active(location)) continue;
		const metadata = lock.packages?.[lockKey(lock, location)];
		if (metadata?.version)
			return {
				location,
				metadata: { ...metadata, version: metadata.version },
			};
		const target = metadata && lockedLinkTarget(lock, metadata);
		if (target)
			return {
				location,
				metadata: {
					...target.metadata,
					...metadata,
					version: target.version,
				},
			};
	}
	return undefined;
}

async function readLocalLock(
	fromDirectory: string,
): Promise<LocalLock | undefined> {
	let directory = fromDirectory;
	while (true) {
		for (const filename of [
			"npm-shrinkwrap.json",
			"package-lock.json",
		]) {
			const path = join(directory, filename);
			let text: string;
			try {
				text = await readFileText(path);
			} catch (error) {
				if (
					["ENOENT", "ENOTDIR"].includes(
						(error as NodeJS.ErrnoException).code ?? "",
					)
				)
					continue;
				throw new Error(
					`Cannot read dependency metadata at ${path}.`,
					{ cause: error },
				);
			}
			// npm 10.9.0 takes the first non-empty file and, when it does not
			// parse to an object, installs as if there were no lockfile.
			if (!text) continue;
			let lock: unknown;
			try {
				lock = JSON.parse(stripJsonBom(text));
			} catch {
				return undefined;
			}
			return lock !== null &&
				typeof lock === "object" &&
				!Array.isArray(lock)
				? {
						...(lock as Omit<LocalLock, "directory">),
						directory,
					}
				: undefined;
		}
		const parent = dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
}
