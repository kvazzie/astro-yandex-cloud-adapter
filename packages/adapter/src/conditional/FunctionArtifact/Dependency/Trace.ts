import type { Stats } from "node:fs";
import { readdir, readlink, realpath, stat } from "node:fs/promises";
import { parse as parseModule } from "acorn";
import { createRequire, isBuiltin } from "node:module";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve as resolvePath,
  sep,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { nodeFileTrace, resolve } from "@vercel/nft";

import type { PlannedFile } from "../.types.ts";
import { readFileText, readRegularBytes } from "./Source.ts";

/** Runtime files and packages that the emitted server can load. */
export interface RuntimeTrace {
  /** Packages that emitted server files load directly. */
  readonly packages: ReadonlySet<string>;
  /**
   * The folder whose node_modules supplied the installed copy of a direct
   * package that the server loads, by package name, or null when it loads two
   * copies. A package whose copy the trace did not find has no entry.
   */
  readonly bindings: ReadonlyMap<string, string | null>;
  /**
   * Absolute paths of traced files outside the server output, including symlinks,
   * and of server files that a file outside the server output loads.
   */
  readonly files: ReadonlySet<string>;
  /** Absolute paths of the files that load each traced file. */
  readonly parents: ReadonlyMap<string, readonly string[]>;
  /**
   * How each parent requested a file, both by canonical path: a package name
   * for a bare or imports-map load, or the requested path for a path load or
   * a static asset read.
   */
  readonly requests: ReadonlyMap<
    string,
    ReadonlyMap<string, readonly ModuleRequest[]>
  >;
}

/**
 * How a file was requested: by package name, looked up from the importing
 * file's folder or, for an imports-map target, from the declaring package's
 * folder; or by path. `passed` lists the canonical folders of nearer copies
 * that the lookup could not load the request from.
 */
export type ModuleRequest =
  | { name: string; from?: string; passed?: string[]; fixed?: true }
  // fixed: the loader names the path, or a name's lookup folder, literally, so
  // it stays the build machine's path wherever the artifact places the loader. relative: the
  // loader's own relative request, which Node resolves from wherever the
  // artifact places it, through folder names the source path may not share.
  | { path: string; fixed?: true; relative?: string };

const javaScript = /\.(?:c|m)?js$/;

/**
 * Traces runtime dependencies with @vercel/nft, the community standard that
 * Astro's Vercel and Netlify adapters use. Loads that static analysis cannot
 * resolve are not discovered; see ADR 0011.
 */
export async function traceRuntimeDependencies(
  files: readonly PlannedFile[],
  serverDirectory: URL,
): Promise<RuntimeTrace> {
  // nft reports canonical paths, so compare against the canonical server directory.
  const server = await realpath(fileURLToPath(serverDirectory)).catch(
    (cause: unknown) => {
      if (missing(cause)) return fileURLToPath(serverDirectory);
      throw cause;
    },
  );
  const root = parse(server).root;
  const planned = new Map(files.map((file) => [join(server, file.path), file]));
  // nft reads each file at its canonical path, so a planned file under a
  // linked folder answers at its real parent folder too.
  for (const [path, file] of [...planned]) {
    let existing = dirname(path);
    let rest = basename(path);
    while (
      !(await stat(existing).then(
        () => true,
        () => false,
      ))
    ) {
      if (dirname(existing) === existing) break;
      rest = join(basename(existing), rest);
      existing = dirname(existing);
    }
    const real = await realpath(existing).catch(() => existing);
    const alias = join(real, rest);
    if (alias !== path && !planned.has(alias)) planned.set(alias, file);
  }
  // Preparation replaces a planned file that is not already in place, link or not.
  const configured = fileURLToPath(serverDirectory);
  const replaced = (path: string) => {
    const file = planned.get(path);
    return (
      file !== undefined &&
      (file.from === undefined ||
        fileURLToPath(file.from) !== join(configured, file.path))
    );
  };
  // nft analyzes each file at its canonical path, so module identities use it too.
  const identities = new Map<string, Promise<string>>();
  const canonical = (path: string): Promise<string> => {
    let identity = identities.get(path);
    if (!identity) {
      identity = replaced(path)
        ? canonical(dirname(path)).then((directory) =>
            join(directory, basename(path)),
          )
        : realpath(path).catch((cause: unknown) => {
            if (missing(cause)) return path;
            throw cause;
          });
      identities.set(path, identity);
    }
    return identity;
  };
  const inServer = (path: string) => {
    const local = relative(server, path);
    return (
      local !== "" &&
      local !== ".." &&
      !local.startsWith(`..${sep}`) &&
      !isAbsolute(local)
    );
  };
  // Node's PACKAGE_IMPORTS_RESOLVE target for a "#" specifier, from the
  // importing file's package scope, which may be a planned server file.
  const importsTarget = async (
    specifier: string,
    parent: string,
    cjs: boolean,
  ): Promise<
    | { target: string; candidates: string[]; scope: string; selfName?: string }
    | undefined
  > => {
    for (let directory = dirname(parent); ; directory = dirname(directory)) {
      if (basename(directory) === "node_modules") return undefined;
      const path = join(directory, "package.json");
      const file = planned.get(path);
      const text =
        file?.contents ??
        (file?.binaryContents === undefined
          ? await readFileText(file?.from ?? path).catch(() => undefined)
          : Buffer.from(file.binaryContents).toString("utf8"));
      if (text !== undefined) {
        try {
          const { imports, name, exports } = JSON.parse(
            text.replace(/^\uFEFF/, ""),
          ) as { imports?: unknown; name?: unknown; exports?: unknown };
          const candidates: string[] = [];
          const target = selectImport(
            imports,
            specifier,
            new Set([
              "node",
              "node-addons",
              "module-sync",
              cjs ? "require" : "import",
              "default",
            ]),
            false,
            candidates,
          );
          // The declaring package reaches its own name through its exports.
          const selfName =
            typeof name === "string" && exports !== undefined && exports !== null
              ? name
              : undefined;
          // A matched key without a target fails the import in Node.
          if (target === null)
            throw new ImportNotDefined(
              `Package import ${specifier} is not defined`,
            );
          return target === undefined
            ? undefined
            : {
                target,
                candidates: candidates.length > 0 ? candidates : [target],
                scope: directory,
                selfName,
              };
        } catch (cause) {
          // Node fails the whole import on an invalid imports map.
          if (
            cause instanceof InvalidPackageConfig ||
            cause instanceof InvalidModuleSpecifier ||
            cause instanceof ImportNotDefined
          )
            throw cause;
          return undefined;
        }
      }
      if (dirname(directory) === directory) return undefined;
    }
  };
  /**
   * The file Node 22.12 selects through a bare request's package exports,
   * from the nearest package folder, under the function runtime's conditions.
   */
  const exportsFallback = async (
    request: string,
    from: string,
    cjs: boolean,
    // Receives the nearer copies that a require passes on the way.
    passed: string[],
  ): Promise<
    { path: string; manifest?: string } | { blocked: true } | undefined
  > => {
    const packageName = barePackageName(request);
    if (packageName === undefined) return undefined;
    // The file a package folder's exports select for this request. Exports
    // are authoritative: a subpath they block or do not map fails in Node,
    // so no legacy lookup may find a file instead.
    const selectIn = async (
      root: string,
      exports: unknown,
    ): Promise<
      { path: string; manifest?: string } | { blocked: true } | undefined
    > => {
      if (exports === undefined || exports === null) return undefined;
      // Node reads an invalid map's package as broken before any key.
      const map = exportsMap(exports);
      if (map === undefined) return { blocked: true };
      const target = selectImport(
        map,
        `.${request.slice(packageName.length)}`,
        new Set([
          "node",
          "node-addons",
          "module-sync",
          cjs ? "require" : "import",
          "default",
        ]),
        true,
      );
      if (typeof target !== "string") return { blocked: true };
      const path = fileURLToPath(new URL(target, pathToFileURL(`${root}/`)));
      // Node reads the manifest that supplies the export when the artifact
      // runs, as it reads an imports map's.
      return planned.has(path) ||
        (await stat(path).then(
          (info) => info.isFile(),
          () => false,
        ))
        ? { path, manifest: join(root, "package.json") }
        : { blocked: true };
    };
    const parse = (text: string) =>
      JSON.parse(text.replace(/^\uFEFF/, "")) as {
        name?: unknown;
        exports?: unknown;
      };
    try {
      // Node resolves a package's own name through its exports first.
      for (let directory = dirname(from); ; directory = dirname(directory)) {
        if (basename(directory) === "node_modules") break;
        const text = await manifestText(join(directory, "package.json"));
        if (text !== undefined) {
          const { name, exports } = parse(text);
          if (name === packageName && exports !== undefined && exports !== null)
            return selectIn(directory, exports);
          break;
        }
        if (dirname(directory) === directory) break;
      }
      for (let directory = dirname(from); ; directory = dirname(directory)) {
        if (basename(directory) !== "node_modules") {
          const root = join(directory, "node_modules", packageName);
          const text = await manifestText(join(root, "package.json"));
          if (text !== undefined) {
            const { exports } = parse(text);
            if (exports !== undefined && exports !== null)
              return selectIn(root, exports);
            if (!cjs) return undefined;
          }
          if (cjs) {
            // A nearer folder that require cannot load from passes the search on
            // to farther ones, as Node does, whose exports this hook selects.
            const found = await requireFrom(
              join(root, request.slice(packageName.length)),
              folderOnly(request),
            );
            if (found) return found;
            if (await hasFolder(root)) passed.push(await canonical(root));
          }
          // An ES module stops at a package folder without a manifest too.
          else if (await hasFolder(root)) return undefined;
        }
        if (dirname(directory) === directory) return undefined;
      }
    } catch {
      return undefined;
    }
  };
  const hasFolder = async (root: string) =>
    [...planned.keys()].some((path) => path.startsWith(root + sep)) ||
    (await stat(root).then(
      (info) => info.isDirectory(),
      () => false,
    ));
  // The file Node 22.12's require loads for a path in a package folder: the
  // path as a file, then its folder's main, then the folder's index. A main
  // that names no file, without an index, fails there. nft would first try
  // names without an extension, such as a file called index, and look farther.
  const requireFrom = async (
    target: string,
    // The request names the folder alone, not a file beside it.
    onlyFolder: boolean,
  ): Promise<
    | { path: string; manifest?: string; main?: true }
    | { blocked: true }
    | undefined
  > => {
    const extensions = [".js", ".json", ".node"];
    const indexes = extensions.map((extension) => `index${extension}`);
    const first = async (paths: string[]) => {
      for (const path of paths)
        if (
          planned.has(path) ||
          (await stat(path).then(
            (info) => info.isFile(),
            () => false,
          ))
        )
          return path;
      return undefined;
    };
    const folder = resolvePath(target);
    const file = onlyFolder
      ? undefined
      : await first([
          folder,
          ...extensions.map((extension) => folder + extension),
        ]);
    if (file !== undefined) return { path: file };
    const manifest = join(folder, "package.json");
    const text = await manifestText(manifest);
    let main: unknown;
    if (text !== undefined)
      try {
        ({ main } = JSON.parse(text.replace(/^\uFEFF/, "")) as {
          main?: unknown;
        });
      } catch {
        return { blocked: true };
      }
    if (typeof main !== "string" || main === "") {
      const index = await first(indexes.map((name) => join(folder, name)));
      return index === undefined
        ? undefined
        : { path: index, ...(text === undefined ? {} : { manifest }) };
    }
    const entry = resolvePath(folder, main);
    const selected = await first([
      entry,
      ...extensions.map((extension) => entry + extension),
      ...indexes.map((name) => join(entry, name)),
    ]);
    if (selected !== undefined) return { path: selected, manifest, main: true };
    const path = await first(indexes.map((name) => join(folder, name)));
    return path === undefined ? { blocked: true } : { path, manifest };
  };
  // Whether the nearest package a bare request names selects, through its
  // exports, a target Node rejects as invalid for exports.
  const invalidExportTarget = async (
    request: string,
    from: string,
    cjs: boolean,
  ): Promise<boolean> => {
    const packageName = barePackageName(request);
    if (packageName === undefined) return false;
    // Whether these exports select a target that is not a "./" path.
    const invalidIn = (exports: unknown) => {
      if (exports === undefined || exports === null) return false;
      // Node fails the import on an invalid map and tries no other entry.
      const map = exportsMap(exports);
      if (map === undefined) return false;
      // Node 22.12 throws ERR_INVALID_PACKAGE_TARGET for a target that is
      // not a valid "./" path, which an enclosing imports array skips; a
      // null target only blocks the subpath.
      try {
        selectImport(
          map,
          `.${request.slice(packageName.length)}`,
          new Set([
            "node",
            "node-addons",
            "module-sync",
            cjs ? "require" : "import",
            "default",
          ]),
          true,
          undefined,
          true,
        );
        return false;
      } catch (error) {
        if (error instanceof InvalidPackageTarget) return true;
        throw error;
      }
    };
    const parse = (text: string) =>
      JSON.parse(text.replace(/^\uFEFF/, "")) as {
        name?: unknown;
        exports?: unknown;
      };
    try {
      // Node resolves a package's own name through its exports first, as
      // when an imports map names its declaring package.
      for (let directory = dirname(from); ; directory = dirname(directory)) {
        if (basename(directory) === "node_modules") break;
        const text = await manifestText(join(directory, "package.json"));
        if (text !== undefined) {
          const { name, exports } = parse(text);
          if (name === packageName && exports !== undefined && exports !== null)
            return invalidIn(exports);
          break;
        }
        if (dirname(directory) === directory) break;
      }
      for (let directory = dirname(from); ; directory = dirname(directory)) {
        if (basename(directory) !== "node_modules") {
          const root = join(directory, "node_modules", packageName);
          const text = await manifestText(join(root, "package.json"));
          if (text !== undefined) return invalidIn(parse(text).exports);
          // Node 22.12's packageResolve stops at the nearest package folder,
          // with or without a manifest; one without has no exports to reject.
          if (
            [...planned.keys()].some((path) => path.startsWith(root + sep)) ||
            (await stat(root).then(
              (info) => info.isDirectory(),
              () => false,
            ))
          )
            return false;
        }
        if (dirname(directory) === directory) return false;
      }
    } catch {
      return false;
    }
  };
  // Whether a loader's source spells a specifier out as a string literal,
  // escapes decoded, such as a Windows path's doubled backslashes.
  const literals = new Map<string, Promise<Set<string>>>();
  const literalsOf = (parent: string) => {
    let found = literals.get(parent);
    if (!found)
      literals.set(
        parent,
        (found = manifestText(parent).then(
          (text) => new Set(text === undefined ? [] : codeStrings(text)),
        )),
      );
    return found;
  };
  const literalIn = async (parent: string, specifier: string) => {
    const spelled = await literalsOf(parent);
    return spelled.has(specifier) || spelled.has(pathToFileURL(specifier).href);
  };
  // The module-relative request a loader's code spells out for a file it
  // reads, as a path or a URL, which nft evaluates to an absolute path.
  const relativeRead = async (parent: string, asset: string) => {
    for (const value of await literalsOf(parent)) {
      if (!/^\.\.?\//.test(value)) continue;
      if (resolvePath(dirname(parent), value) === asset) return value;
      const path = relativeRequestPath(value);
      if (path !== undefined && resolvePath(dirname(parent), path) === asset)
        return path;
    }
    return undefined;
  };
  // A manifest as the artifact will hold it: planned text, bytes or a copy.
  const manifestText = async (path: string): Promise<string | undefined> => {
    const file = planned.get(path);
    return (
      file?.contents ??
      (file?.binaryContents === undefined
        ? await readFileText(file?.from ?? path).catch(() => undefined)
        : Buffer.from(file.binaryContents).toString("utf8"))
    );
  };
  // Node resolves an ES module's bare subpath as a URL inside a package
  // without exports: %20 decodes, a query names no file, and no extension is
  // added; nft reads it as a path. With exports, Node matches the encoded
  // subpath against its keys.
  const urlSubpath = async (
    request: string,
    from: string,
    mapped = false,
  ): Promise<string | undefined> => {
    const packageName = barePackageName(request);
    if (packageName === undefined) return undefined;
    const subpath = request.slice(packageName.length);
    // A package root resolves through its main fields instead; only an
    // imports-map target stops at the nearest folder, as below.
    if (subpath === "" && !mapped) return undefined;
    // Node resolves a package's own name through its exports first.
    for (let directory = dirname(from); ; directory = dirname(directory)) {
      if (basename(directory) === "node_modules") break;
      const text = await manifestText(join(directory, "package.json"));
      if (text !== undefined) {
        try {
          const { name, exports } = JSON.parse(text.replace(/^\uFEFF/, "")) as {
            name?: unknown;
            exports?: unknown;
          };
          if (name === packageName && exports !== undefined && exports !== null)
            return undefined;
        } catch {
          // Node reports an unreadable scope manifest itself.
        }
        break;
      }
      if (dirname(directory) === directory) break;
    }
    for (let directory = dirname(from); ; directory = dirname(directory)) {
      if (basename(directory) !== "node_modules") {
        const root = join(directory, "node_modules", packageName);
        const text = await manifestText(join(root, "package.json"));
        // Node takes the nearest package folder, with or without a manifest.
        const folder =
          text !== undefined ||
          [...planned.keys()].some((path) => path.startsWith(root + sep)) ||
          (await stat(root).then(
            (info) => info.isDirectory(),
            () => false,
          ));
        if (folder && subpath === "") {
          // A mapped or ES module package root loads from the nearest folder
          // alone: its exports, else Node's legacy main and index files, or
          // nothing; nft would look past the folder.
          let main: unknown;
          if (text !== undefined) {
            try {
              const manifest = JSON.parse(text.replace(/^\uFEFF/, "")) as {
                exports?: unknown;
                main?: unknown;
              };
              if (manifest.exports !== undefined && manifest.exports !== null)
                return undefined;
              main = manifest.main;
            } catch {
              return undefined;
            }
          }
          const candidates = [
            ...(typeof main === "string" && main !== ""
              ? [
                  main,
                  `${main}.js`,
                  `${main}.json`,
                  `${main}.node`,
                  join(main, "index.js"),
                  join(main, "index.json"),
                  join(main, "index.node"),
                ]
              : []),
            "index.js",
            "index.json",
            "index.node",
          ];
          for (const candidate of candidates) {
            const path = resolvePath(root, candidate);
            if (
              planned.has(path) ||
              (await stat(path).then(
                (info) => info.isFile(),
                () => false,
              ))
            )
              return path;
          }
          return join(root, "index.js");
        }
        if (folder) {
          try {
            const { exports } = (
              text === undefined ? {} : JSON.parse(text.replace(/^\uFEFF/, ""))
            ) as { exports?: unknown };
            if (exports !== undefined && exports !== null) return undefined;
            return fileURLToPath(
              new URL(`.${subpath}`, pathToFileURL(`${root}/`)),
            );
          } catch {
            return undefined;
          }
        }
      }
      if (dirname(directory) === directory) return undefined;
    }
  };
  // Node resolves a package's own name only through its exports, from the
  // importing file's nearest manifest; a nested scope without that name
  // reaches an installed package of the same name instead.
  const selfNames = new Map<string, Promise<string | undefined>>();
  const selfNameOf = (parent: string) => {
    const start = dirname(parent);
    let found = selfNames.get(start);
    if (!found) {
      found = (async () => {
        for (let directory = start; ; directory = dirname(directory)) {
          if (basename(directory) === "node_modules") return undefined;
          const text = await manifestText(join(directory, "package.json"));
          if (text !== undefined) {
            try {
              const { name, exports } = JSON.parse(
                text.replace(/^\uFEFF/, ""),
              ) as { name?: unknown; exports?: unknown };
              return typeof name === "string" &&
                exports !== undefined &&
                exports !== null &&
                // The artifact leaves out a manifest above the server output.
                inServer(join(directory, "package.json"))
                ? name
                : undefined;
            } catch {
              return undefined;
            }
          }
          if (dirname(directory) === directory) return undefined;
        }
      })();
      selfNames.set(start, found);
    }
    return found;
  };
  // Emitted imports name the packages, as aliases and symlinks hide them in paths.
  // An import nft cannot resolve still names a package the artifact needs.
  const imports: {
    name: string;
    parent: string;
    loaded?: { copy: string; binding: string };
  }[] = [];
  // The installed copy a bare request loads a file from, and the folder whose
  // node_modules holds it.
  const loadedCopy = async (
    name: string,
    base: string,
    target: string,
  ): Promise<{ copy: string; binding: string } | undefined> => {
    const real = await canonical(target);
    for (let directory = dirname(base); ; directory = dirname(directory)) {
      if (basename(directory) !== "node_modules") {
        const copy = await realpath(join(directory, "node_modules", name)).catch(
          () => undefined,
        );
        if (copy !== undefined && real.startsWith(copy + sep))
          return { copy, binding: directory };
      }
      if (dirname(directory) === directory) return undefined;
    }
  };
  // Server files that look requests up from a build path.
  const fixedLoads: { parent: string; specifier: string; base: string }[] = [];
  // Module loads go through resolve; assets read through new URL() do not.
  const moduleEdges = new Map<string, Set<string>>();
  const esmTargets = new Set<string>();
  const loads: { parent: string; target: string; request: ModuleRequest }[] = [];
  // The package.json whose imports map selected a "#" target: Node reads it
  // again when the artifact runs.
  const scopes: { parent: string; manifest: string }[] = [];
  const entries = [...planned.keys()].filter((path) => javaScript.test(path));
  // nft keeps each analyzed file's static asset reads, including JavaScript
  // files it emits as dependencies, in its analysis cache.
  const cache: {
    analysisCache?: Map<string, { assets?: ReadonlySet<string> }>;
  } = {};
  // The bases a CommonJS request in a module is looked up from: each
  // createRequire binding's own, or the module itself.
  const requires = new Map<string, Promise<Map<string, RequireBase[]>>>();
  const requireBases = async (parent: string, specifier: string) => {
    let found = requires.get(parent);
    if (!found)
      requires.set(
        parent,
        (found = manifestText(parent).then((text) =>
          text?.includes("createRequire")
            ? createRequireBases(text, parent)
            : new Map<string, RequireBase[]>(),
        )),
      );
    return (await found).get(specifier) ?? [{ base: parent, fixed: false }];
  };
  // Resolves a request of `parent` that Node looks up from `base`.
  const resolveFrom = async (
    specifier: string,
    parent: string,
    { base, fixed }: RequireBase,
    job: Parameters<typeof resolve>[2],
    cjsResolve: boolean,
  ): Promise<Awaited<ReturnType<typeof resolve>>> => {
    // Node 22.12 rejects these "#" specifiers before reading any imports map.
    if (
      specifier === "#" ||
      specifier.startsWith("#/") ||
      (specifier.startsWith("#") && specifier.endsWith("/"))
    )
      throw new Error(`Invalid module specifier ${specifier}`);
    // A lookup from a literal build path stays there after deployment.
    const pinned = fixed ? { fixed: true as const } : {};
    const name = barePackageName(specifier);
    const record = name !== undefined && inServer(parent);
    // An imports map can name a fixed external package that nft cannot
    // resolve, such as a wildcard target; Node still loads that package.
    let selection = specifier.startsWith("#")
      ? await importsTarget(specifier, base, cjsResolve)
      : undefined;
    // Node tries each array entry in turn and moves past a package whose
    // exports select an invalid target (ERR_INVALID_PACKAGE_TARGET).
    if (selection && selection.candidates.length > 1)
      for (const candidate of selection.candidates) {
        // Every earlier entry failed, so Node reaches the throwing one.
        if (candidate === FAILED_CANDIDATE)
          throw new InvalidPackageConfig("Invalid package config");
        if (
          !(await invalidExportTarget(
            candidate,
            join(selection.scope, "package.json"),
            cjsResolve,
          ))
        ) {
          selection = { ...selection, target: candidate };
          break;
        }
      }
    // Node fails a "#" specifier that no imports-map key in its scope
    // matches; nft's legacy folder rule must not reach a file instead.
    if (specifier.startsWith("#") && !selection)
      throw new ImportNotDefined(`Package import ${specifier} is not defined`);
    // Node reads the manifest whose imports map selects a target, once the
    // lookup succeeds.
    const mappedScope = selection
      ? { parent, manifest: join(selection.scope, "package.json") }
      : undefined;
    // Node loads a builtin that the imports map selects, such as fs from
    // ["fs", "./fallback.mjs"]; nft would select again from the mapping and
    // trace the fallback. nft resolves a builtin to node:<name> and skips it.
    // require turns the same selection into a file URL and fails, without
    // trying the array's next entry.
    if (selection && isBuiltin(selection.target) && cjsResolve)
      throw new Error(`Cannot require ${specifier} as a builtin`);
    if (selection && isBuiltin(selection.target) && mappedScope)
      scopes.push(mappedScope);
    if (selection && isBuiltin(selection.target))
      return selection.target.startsWith("node:")
        ? selection.target
        : `node:${selection.target}`;
    const mapped = barePackageName(selection?.target ?? "");
    let resolved: Awaited<ReturnType<typeof resolve>>;
    // Node resolves a relative ES module specifier as a URL, so its query and
    // fragment name the module instance, not the file; nft reads them as path.
    // Its percent-encoded characters are decoded the same way.
    const fileUrl = !cjsResolve && /^file:/i.test(specifier);
    const lookup =
      fileUrl ||
      (!cjsResolve && /^\.{0,2}\//.test(specifier) && /[?#%]/.test(specifier))
        ? fileURLToPath(new URL(specifier, pathToFileURL(parent)))
        : specifier;
    // Node resolves an external imports-map target from the declaring
    // package, not from the importing file, and a "./" target as a URL
    // there; nft may not follow either, as after a null array entry.
    // A target the declaring package cannot resolve is not retried from the
    // importer, whose node_modules can hold a copy Node never reaches.
    const declaring = selection && join(selection.scope, "package.json");
    const scoped =
      selection && declaring && (mapped || selection.target.startsWith("./"))
        ? {
            // Node resolves a mapped package target as a URL in both modes.
            request: mapped
              ? (await urlSubpath(selection.target, declaring, true)) ||
                selection.target
              : fileURLToPath(new URL(selection.target, pathToFileURL(declaring))),
            parent: declaring,
          }
        : {
            request:
              // An ES module stops at the nearest package folder, with or
              // without a manifest, as an imports-map target does.
              (!cjsResolve &&
                name !== undefined &&
                (await urlSubpath(specifier, parent, true))) ||
              lookup,
            parent: base,
          };
    // Node loads a "./" imports-map target, and any path an ES module
    // names, as the exact file, with no extension or index lookup; nft
    // would add both.
    // A mapped package target is a URL in both modes, so its decoded path
    // is exact too.
    const exact =
      selection &&
      (selection.target.startsWith("./") || (mapped && isAbsolute(scoped.request)))
        ? scoped.request
        : cjsResolve
          ? undefined
          : isAbsolute(scoped.request)
            ? scoped.request
            : isPathRequest(scoped.request)
              ? resolvePath(dirname(parent), scoped.request)
              : undefined;
    const missing =
      exact !== undefined &&
      !planned.has(exact) &&
      !(await stat(exact).then(
        (info) => info.isFile(),
        () => false,
      ));
    // Node 22.12 loads the one file its exports select under the runtime's
    // conditions; nft can reject a package over a missing fallback Node
    // never reaches, or trace every conditional target at once.
    const passed: string[] = [];
    // A require of a path tries the file, then the folder's main and index,
    // from the resolver's base.
    const required =
      cjsResolve &&
      !selection &&
      (isAbsolute(scoped.request) || /^\.{1,2}(?:\/|$)/.test(scoped.request));
    const selected = required
      ? await requireFrom(
          resolvePath(dirname(scoped.parent), scoped.request),
          folderOnly(scoped.request),
        )
      : await exportsFallback(scoped.request, scoped.parent, cjsResolve, passed);
    // A folder's index loads without the manifest beside it; only a main
    // that selects the file needs it.
    if (
      selected &&
      "path" in selected &&
      selected.manifest !== undefined &&
      (!required || ("main" in selected && selected.main))
    )
      scopes.push({ parent, manifest: selected.manifest });
    try {
      // These fail the import as Node does; the recovery below still names
      // the package the artifact needs.
      if (missing) throw new Error(`Cannot find module ${exact}`);
      if (selected && "blocked" in selected)
        throw new Error(`Cannot load ${scoped.request} from ${scoped.parent}`);
      resolved =
        selected && !required
          ? selected.path
          : // nft follows the links of the path that Node selects.
            await resolve(
              selected?.path ?? scoped.request,
              scoped.parent,
              job,
              cjsResolve,
            );
      // nft also finds names Node never tries, such as a folder's
      // extensionless index. Only a planned file can be missing on disk.
      if (
        required &&
        !selected &&
        ![resolved].flat().some((path) => planned.has(path))
      )
        throw new Error(`Cannot find module ${scoped.request}`);
    } catch (cause) {
      // An import nft cannot resolve still names a package the artifact needs.
      if (record && name) imports.push({ name, parent });
      else if (mapped && inServer(parent)) imports.push({ name: mapped, parent });
      throw cause;
    }
    if (mappedScope) scopes.push(mappedScope);
    // The artifact moves the server output to another machine, where a
    // server file's lookup from a fixed build path finds nothing. A builtin
    // loads without the base, and a lookup that fails here, as one the
    // module catches, is not this one.
    if (fixed && inServer(parent) && !isBuiltin(specifier))
      fixedLoads.push({ parent, specifier, base });
    // Only a self-reference of the emitted package, which keeps its name and exports,
    // names no dependency; a linked external package can also resolve inside.
    if (
      record &&
      name &&
      // A fixed base stays on the build machine, where no self-reference
      // resolves after deployment.
      !(
        !fixed &&
        name === (await selfNameOf(base)) &&
        [resolved].flat().every(inServer)
      )
    )
      imports.push({
        name,
        parent,
        loaded: await loadedCopy(name, base, [resolved].flat()[0]!),
      });
    // An imports map naming a package needs that package's binding, even
    // when its installed folder links into the server output.
    if (
      mapped &&
      inServer(parent) &&
      [resolved].flat().every(inServer) &&
      // Only the emitted manifest's own imports map can reach itself.
      mapped !== selection?.selfName
    )
      imports.push({
        name: mapped,
        parent,
        loaded: await loadedCopy(mapped, scoped.parent, [resolved].flat()[0]!),
      });
    // Publish the parent's edge set before any await, so sibling resolutions
    // of the same parent add to it instead of replacing it.
    let targets = moduleEdges.get(parent);
    if (!targets) moduleEdges.set(parent, (targets = new Set<string>()));
    for (const target of [resolved].flat()) {
      targets.add(target);
      if (!cjsResolve) esmTargets.add(target);
      if (name)
        loads.push({
          parent,
          target,
          request: {
            name,
            ...(base === parent ? {} : { from: dirname(base) }),
            ...(passed.length ? { passed } : {}),
            ...pinned,
          },
        });
      // A path load reaches the file through the requested path, including
      // links that nft resolves away.
      else if (fileUrl || isPathRequest(specifier) || isAbsolute(specifier))
        loads.push({
          parent,
          target,
          request: {
            path: await requestedPath(resolvePath(dirname(base), lookup), target),
            // nft evaluates a __dirname join to an absolute specifier too;
            // only a literal one appears quoted in the loader's source.
            ...((fileUrl || isAbsolute(specifier)) &&
            ((await literalIn(parent, lookup)) ||
              (await literalsOf(parent)).has(specifier))
              ? { fixed: true as const }
              : pinned),
            ...(/^\.\.?(?:\/|$)/.test(specifier)
              ? {
                  // createRequire's own base, as seen from the loader.
                  relative:
                    base === parent
                      ? lookup === specifier
                        ? specifier
                        : (relativeRequestPath(specifier) ?? specifier)
                      : `${relative(dirname(parent), dirname(base)).split(sep).join("/") || "."}/${specifier}`,
                }
              : {}),
          },
        });
      // nft resolves a package that an imports map selects without calling this
      // hook again and returns its canonical path, so name the binding that
      // Node's lookup from the importing file reaches it through.
      // A "./" target is a path inside the declaring package, whatever
      // package folder it happens to reach.
      if (specifier.startsWith("#") && !inServer(target)) {
        if (selection && !mapped && selection.target.startsWith("./"))
          loads.push({
            parent,
            target,
            request: {
              path: await requestedPath(
                fileURLToPath(
                  new URL(
                    selection.target,
                    pathToFileURL(join(selection.scope, "package.json")),
                  ),
                ),
                target,
              ),
              ...pinned,
            },
          });
        else
          for (const binding of mapped
            ? [mapped]
            : await installedBindings(target, base)) {
            if (inServer(parent))
              imports.push({
                name: binding,
                parent,
                // Node looks a mapped package up from the declaring manifest.
                loaded: await loadedCopy(binding, scoped.parent, target),
              });
            loads.push({
              parent,
              target,
              request:
                mapped && selection
                  ? {
                      name: binding,
                      from: selection.scope,
                      ...(passed.length ? { passed } : {}),
                      ...pinned,
                    }
                  : { name: binding, ...pinned },
            });
          }
      }
      // A mapped package resolved into the server output is still loaded by
      // name from a package outside it.
      else if (specifier.startsWith("#") && mapped && !inServer(parent))
        loads.push({
          parent,
          target,
          request: selection
            ? { name: mapped, from: selection.scope, ...pinned }
            : { name: mapped, ...pinned },
        });
    }
    return resolved;
  };
  const { fileList, reasons } = await nodeFileTrace(entries, {
    base: root,
    cache,
    // Node 22 also selects node-addons exports by default.
    // Node 22.12, the oldest function runtime, also selects module-sync.
    conditions: ["node", "node-addons", "module-sync"], // Planned files may differ from the files on disk or not exist yet.
    readFile: async (path) => {
      const file = planned.get(path);
      if (file?.contents !== undefined) return file.contents;
      if (file?.binaryContents !== undefined)
        return Buffer.from(file.binaryContents);
      try {
        return await readRegularBytes(file?.from ?? path);
      } catch (cause) {
        if (missing(cause)) return null;
        throw cause;
      }
    },
    resolve: async (specifier, parent, job, cjsResolve) => {
      const bases = cjsResolve
        ? await requireBases(parent, specifier)
        : [{ base: parent, fixed: false }];
      if (bases.length === 1)
        return resolveFrom(specifier, parent, bases[0]!, job, cjsResolve);
      // Each createRequire binding looks the same request up from its own base.
      const results = await Promise.allSettled(
        bases.map((base) => resolveFrom(specifier, parent, base, job, cjsResolve)),
      );
      const found = results.flatMap((result) =>
        result.status === "fulfilled" ? [result.value].flat() : [],
      );
      if (found.length === 0) throw (results[0] as PromiseRejectedResult).reason;
      // nft stops reading a result list at a builtin, which needs no file.
      const files = found.filter((path) => !path.startsWith("node:"));
      return [...new Set(files.length ? files : found)];
    },
    // A replaced file is a regular file after preparation, even where a link exists now.
    readlink: async (path) => {
      if (replaced(path)) return null;
      try {
        return await readlink(path);
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code ?? "";
        if (["EINVAL", "ENOENT", "UNKNOWN"].includes(code)) return null;
        throw cause;
      }
    },
    stat: async (path) => {
      const file = planned.get(path);
      // A replacement in memory is a file, whatever stands at its path now.
      if (file?.contents !== undefined || file?.binaryContents !== undefined)
        return plannedFileStats;
      try {
        return await stat(file?.from ?? path);
      } catch (cause) {
        if (!missing(cause)) throw cause;
        return file ? plannedFileStats : null;
      }
    },
  });
  // On Windows nft keeps a path on another drive than its base absolute.
  const absolute = (path: string) => (isAbsolute(path) ? path : join(root, path));
  // Imports count only from files loaded as modules, not from assets read as text.
  const modules = new Set<string>();
  const pending = await Promise.all(entries.map(canonical));
  while (pending.length) {
    const path = pending.pop()!;
    if (modules.has(path)) continue;
    modules.add(path);
    pending.push(
      ...(await Promise.all([...(moduleEdges.get(path) ?? [])].map(canonical))),
    );
  }
  // A native binary that a module loads, such as through node-gyp-build,
  // loads the shared libraries nft emits beside it.
  const binaries = new Set<string>();
  for (const path of fileList) {
    if (extname(path) !== ".node") continue;
    const parents = [...(reasons.get(path)?.parents ?? [])].map(absolute);
    if (
      (await Promise.all(parents.map(canonical))).some((parent) =>
        modules.has(parent),
      )
    )
      binaries.add(await canonical(absolute(path)));
  }
  const traced = new Set<string>();
  const parentsOf = new Map<string, readonly string[]>();
  for (const path of fileList) {
    const file = absolute(path);
    const sharedlib = reasons.get(path)?.type.includes("sharedlib") ?? false;
    // nft also analyzes a JavaScript file read as text; what only that
    // analysis reaches is never loaded, so only module parents load a file,
    // while the text file itself is read.
    const parents: string[] = [];
    for (const parent of [...(reasons.get(path)?.parents ?? [])].map(absolute)) {
      const loader = await canonical(parent);
      if (modules.has(loader) || (sharedlib && binaries.has(loader)))
        parents.push(parent);
    }
    // A server file loaded from outside the server output, such as by a local
    // package, still needs its edge for archive validation.
    if (inServer(file) && parents.every(inServer)) continue;
    if (!modules.has(await canonical(file)) && parents.length === 0) continue;
    traced.add(file);
    parentsOf.set(file, parents);
  }
  // Node selects the format of an imported extensionless file from its package
  // scope, as for .js files, but nft emits that package.json only for .js files.
  const imported = new Set(await Promise.all([...esmTargets].map(canonical)));
  for (const path of modules) {
    if (extname(path) !== "" || !imported.has(path) || !traced.has(path)) continue;
    const manifest = await packageScope(path);
    if (manifest === undefined || inServer(manifest)) continue;
    traced.add(manifest);
    parentsOf.set(manifest, [...(parentsOf.get(manifest) ?? []), path]);
  }
  for (const scope of scopes) {
    const [parent, manifest] = await Promise.all([
      canonical(scope.parent),
      canonical(scope.manifest),
    ]);
    if (!modules.has(parent) || inServer(manifest)) continue;
    traced.add(manifest);
    parentsOf.set(manifest, [
      ...new Set([...(parentsOf.get(manifest) ?? []), parent]),
    ]);
  }
  const packages = new Set(
    imports.filter(({ parent }) => modules.has(parent)).map(({ name }) => name),
  );
  for (const { parent, specifier, base } of fixedLoads)
    if (modules.has(await canonical(parent)))
      throw new Error(
        `${parent} loads "${specifier}" through createRequire(${JSON.stringify(base)}), a path on the build machine that the deployed Function Artifact does not have. Derive the base from import.meta.url or __filename instead.`,
      );
  for (const [parent, { assets = new Set<string>() }] of cache.analysisCache ?? [])
    for (const asset of assets)
      loads.push({
        parent,
        target: asset,
        // A read of a literal build path stays fixed; nft evaluates a
        // __dirname or import.meta.url read to an absolute path too.
        request: await (async () => {
          if (await literalIn(parent, asset))
            return { path: asset, fixed: true as const };
          const relative = await relativeRead(parent, asset);
          return relative === undefined
            ? { path: asset }
            : { path: asset, relative };
        })(),
      });
  const requests = new Map<string, Map<string, ModuleRequest[]>>();
  for (const { parent, target, request } of loads) {
    const [file, from] = await Promise.all([canonical(target), canonical(parent)]);
    let byParent = requests.get(file);
    if (!byParent)
      requests.set(file, (byParent = new Map<string, ModuleRequest[]>()));
    // One parent can reach a file by name and by path; each is checked.
    const known = byParent.get(from) ?? [];
    if (!known.some((entry) => JSON.stringify(entry) === JSON.stringify(request)))
      byParent.set(from, [...known, request]);
  }
  // Only one copy can stand at the artifact's root.
  const bindings = new Map<string, string | null>();
  for (const name of packages) {
    const loaded = imports.flatMap((entry) =>
      entry.name === name && entry.loaded && modules.has(entry.parent)
        ? [entry.loaded]
        : [],
    );
    if (new Set(loaded.map(({ copy }) => copy)).size > 1) bindings.set(name, null);
    // Links in several folders can reach the one copy; the outermost names it,
    // and the path order breaks a tie whatever order the lookups finished in.
    else if (loaded.length)
      bindings.set(
        name,
        loaded
          .map(({ binding }) => binding)
          .reduce((outer, next) =>
            next.length < outer.length ||
            (next.length === outer.length && next < outer)
              ? next
              : outer,
          ),
      );
  }
  return { packages, bindings, files: traced, parents: parentsOf, requests };
}

/** Marks where Node's array evaluation would throw after earlier entries. */
const FAILED_CANDIDATE = "\0failed";

/** Node's ERR_INVALID_PACKAGE_CONFIG, which no array fallback recovers. */
class InvalidPackageConfig extends Error {}

/** Node's ERR_INVALID_MODULE_SPECIFIER for a capture, which no array fallback recovers. */
class InvalidModuleSpecifier extends Error {}

/** Node's ERR_PACKAGE_IMPORT_NOT_DEFINED for a matched key whose targets are all blocked. */
class ImportNotDefined extends Error {}

/** Node's ERR_INVALID_PACKAGE_TARGET, which an enclosing target array skips. */
class InvalidPackageTarget extends Error {}

/** Selects an imports-map target string under the given conditions. */
function selectImport(
  imports: unknown,
  specifier: string,
  conditions: ReadonlySet<string>,
  // Exports targets must be relative; Node skips any other in an array.
  exportsTargets = false,
  // Every array entry's target in order, for a caller that must try each.
  candidates?: string[],
  // Report an invalid target as InvalidPackageTarget rather than a block.
  throwInvalid = false,
): string | null | undefined {
  if (!imports || typeof imports !== "object" || Array.isArray(imports))
    return undefined;
  const map = imports as Record<string, unknown>;
  // Set once an entry Node would only reach after earlier ones fail throws.
  let failed = false;
  // Node matches a specifier containing "*" only against patterns.
  // Node 22.12 also skips an exports key that matches a subpath ending in "/"
  // exactly, and tries the patterns instead.
  let key: string | undefined =
    Object.hasOwn(map, specifier) &&
    !specifier.includes("*") &&
    !(exportsTargets && specifier.endsWith("/"))
      ? specifier
      : undefined;
  let match = "";
  if (key === undefined) {
    // Node prefers the longest prefix before "*", then the longest key.
    for (const candidate of Object.keys(map)) {
      const star = candidate.indexOf("*");
      if (star === -1 || candidate.indexOf("*", star + 1) !== -1) continue;
      const suffix = candidate.slice(star + 1);
      if (
        specifier.length < candidate.length ||
        !specifier.startsWith(candidate.slice(0, star)) ||
        !specifier.endsWith(suffix)
      )
        continue;
      if (
        key !== undefined &&
        (key.indexOf("*") > star ||
          (key.indexOf("*") === star && key.length >= candidate.length))
      )
        continue;
      key = candidate;
      match = specifier.slice(star, specifier.length - suffix.length);
    }
  }
  const pattern = key?.includes("*") ?? false;
  // null blocks a target: a matching condition stops Node's selection, while
  // an array moves on to its next entry.
  const pick = (value: unknown): string | null | undefined => {
    if (value === null) return null;
    // Node rejects an invalid target, which blocks like null and lets an
    // array move on; it inserts the capture literally, "$" included, and
    // only for a pattern key: an exact key's target keeps a literal "*".
    if (typeof value === "string") {
      if (
        invalidImportTarget(value) ||
        (exportsTargets && !value.startsWith("./"))
      ) {
        if (throwInvalid) throw new InvalidPackageTarget(value);
        return null;
      }
      if (!pattern) return value;
      // Node rejects a capture through ".", ".." or node_modules before it
      // joins a relative target, so the URL never normalizes it away.
      if (value.startsWith("./") && invalidSegment.test(match))
        throw new InvalidModuleSpecifier(`Invalid module specifier ${specifier}`);
      return value.replaceAll("*", () => match);
    }
    // Node blocks with an empty array, or one whose entries end without a
    // target after a null one; entries that match nothing fall through.
    if (Array.isArray(value)) {
      let blocked = value.length === 0;
      let first: string | undefined;
      // Node rethrows an invalid target only if no later entry resolves or
      // blocks after it.
      let invalid = false;
      for (const entry of value) {
        if (failed) break;
        let selected: string | null | undefined;
        try {
          selected = pick(entry);
        } catch (cause) {
          if (throwInvalid && cause instanceof InvalidPackageTarget) {
            invalid = true;
            continue;
          }
          // Node evaluates later entries only after earlier ones fail: the
          // error stays fatal at this point, which a resolver reaches only if
          // every earlier candidate fails too.
          if (!candidates || (first === undefined && candidates.length === 0))
            throw cause;
          candidates.push(FAILED_CANDIDATE);
          failed = true;
          break;
        }
        if (typeof selected === "string") {
          if (!candidates) return selected;
          if (!candidates.includes(selected)) candidates.push(selected);
          first ??= selected;
          continue;
        }
        if (selected === null) {
          blocked = true;
          invalid = false;
        }
      }
      if (first !== undefined) return first;
      if (invalid) throw new InvalidPackageTarget("Invalid package target");
      return blocked ? null : undefined;
    }
    // Node rejects any other primitive target the same way.
    if (typeof value !== "object") {
      if (throwInvalid) throw new InvalidPackageTarget("Invalid package target");
      return null;
    }
    // Node rejects a conditions object with an array-index key outright,
    // without moving on to an enclosing array's next entry.
    if (
      value &&
      Object.keys(value).some(
        // Node's isArrayIndex: a key whose number spells it back, from 0 below
        // 2 ** 32 - 1, such as 0 or 1.5.
        (condition) => {
          const number = Number(condition);
          return `${number}` === condition && number >= 0 && number < 4294967295;
        },
      )
    )
      throw new InvalidPackageConfig("Invalid package config");
    if (value)
      for (const [condition, entry] of Object.entries(value))
        if (conditions.has(condition)) {
          const selected = pick(entry);
          if (selected !== undefined) return selected;
        }
    return undefined;
  };
  // A matched key whose targets are blocked or match no condition is not
  // defined; Node does not look elsewhere.
  return key === undefined ? undefined : (pick(map[key]) ?? null);
}

/**
 * A relative URL request's path as Node resolves it: without its query or
 * fragment, percent-encoding decoded.
 */
function relativeRequestPath(request: string): string | undefined {
  try {
    return decodeURIComponent(request.replace(/[?#].*$/, ""));
  } catch {
    return undefined;
  }
}

/**
 * The string values a module's code spells out, comments left out: its
 * string literals and its template literals without substitutions. A source
 * acorn cannot parse falls back to a scan of its quoted text.
 */
function codeStrings(text: string): string[] {
  const program = parseProgram(text);
  if (program === undefined) return [...stringLiterals(text)];
  const values: string[] = [];
  walk(program, (node) => {
    const value = staticText(node);
    if (value !== undefined) values.push(value);
  });
  return values;
}

type SyntaxNode = { type: string } & Record<string, unknown>;

/** A module's syntax tree, or undefined for a source acorn cannot parse. */
function parseProgram(text: string): SyntaxNode | undefined {
  for (const sourceType of ["module", "script"] as const)
    try {
      return parseModule(text, {
        ecmaVersion: "latest",
        sourceType,
        allowHashBang: true,
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
      }) as unknown as SyntaxNode;
    } catch {
      // A CommonJS source can be no module; the next goal may parse it.
    }
  return undefined;
}

function walk(node: unknown, visit: (node: SyntaxNode) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (typeof (node as SyntaxNode).type === "string") visit(node as SyntaxNode);
  for (const child of Object.values(node)) walk(child, visit);
}

interface Scope {
  names: Map<unknown, Set<SyntaxNode>>;
  /** The scope that a var declared here belongs to. */
  function: Scope;
  parent?: Scope;
}

/**
 * The scope each identifier stands in, and the declarations that a name has in
 * the nearest scope that declares it, or undefined for a global.
 */
function lexicalScopes(program: SyntaxNode): {
  scopeOf: ReadonlyMap<SyntaxNode, Scope>;
  declarations: (
    name: unknown,
    scope: Scope | undefined,
  ) => ReadonlySet<SyntaxNode> | undefined;
} {
  const scopeOf = new Map<SyntaxNode, Scope>();
  const open = (parent: Scope | undefined, own: boolean): Scope => {
    const scope = { names: new Map(), parent } as unknown as Scope;
    scope.function = own || !parent ? scope : parent.function;
    return scope;
  };
  // Declares every name of a binding pattern.
  const declare = (scope: Scope, pattern: unknown, declaration: SyntaxNode) => {
    const node = pattern as SyntaxNode | null | undefined;
    if (!node) return;
    if (node.type === "Identifier") {
      const known = scope.names.get(node.name) ?? new Set<SyntaxNode>();
      scope.names.set(node.name, known.add(declaration));
    } else if (node.type === "ObjectPattern")
      for (const property of node.properties as SyntaxNode[])
        declare(scope, property.value ?? property.argument, declaration);
    else if (node.type === "ArrayPattern")
      for (const element of node.elements as unknown[])
        declare(scope, element, declaration);
    else declare(scope, node.left ?? node.argument, declaration);
  };
  const visit = (value: unknown, outer: Scope): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const child of value) visit(child, outer);
      return;
    }
    const node = value as SyntaxNode;
    let scope = outer;
    switch (node.type) {
      case "Identifier":
        scopeOf.set(node, scope);
        return;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        if (node.type === "FunctionDeclaration") declare(outer, node.id, node);
        scope = open(outer, true);
        if (node.type === "FunctionExpression") declare(scope, node.id, node);
        for (const parameter of node.params as SyntaxNode[])
          declare(scope, parameter, parameter);
        break;
      case "ClassDeclaration":
        declare(outer, node.id, node);
        break;
      case "ClassExpression":
        scope = open(outer, false);
        declare(scope, node.id, node);
        break;
      case "StaticBlock":
        scope = open(outer, true);
        break;
      case "BlockStatement":
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "SwitchStatement":
        scope = open(outer, false);
        break;
      case "CatchClause":
        scope = open(outer, false);
        declare(scope, node.param, node);
        break;
      case "ImportSpecifier":
      case "ImportDefaultSpecifier":
      case "ImportNamespaceSpecifier":
        declare(scope, node.local, node);
        break;
      case "VariableDeclaration":
        for (const declarator of node.declarations as SyntaxNode[])
          declare(
            node.kind === "var" ? scope.function : scope,
            declarator.id,
            declarator,
          );
        break;
    }
    for (const child of Object.values(node)) visit(child, scope);
  };
  visit(program, open(undefined, true));
  return {
    scopeOf,
    declarations: (name, scope) => {
      for (let current = scope; current; current = current.parent) {
        const found = current.names.get(name);
        if (found) return found;
      }
      return undefined;
    },
  };
}

/** The value of a string literal or a template without substitutions. */
function staticText(node: SyntaxNode): string | undefined {
  if (node.type === "Literal")
    return typeof node.value === "string" ? node.value : undefined;
  if (node.type !== "TemplateLiteral") return undefined;
  const { expressions, quasis } = node as unknown as {
    expressions: unknown[];
    quasis: { value: { cooked?: string | null } }[];
  };
  return expressions.length === 0
    ? (quasis[0]?.value.cooked ?? undefined)
    : undefined;
}

/** The file a CommonJS request is looked up from. */
interface RequireBase {
  base: string;
  /** Stays the build machine's path wherever the artifact places the module. */
  fixed: boolean;
}

/**
 * The bases of a module's createRequire bindings, by the literal requests made
 * through them, as nft follows them: `const load = createRequire(base);
 * load("name")`. A base that is not statically known is the module itself.
 */
function createRequireBases(
  text: string,
  parent: string,
): Map<string, RequireBase[]> {
  const requests = new Map<string, RequireBase[]>();
  const program = parseProgram(text);
  if (program === undefined) return requests;
  const property = (node: SyntaxNode) => {
    const key = (node.property ?? node.key) as SyntaxNode | undefined;
    return key?.type === "Identifier" && node.computed !== true
      ? key.name
      : key && staticText(key);
  };
  const creators = new Set<unknown>(["createRequire"]);
  const { scopeOf, declarations } = lexicalScopes(program);
  // const create = require("node:module").createRequire
  const aliasesCreator = (node: SyntaxNode) => {
    const init = node.init as SyntaxNode | undefined;
    return (
      init?.type === "MemberExpression" &&
      property(init) === "createRequire" &&
      isModuleRequest(init.object as SyntaxNode)
    );
  };
  // Declarations that bind node:module, or its createRequire, by name.
  const fromModule = new Set<SyntaxNode>();
  const isModuleRequest = (node: SyntaxNode | undefined): boolean => {
    if (node?.type === "AwaitExpression")
      return isModuleRequest(node.argument as SyntaxNode);
    const source =
      node?.type === "ImportExpression"
        ? (node.source as SyntaxNode)
        : node?.type === "CallExpression" &&
            (node.callee as SyntaxNode).type === "Identifier" &&
            (node.callee as SyntaxNode).name === "require" &&
            // A local binding named require is another function.
            declarations("require", scopeOf.get(node.callee as SyntaxNode)) ===
              undefined
          ? (node.arguments as SyntaxNode[])[0]
          : undefined;
    const value = source && staticText(source);
    return value === "module" || value === "node:module";
  };
  walk(program, (node) => {
    if (node.type === "ImportDeclaration") {
      if (
        isModuleRequest({
          type: "ImportExpression",
          source: node.source,
        } as SyntaxNode)
      )
        for (const specifier of node.specifiers as SyntaxNode[])
          fromModule.add(specifier);
    } else if (
      node.type === "VariableDeclarator" &&
      (isModuleRequest(node.init as SyntaxNode | undefined) ||
        aliasesCreator(node))
    )
      fromModule.add(node);
  });
  walk(program, (node) => {
    const local = (node.local ?? node.value) as SyntaxNode | undefined;
    if (
      (node.type === "ImportSpecifier" &&
        (node.imported as SyntaxNode).name === "createRequire") ||
      (node.type === "Property" &&
        property(node) === "createRequire" &&
        local?.type === "Identifier")
    )
      creators.add(local?.name);
  });
  // The string or URL an expression evaluates to in a module at `file` alone.
  const evaluateAt = (
    file: string,
    node: SyntaxNode | undefined,
  ): string | undefined => {
    const evaluate = (inner: SyntaxNode | undefined) => evaluateAt(file, inner);
    if (!node) return undefined;
    const value = staticText(node);
    if (value !== undefined) return value;
    if (node.type === "Identifier")
      return node.name === "__filename"
        ? file
        : node.name === "__dirname"
          ? dirname(file)
          : undefined;
    if (node.type === "MemberExpression") {
      const object = node.object as SyntaxNode;
      const name = property(node);
      if (object.type !== "MetaProperty")
        return name === "href" ? evaluate(object) : undefined;
      return name === "url"
        ? pathToFileURL(file).href
        : name === "filename"
          ? file
          : name === "dirname"
            ? dirname(file)
            : undefined;
    }
    const parts = ((node.arguments ?? []) as SyntaxNode[]).map(evaluate);
    if (node.type === "BinaryExpression" && node.operator === "+")
      parts.push(
        evaluate(node.left as SyntaxNode),
        evaluate(node.right as SyntaxNode),
      );
    if (node.type === "TemplateLiteral") {
      const expressions = node.expressions as SyntaxNode[];
      for (const [index, quasi] of (
        node.quasis as { value: { cooked?: string } }[]
      ).entries()) {
        parts.push(quasi.value.cooked);
        if (expressions[index]) parts.push(evaluate(expressions[index]));
      }
    }
    if (parts.length === 0 || parts.some((part) => part === undefined))
      return undefined;
    const values = parts as string[];
    if (node.type === "BinaryExpression" || node.type === "TemplateLiteral")
      return values.join("");
    const callee = node.callee as SyntaxNode | undefined;
    const called =
      callee?.type === "MemberExpression" ? property(callee) : callee?.name;
    try {
      if (node.type === "NewExpression" && called === "URL")
        return new URL(values[0]!, values[1]).href;
      if (node.type !== "CallExpression") return undefined;
      if (called === "fileURLToPath") return fileURLToPath(values[0]!);
      if (called === "pathToFileURL") return pathToFileURL(values[0]!).href;
      if (called === "join") return join(...values);
      if (called === "resolve" && isAbsolute(values[0]!))
        return resolvePath(...values);
    } catch {
      // Node rejects the expression when the module runs.
    }
    return undefined;
  };
  const isCreator = (callee: SyntaxNode) => {
    if (callee.type === "MemberExpression")
      return property(callee) === "createRequire";
    const found = declarations(callee.name, scopeOf.get(callee));
    if (
      found &&
      [...found].some(
        (declaration) =>
          declaration.type === "VariableDeclarator" && aliasesCreator(declaration),
      )
    )
      return true;
    if (!creators.has(callee.name)) return false;
    return (
      !found ||
      [...found].some(
        ({ type }) => type === "ImportSpecifier" || type === "VariableDeclarator",
      )
    );
  };
  // Whether a createRequire call is node:module's, as imported, required, or
  // reached through the module object.
  const fromNodeModule = (callee: SyntaxNode): boolean => {
    // Only a binding that keeps node:module's value is Node's factory.
    const bound = (identifier: SyntaxNode) => {
      const found = [
        ...(declarations(identifier.name, scopeOf.get(identifier)) ?? []),
      ];
      return (
        found.length > 0 &&
        found.every(
          (declaration) =>
            fromModule.has(declaration) && !changedBefore(declaration, identifier),
        )
      );
    };
    if (callee.type === "Identifier") return bound(callee);
    if (callee.type !== "MemberExpression") return false;
    const object = callee.object as SyntaxNode;
    return object.type === "Identifier" ? bound(object) : isModuleRequest(object);
  };
  // Declarations that an assignment or update gives another value.
  // Where in the source each declaration is given another value; only an
  // assignment before a call changes what that call uses.
  const assignedAt = new Map<SyntaxNode, number[]>();
  const changedBefore = (declaration: SyntaxNode, at: SyntaxNode) =>
    (assignedAt.get(declaration) ?? []).some(
      (position) => position < (at.start as number),
    );
  walk(program, (node) => {
    const target = (
      node.type === "AssignmentExpression"
        ? node.left
        : node.type === "UpdateExpression"
          ? node.argument
          : undefined
    ) as SyntaxNode | undefined;
    if (target?.type === "Identifier")
      for (const declaration of declarations(target.name, scopeOf.get(target)) ??
        [])
        assignedAt.set(declaration, [
          ...(assignedAt.get(declaration) ?? []),
          node.start as number,
        ]);
  });
  const { root } = parse(parent);
  const elsewhere = join(root, "relocated", relative(root, parent));
  // Each createRequire result's base, by the declaration that names it.
  const bindings = new Map<SyntaxNode, RequireBase>();
  walk(program, (node) => {
    const id = node.id as SyntaxNode | undefined;
    const init = node.init as SyntaxNode | undefined;
    if (
      node.type !== "VariableDeclarator" ||
      id?.type !== "Identifier" ||
      init?.type !== "CallExpression" ||
      !isCreator(init.callee as SyntaxNode) ||
      // Only node:module's factory looks requests up from its base.
      !fromNodeModule(init.callee as SyntaxNode)
    )
      return;
    const argument = (init.arguments as SyntaxNode[])[0];
    const evaluated = evaluateAt(parent, argument);
    let base = evaluated ?? parent;
    try {
      if (/^file:/i.test(base)) base = fileURLToPath(base);
    } catch {
      base = parent;
    }
    // A base that does not move with the module names the build machine's
    // path, when Node's own createRequire takes it.
    const fixed =
      fromNodeModule(init.callee as SyntaxNode) &&
      evaluated !== undefined &&
      isAbsolute(base) &&
      evaluated === evaluateAt(elsewhere, argument);
    if (!isAbsolute(base)) base = parent;
    // Node looks up from a folder given with a trailing separator itself.
    if (/[\\/]$/.test(base)) base = join(base, "noop.js");
    bindings.set(node, { base, fixed });
  });
  walk(program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = node.callee as SyntaxNode;
    const request = (node.arguments as SyntaxNode[])[0];
    const specifier = request && staticText(request);
    if (callee.type !== "Identifier" || specifier === undefined) return;
    const found = declarations(callee.name, scopeOf.get(callee));
    // A createRequire result given another value before this call is not
    // what the call uses.
    const bases = found
      ? [...found].flatMap((declaration) =>
          changedBefore(declaration, callee)
            ? []
            : (bindings.get(declaration) ?? []),
        )
      : callee.name === "require"
        ? [{ base: parent, fixed: false }]
        : [];
    const known = requests.get(specifier) ?? [];
    for (const added of bases)
      if (
        !known.some(
          ({ base, fixed }) => base === added.base && fixed === added.fixed,
        )
      )
        known.push(added);
    if (known.length) requests.set(specifier, known);
  });
  return requests;
}

/**
 * The values of a source's quoted string literals and template literals
 * without substitutions, escapes decoded as JavaScript reads them.
 */
function* stringLiterals(text: string): Generator<string> {
  for (const [, , body] of text.matchAll(
    /(["'`])((?:\\[\s\S]|(?!\1)[^\\\n$]|\$(?!\{))*)\1/g,
  ))
    yield body!.replace(
      /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(\r\n|[\s\S]))/g,
      (_, braced?: string, unicode?: string, hex?: string, other?: string) => {
        const code = braced ?? unicode ?? hex;
        if (code !== undefined) {
          const point = Number.parseInt(code, 16);
          return point <= 0x10ffff ? String.fromCodePoint(point) : "";
        }
        // A line continuation adds nothing; a known escape is its character.
        if (
          other === "\n" ||
          other === "\r" ||
          other === "\r\n" ||
          other === "\u2028" ||
          other === "\u2029"
        )
          return "";
        return (
          (
            {
              n: "\n",
              r: "\r",
              t: "\t",
              b: "\b",
              f: "\f",
              v: "\v",
              0: "\0",
            } as Record<string, string>
          )[other!] ?? other!
        );
      },
    );
}

/** Node 22.12's segments that no package target may contain. */
const invalidSegment =
  /(^|\\|\/)((\.|%2e)(\.|%2e)?|(n|%6e|%4e)(o|%6f|%4f)(d|%64|%44)(e|%65|%45)(_|%5f)(m|%6d|%4d)(o|%6f|%4f)(d|%64|%44)(u|%75|%55)(l|%6c|%4c)(e|%65|%45)(s|%73|%53))(\\|\/|$)/i;

/**
 * Whether Node 22.12's PACKAGE_TARGET_RESOLVE rejects an imports-map target:
 * a path that does not start with "./", a URL, or a path through ".", ".."
 * or node_modules. A bare package name is valid.
 */
function invalidImportTarget(target: string): boolean {
  if (!target.startsWith("./")) {
    if (target.startsWith("../") || target.startsWith("/")) return true;
    return URL.canParse(target);
  }
  return invalidSegment.test(target.slice(2));
}

/**
 * Rebuilds the path a request reaches a resolved file through: the nearest
 * requested ancestor whose real path contains the file, then the rest of it.
 */
async function requestedPath(request: string, target: string): Promise<string> {
  for (let directory = request; ; directory = dirname(directory)) {
    const real = await realpath(directory).catch(() => undefined);
    if (real !== undefined && (target === real || target.startsWith(real + sep)))
      return join(directory, relative(real, target));
    if (dirname(directory) === directory) return target;
  }
}

/** Finds the package.json that Node's package scope lookup selects for a file. */
async function packageScope(path: string): Promise<string | undefined> {
  for (let directory = dirname(path); ; directory = dirname(directory)) {
    if (basename(directory) === "node_modules") return undefined;
    const manifest = join(directory, "package.json");
    const stats = await stat(manifest).catch((cause: unknown) => {
      if (missing(cause)) return undefined;
      throw cause;
    });
    if (stats?.isFile()) return manifest;
    if (dirname(directory) === directory) return undefined;
  }
}

/** Lists the node_modules bindings, nearest first, that resolve to a package path. */
async function installedBindings(
  target: string,
  parent: string,
): Promise<string[]> {
  const parts = target.split(sep);
  const index = parts.lastIndexOf("node_modules");
  const scoped = parts[index + 1]?.startsWith("@");
  const root =
    index === -1 ? undefined : parts.slice(0, index + (scoped ? 3 : 2)).join(sep);
  const linkedMatches: string[] = [];
  const seenLinks = new Set<string>();
  let best = 0;
  for (const directory of createRequire(parent).resolve.paths("x") ?? []) {
    const names = await installedNames(directory);
    const matches: string[] = [];
    for (const name of names) {
      if (root === undefined && seenLinks.has(name)) continue;
      const canonical = await realpath(join(directory, name)).catch(() => "");
      if (root !== undefined) {
        if (canonical === root) matches.push(name);
        continue;
      }
      if (!canonical) continue;
      seenLinks.add(name);
      // A closer node_modules may link a directory containing the actual
      // workspace package. Prefer the most specific installed package root.
      if (!target.startsWith(canonical + sep) || canonical.length < best) continue;
      if (canonical.length > best) {
        best = canonical.length;
        linkedMatches.length = 0;
      }
      linkedMatches.push(name);
    }
    if (matches.length) return matches;
  }
  return index === -1
    ? linkedMatches
    : [parts.slice(index + 1, index + (scoped ? 3 : 2)).join("/")];
}

async function installedNames(directory: string): Promise<string[]> {
  const entries = await readdir(directory).catch(() => []);
  const names: string[] = [];
  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    if (!entry.startsWith("@")) names.push(entry);
    else
      for (const scoped of await readdir(join(directory, entry)).catch(() => []))
        names.push(`${entry}/${scoped}`);
  }
  return names;
}

/** Names the package of a bare specifier, excluding builtins, URLs and private imports. */
function barePackageName(specifier: string): string | undefined {
  // Node parses URL specifiers, including ones with leading spaces, before packages.
  if (isBuiltin(specifier) || URL.canParse(specifier) || /^[./#]/.test(specifier))
    return undefined;
  const [first, second] = specifier.split("/");
  if (!first) return undefined;
  return first.startsWith("@") ? second && `${first}/${second}` : first;
}

function missing(cause: unknown): boolean {
  return ["ENOENT", "ENOTDIR"].includes(
    (cause as NodeJS.ErrnoException).code ?? "",
  );
}

/**
 * Package exports as a map of subpaths, or undefined where Node 22.12 rejects
 * them for mixing subpaths and conditions. A string, an array or a map of
 * conditions names the package root alone.
 */
function exportsMap(exports: unknown): unknown {
  if (!exports || typeof exports !== "object" || Array.isArray(exports))
    return { ".": exports };
  const keys = Object.keys(exports);
  const subpaths = keys.filter((key) => key.startsWith(".")).length;
  if (subpaths === 0 && keys.length > 0) return { ".": exports };
  return subpaths === keys.length ? exports : undefined;
}

/** Whether a specifier names a path: ".", "..", "./x", "../x" or "/x". */
function isPathRequest(specifier: string): boolean {
  return /^(?:\.{1,2}$|\.{0,2}\/)/.test(specifier);
}

/** Node reads a request ending in "/", "/." or "/.." as a folder. */
function folderOnly(request: string): boolean {
  return /(?:\/\.{0,2}|^\.{1,2})$/.test(request);
}

// nft only asks whether a planned path is a file.
const plannedFileStats = {
  isFile: () => true,
  isDirectory: () => false,
  isSymbolicLink: () => false,
} as Stats;
