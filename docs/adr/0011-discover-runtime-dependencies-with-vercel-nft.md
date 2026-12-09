# Discover runtime dependencies with @vercel/nft

Function Artifact preparation discovers the runtime packages and
files that the emitted server loads with `@vercel/nft`, the Node
file tracer that Astro's Vercel and Netlify adapters use, instead
of maintaining its own loader analysis. nft parses the code and
follows the files it loads. The adapter's `Trace.ts` decides
which file a request means where nft and Node 22.12 differ: the
targets of `imports` maps and conditional `exports`, CommonJS
folder lookup, and the base of a `createRequire` call. A Node
compatibility difference in those belongs there, not in nft. The
adapter also keeps exact version selection, npm graph semantics
and lockfile generation. We accept the tracer's limits
deliberately: a load that static tracing cannot follow is not
discovered and is not rejected at build time, and tracing does
not add the Dependency it misses. That load can fail at runtime
with "Cannot find module" when the Function Artifact does not
provide the Dependency otherwise, for example through another
emitted file's fixed import. The `includeDependencies` option of
`dependencyStrategy: "install"` pins such packages explicitly,
matching the role of `includeFiles` in the Vercel adapter. The
public adapter accepts and applies `includeDependencies` only
once its activation in #113 lands; until then the staged option
has no effect.

Known undiscovered loads include
`process.getBuiltinModule("module").createRequire(…)`, an inline
`createRequire(import.meta.url)("pkg")` call, `import()` or
`require()` with a computed specifier, files reached only through
`require.resolve` or `import.meta.resolve` with a computed
argument, and loaders selected at runtime between modules or
values. Reports of these patterns are expected behavior: the fix
is `includeDependencies`, a fixed `import`, or bundling the
package, not a broader analysis in this adapter.

The adapter corrects nft only where it already follows Node
22.12. It does not grow further analysis to close the tracer's
remaining gaps, such as the value a `createRequire` binding holds
when a call runs, which even the adapters built on nft leave
open. The same holds for the package managers: the planner reads
what npm and pnpm record, and does not reproduce their internals,
such as an install that is still writing its files. Reports that
ask for more of either are expected behavior.

`includeDependencies` only pins missing npm packages. A file the
tracer misses, such as a template read through a computed path,
can still reach the Function Artifact another way, such as
through a local package's npm `files`; if it does not, the read
fails with `ENOENT`. The remedy is to include that file in the
deployed output, or in the local package's npm `files`, and to
verify the read from a clean artifact.

We also keep the tracer's default analysis, as those adapters do.
With it, nft evaluates recognized native-addon locators while
tracing; for `require("node-gyp-build")(__dirname)` it loads the
application's installed `node-gyp-build` and calls its `path()`
to find the prebuilt binary. Tracing can therefore execute code
from an installed runtime dependency during the build, with the
build process's environment and credentials, including a
server-only dependency that prerendering and plugin loading never
ran. We accept this as those adapters do: building an Astro
application already runs code from its installed dependencies, so
the build environment must trust them, and a project that cannot
trust a dependency's installed helper should not build with it.
Disabling the evaluation would hide a local package's prebuilt
native binary from archive validation, so an archive that omits
it would pass.
