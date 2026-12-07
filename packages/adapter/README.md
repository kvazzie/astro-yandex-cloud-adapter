# `@astro-yandex-cloud/adapter`

Both the Object Storage Target and Object Storage + Cloud
Functions Target are **beta**. Cloud Functions compatibility has
**not been verified in real Yandex Cloud**. Sharp and runtime
image transformation remain **experimental** with the `install`
dependency strategy and unsupported with `bundle`.

This Bare Adapter generates artifacts for existing Yandex
resources. You own Deployment, Request Routing, and Provisioning.
It does not create a bucket, Function, Gateway, domain, IAM
policy, or other resource, and it does not upload the build.

The cloud procedures below were checked against primary
documentation on 2026-10-05 but have not been executed against
Yandex Cloud. Local build, handler, preview, package, and S3
tests do not establish provider compatibility. Stable release and
supported Sharp claims require the later real-cloud tests in the
[stable promotion checklist in issue #83](https://github.com/kvazzie/astro-yandex-cloud-adapter/issues/83).

Start with installation and local preview, then deploy only the
artifacts your Manifest lists:

- [Install the beta](#install-the-beta)
- [Choose a Target](#choose-a-target)
- [Build, inspect, and preview](#build-inspect-and-preview)
- [Deploy to Object Storage](#deploy-the-client-artifact-to-object-storage)
- [Deploy to Cloud Functions](#deploy-a-function-artifact-to-cloud-functions)
- [Route through API Gateway](#route-pages-and-endpoints-through-api-gateway)
- [Constrained direct invocation](#constrained-direct-function-invocation)
- [Routing configuration examples](https://github.com/kvazzie/astro-yandex-cloud-adapter/blob/main/docs/beta-routing.md)
- [Limitations and support](#limitations-and-support)

## Install the beta

Use Astro `^7.1.0` and Node.js `>=22.12.0` for installation and
application builds. Astro 6 and other Astro major versions are
outside the declared peer range. CI covers Node 22.12, Node
22.15, and Node 24 with Astro 7. The `astro@next` check is
experimental. The Function runtime identifier `nodejs22` does not
promise the Node patch version used to build your application.

Publication is pending. The intended first release is
`0.1.0-beta.1` under `beta`. After publication, run these
commands in an existing Astro application:

```sh
npm view @astro-yandex-cloud/adapter dist-tags --json
npm install --save-exact @astro-yandex-cloud/adapter@beta
```

Check that `beta` resolves to a prerelease, and commit the
application's lockfile. Keep that exact version for rebuilds and
rollback. Do not substitute `latest` for an unavailable beta.
These commands follow
[npm's dist-tag documentation](https://docs.npmjs.com/cli/commands/npm-dist-tag).

Before publication, download the tarball and `package-check.json`
from a passing CI run's `checked-package` artifact, or run
`pnpm install --frozen-lockfile` and `pnpm pack:check` in a
checkout of this repository. Compare the tarball's SHA-512 with
the report, then install that exact file in your application:

```sh
# Replace this path with the checked candidate you downloaded or packed.
npm install /absolute/path/to/checked-adapter-candidate.tgz
```

The repository's `0.1.0-beta.0` is an unpublished versioning
seed. Version preparation produces the intended `0.1.0-beta.1`;
neither is a stable support claim. Use the exact filename and
version from the downloaded validation report. See
[candidate validation](https://github.com/kvazzie/astro-yandex-cloud-adapter/blob/main/docs/package-check.md)
for what the archive check proves. Installing a
[local tarball](https://docs.npmjs.com/cli/commands/npm-install)
does not publish a package or deploy an application.

## Choose a Target

| Configuration                        | Application behavior                                | Emitted Serving Artifacts                               |
| ------------------------------------ | --------------------------------------------------- | ------------------------------------------------------- |
| `target: "object-storage"`           | Static-only Builds; On-demand Routes fail the build | Client Artifact                                         |
| `target: "object-storage-functions"` | Prerendered and On-demand Routes                    | Client Artifact, plus a Function Artifact when required |

The default is `object-storage`. For a static website, use
`astro.config.mjs`:

```js
import yandexCloud from "@astro-yandex-cloud/adapter";
import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://www.example.com",
  output: "static",
  trailingSlash: "always",
  adapter: yandexCloud({ target: "object-storage" }),
});
```

Use your actual public origin for `site`.
`trailingSlash: "always"` fits directory index hosting. Match
your website or router to the emitted URLs and files if you
choose a different `trailingSlash` or `build.format`.

For a Runtime Build, select the Object Storage + Cloud Functions
Target:

```js
import yandexCloud from "@astro-yandex-cloud/adapter";
import {
  defineConfig,
  passthroughImageService,
} from "astro/config";

export default defineConfig({
  site: "https://www.example.com",
  output: "static",
  adapter: yandexCloud({
    target: "object-storage-functions",
    apiGateway: true,
    dependencyStrategy: "bundle",
  }),
  image: { service: passthroughImageService() },
});
```

In Astro's default `output: "static"`, a page or endpoint can
export `prerender = false` to execute on demand. With
`output: "server"`, routes execute on demand unless they export
`prerender = true`. Integration-injected routes and active
internal routes, including Actions, server islands, and runtime
images, also affect the emitted artifacts. Read
[Astro's rendering guide](https://docs.astro.build/en/guides/on-demand-rendering/)
and
[image service configuration](https://docs.astro.build/en/guides/images/).

### Routing options

Runtime builds use one complete native Astro App in one Function.

The
[Manifest and routing decision](https://github.com/kvazzie/astro-yandex-cloud-adapter/issues/63#issuecomment-5900071837)
defines the API Gateway Modifier for both Targets. It prepares
page and endpoint routing without managing the Gateway. Direct
invocation is restricted to stateless user-defined endpoints.
Actions, server islands, and on-demand pages require Gateway.
Builds enforce that restriction and include active Astro-internal
and integration-injected routes in the route map.

| Option         | Default    | Behavior                                                                                                                  |
| -------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------- |
| `apiGateway`   | `false`    | Both Targets accept `true` to generate `yandex-api-gateway.json` for page and endpoint routing with payload format `0.1`. |
| `recursive404` | `false`    | Requires `apiGateway: true`. Routes missing pages to the nearest explicit static 404 scope.                               |
| `functions`    | `"shared"` | Optional compatibility spelling for the sole shared App; only `"shared"` is accepted.                                     |
| `directOrigin` | unset      | The Functions Target accepts an explicit HTTP or HTTPS origin for direct endpoint forms. Available only without Gateway.  |

`directOrigin` must contain only an origin, without credentials,
a path, query, or fragment. Astro `site` does not substitute for
this option. Keep Astro's `security.checkOrigin` enabled. A
Static-only Build emits no Function Artifact, even when the
Functions Target is selected.

See
[routing configuration examples](https://github.com/kvazzie/astro-yandex-cloud-adapter/blob/main/docs/beta-routing.md)
for static Gateway builds, direct forms, complete Function
output, and a template consumer for an existing Pulumi or SST
program. These options have local verification; the cloud
procedures remain unverified in Yandex Cloud.

### Function dependencies

`dependencyStrategy` applies to every emitted Function Artifact:

- `bundle`, the default, includes ordinary JavaScript
  dependencies through Astro's Vite/Rolldown pipeline. Node
  builtins remain runtime imports. The generated `package.json`
  has no application dependencies to install. Custom package
  externals, unresolved runtime package imports, and native
  runtime code are rejected.
- `install` leaves runtime packages external and writes exact
  dependency versions and a deterministic npm
  `package-lock.json`, lockfileVersion 3. Upload both files with
  the source. Yandex runs `npm ci --production`, installing
  `dependencies`, not `devDependencies`. To check installation
  locally, copy the Function Artifact to a disposable directory
  and run that same command there.

Install metadata preserves installed versions, nested package
contexts, and required peers. Shared packages can use one hoisted
location when their actual peer instances match; equal versions
at different installed paths are not interchangeable. Installed
optional peers are included; absent optional peers are not
selected. A missing required peer produces an actionable error
instead of selecting an uninstalled version or removing its
required declaration. Package metadata need not be exported or
have a CommonJS entrypoint.

The adapter and emitted Function entry/chunks are ESM;
third-party packages installed in `node_modules` may use CommonJS
internally. Fixed package loads through Node's
`createRequire(import.meta.url)`, including local aliases and
`createRequire` destructured from an awaited `node:module`
import, are pinned under `install`. Plain fixed `require.resolve`
calls are included; custom resolution options are rejected
because they can change the pinned scope. If Astro leaves such a
package load external under `bundle`, the build fails with
instructions to use a fixed bundled import or `install`. Computed
loads and loader bindings that escape analysis are rejected.

Non-registry dependencies, including `workspace:`, `file:`,
`link:`, Git repositories and tarball URLs, are rejected by
`install` by default, including runtime dependencies discovered
transitively. Registry-managed pnpm stores remain supported. To
deliver their installed package files, opt in explicitly:

```js
adapter: yandexCloud({
  target: "object-storage-functions",
  dependencyStrategy: "install",
  includeLocal: true, // default: false
});
```

`includeLocal` is available only with the Functions Target and
`dependencyStrategy: "install"`. Build local packages first and
install the application's dependencies before building Astro.
Local packages need an exact valid version. The adapter follows
npm's package file selection (`files` and `.npmignore`) and packs
the existing files without running `prepare` or `prepack`. It
does not replace them with registry packages that happen to have
the same name and version.

The generated lockfile references integrity-checked local
tarballs under `.yandex/dependencies/` inside the Function
Artifact. Keep that hidden directory together with
`package.json`, `package-lock.json` and the rest of the artifact
when copying or uploading it. A clean `npm ci` installs those
tarballs without the original workspace or local paths.
Dependency install scripts still follow npm's normal install
policy; local packaging does not run them during the Astro build.
This has local clean-install verification, not Yandex Cloud
compatibility verification.

Registry metadata lookup uses npm with the application's root as
its working directory, respecting project, user and environment
configuration, scoped registries and scoped authentication. npm
must be available during the build. Private package installation
also needs the registry credentials in the installation
environment; the adapter does not copy those credentials into the
_Function Artifact_.

Select `dependencyStrategy: "install"` for native dependencies
such as Sharp. Their native binaries must work in Yandex's
runtime, which has not been verified. The passthrough image
service in the example avoids runtime Sharp transformation.
Static image processing happens during the build. Dependency
installation follows
[Yandex's Node.js documentation](https://yandex.cloud/en/docs/functions/lang/nodejs/dependencies).

#### How runtime dependencies are discovered

> [!NOTE] This describes the native Function Artifact
> preparation, which the adapter entry activates in
> [#113](https://github.com/kvazzie/astro-yandex-cloud-adapter/pull/113).
> Until then, `includeDependencies` is not applied.

The adapter traces the emitted server with
[`@vercel/nft`](https://github.com/vercel/nft), the file tracer
used by Astro's Vercel and Netlify adapters. It finds fixed
`import`, `import()`, `require()`,
`createRequire(import.meta.url)` loaders, and files read through
`new URL(…, import.meta.url)`. This is a deliberate trade-off,
recorded in
[ADR 0011](https://github.com/kvazzie/astro-yandex-cloud-adapter/blob/main/docs/adr/0011-discover-runtime-dependencies-with-vercel-nft.md):
loads that static tracing cannot follow are not discovered and
are not rejected at build time. When such a load runs and its
Dependency is missing from the artifact, it fails with
`Cannot find module`; another import can still include the
Dependency, and a loader can catch the error. Known cases:

- `process.getBuiltinModule("module").createRequire(…)` loads;
- an inline `createRequire(import.meta.url)("pkg")` call;
- `import()` or `require()` with a computed specifier, such as
  `import(process.env.PLUGIN)`;
- files reached only through `require.resolve` or
  `import.meta.resolve` with a computed argument;
- a loader chosen at runtime, such as `flag ? moduleA : moduleB`.

With `dependencyStrategy: "install"`, list such packages in
`includeDependencies` so they are pinned in the lockfile:

```js
adapter: yandexCloud({
  target: "object-storage-functions",
  dependencyStrategy: "install",
  includeDependencies: ["my-runtime-plugin"],
}),
```

With `bundle`, import the package with a fixed specifier so Vite
bundles it.

`includeDependencies` pins packages, not files. When a read fails
with `ENOENT` because tracing missed a file, include that file in
the deployed output (or in a local package's npm `files`) and
verify the read from a clean artifact.

## Build, inspect, and preview

Run these commands in your application:

```sh
npx astro build
npx astro preview
```

Preview serves Prerendered Routes and assets from the Client
Artifact. Runtime requests use the generated Function handler. It
preserves Astro `base` and uses the local HTTP origin, including
for same-origin POSTs and Actions. Check a prerendered page, a
browser asset, and each kind of On-demand Route your app uses.
Preview does not reproduce Yandex IAM, website hosting, filtered
headers, or Gateway limits.

With the default `outDir`, a Static-only Build under either
Target emits:

```text
dist/
  client/                  prerendered pages, browser assets, and public files
  yandex-cloud.json         Deployment Manifest
```

A Runtime Build additionally emits:

```text
dist/
  function/
    index.js               handler, configured as index.handler in Yandex
    chunks/                code-split application and runtime modules
    package.json           generated Function package metadata
    package-lock.json      present with the install strategy
```

Runtime builds emit one deployable Function at `dist/function`.
Its `index.handler` is also used by local preview; no per-route
dispatcher or `dist/functions/*` output is generated.

Read paths from the Manifest if you customize `outDir`. Keep
every file in a Function Artifact, including all chunks. Do not
upload only `index.js`, or upload the application's source
`package.json` instead of the generated one.

Each build reports local bytes, file count, and the largest file
for each emitted artifact. Warnings do not fail the build. Those
totals exclude compression, ZIP overhead, and dependencies
installed later. Measure the final archive and check ingress
limits separately. Adapter-owned metadata uses portable paths,
but Astro-owned runtime metadata and compiled component
diagnostics retain absolute build paths. See
[artifact reports and path limitations](https://github.com/kvazzie/astro-yandex-cloud-adapter/blob/main/docs/artifact-reports.md).

### Deployment Manifest and packaged schema

`dist/yandex-cloud.json` is a schema-versioned JSON declaration,
not an upload script or authorization to allocate resources.
Inspect it before any deployment:

```sh
node --input-type=module <<'JS'
import { readFile } from "node:fs/promises";
import { parseDeploymentManifest, encodeDeploymentManifest } from "@astro-yandex-cloud/adapter/deployment-manifest";

const manifest = parseDeploymentManifest(
  JSON.parse(await readFile("dist/yandex-cloud.json", "utf8")),
);
console.log(JSON.stringify(encodeDeploymentManifest(manifest), null, 2));
console.log("Packaged schema:", import.meta.resolve(
  "@astro-yandex-cloud/adapter/deployment-manifest.schema.json",
));
JS
```

The package exports its JSON Schema as
`@astro-yandex-cloud/adapter/deployment-manifest.schema.json`.
The
[Effect Schema source](https://github.com/kvazzie/astro-yandex-cloud-adapter/blob/main/packages/deployment-manifest/src/DeploymentManifest/Schema.ts)
and the packaged parser define version 1. Reject unknown schema
versions. Within version 1, tolerate unknown additive fields
while validating known fields and artifact references. Breaking
changes after first publication require a new schema version.

The parser returns a decoded
[_Deployment Manifest_](../../GLOSSARY.md#deployment-manifest)
whose selected [_Target_](../../GLOSSARY.md#target) is a numeric
`Targets` enum member. Use `encodeDeploymentManifest` before
serializing it: the encoded JSON keeps the established string
target names. `EncodedDeploymentManifestV1` describes that JSON;
`DeploymentManifestV1` describes the decoded value.

The build generates the JSON Schema from the Effect Schema that
also defines the TypeScript contract. Function Artifacts declare
deployment facts such as runtime and entrypoint. They omit
support claims, as agreed in
[#63](https://github.com/kvazzie/astro-yandex-cloud-adapter/issues/63).
Sharp and runtime image transformation remain experimental with
`install`; their status belongs in the adapter's Astro feature
declarations, documentation, and verification. Local
clean-install tests do not establish Yandex compatibility.

- `target` and `modifiers` record build provenance. They do not
  identify existing cloud resources. An
  `object-storage-functions` Static-only Build has an empty
  `artifacts.functions` array and needs no Function deployment.
- `artifacts.client` and `artifacts.functions[]` identify the
  actual Serving Artifacts by stable ID. Paths are relative to
  the Manifest directory. Each Function entry declares its
  runtime and entrypoint.
- Filesystem paths and `objectKey` values use relative,
  forward-slash-separated names. Absolute paths, backslashes,
  colons (including Windows drives), NUL, CR, LF, empty segments,
  and `.` or `..` segments are rejected. Object keys use the
  relative _Client Artifact_ filename plus the `base` prefix
  described below; arbitrary Object Storage key syntax is not
  supported. Preserve these strings without URL decoding.
- `routes.prerendered[]` maps page and endpoint URLs to concrete
  Object Storage keys and Client Artifact IDs.
  `routes.onDemand[]` records Astro patterns, route kinds, and
  Function Artifact IDs. Patterns are routing requirements, not
  filenames or separate Function entrypoints.
- `base` determines Object Storage placement. `assetsPrefix`,
  when present, preserves Astro's configured string or
  extension/fallback map. It does not collapse several asset
  origins into one or rewrite arbitrary `public/` references.
- `routes.notFound[]` records concrete explicit static 404
  scopes. With `recursive404`, nested scopes include completed
  dynamic `getStaticPaths` paths. `functionArtifactIds`, when
  present, names page Functions that contain rendered fallback
  copies. The build creates no synthetic 404 page.
- With the API Gateway Modifier, `gatewayTemplate.path` locates
  the generated OpenAPI template. Runtime builds without Gateway
  emit `directInvocation.requestTargetParameter`, the reserved
  parameter for restoring the original application `path?query`
  on a direct Function URL.

Enumerate all regular files recursively under the Client
Artifact, including hidden files. The Manifest deliberately has
no per-file inventory. For each relative filename, use that
filename as the key at `base: "/"`, or prepend the base without
its leading slash plus `/`. Do not prepend the base twice to the
already complete `routes.prerendered[].objectKey` values.

## Deploy the Client Artifact to Object Storage

This procedure applies to both Targets. It is **unverified in
Yandex Cloud**. Have an existing bucket and an existing
credentials profile with the required object permissions.
Configure
[AWS CLI for Yandex Object Storage](https://yandex.cloud/en/docs/storage/tools/aws-cli)
using a service account's static access key. These commands
assume that profile is selected by your environment. Public
website access, a private Gateway reader, CDN, TLS, and domain
setup remain yours.

### Initial upload and website configuration

After inspecting the Manifest, set these values. The example
places a build with `base: "/docs"` under `docs/`; add
`base: "/docs"` to your Astro configuration before building if
that is the URL prefix you want. For `base: "/"`, set
`BASE_PREFIX=''`.

```sh
BUCKET='your-existing-bucket'
CLIENT_DIR='dist/client'
BASE_PREFIX='docs/'

aws --endpoint-url https://storage.yandexcloud.net s3 cp \
  "$CLIENT_DIR/" "s3://$BUCKET/$BASE_PREFIX" \
  --recursive --no-follow-symlinks --dryrun
```

Check that the source is the Client Artifact, not all of `dist`,
then repeat without `--dryrun`. Recursive upload enumerates the
directory instead of relying on a page list. For `/docs`,
`client/index.html` becomes `docs/index.html`, and
`client/_astro/app.js` becomes `docs/_astro/app.js`. Keep
unrelated bucket objects.

AWS CLI guesses MIME types by extension. Verify HTML, JavaScript,
CSS, JSON, XML, SVG, text, and binary objects. Correct a wrong
guess by uploading that file with an explicit Content-Type, for
example:

```sh
aws --endpoint-url https://storage.yandexcloud.net s3 cp \
  "$CLIENT_DIR/index.html" "s3://$BUCKET/${BASE_PREFIX}index.html" \
  --content-type 'text/html; charset=utf-8'
```

Use an appropriate binary type, or `application/octet-stream`
when unknown. Review Content-Encoding separately if you introduce
precompressed files. Choose your own Cache-Control policy; the
adapter does not set one. See
[AWS upload options](https://docs.aws.amazon.com/cli/latest/reference/s3/cp.html).

For direct website hosting, use Object Storage's website endpoint
and configure its index document. The following command is for a
dedicated root-base website with an emitted root `404.html`:

```sh
aws --endpoint-url https://storage.yandexcloud.net s3 website "s3://$BUCKET" \
  --index-document index.html --error-document 404.html
```

The index document is a filename, not `docs/index.html`. For a
`/docs` build, keep `index.html` as the directory index and use
the actual error key such as `docs/404.html` if present. A
`/docs` build does not supply the bucket root's index page. If
there is no custom 404 file, omit `--error-document`. If Astro
emitted `404/index.html` or another key, use that actual key
instead. Follow
[Yandex's website setup](https://yandex.cloud/en/docs/storage/operations/hosting/setup).

The website endpoint resolves directory indexes and the
configured error document. An S3 object endpoint addresses object
keys directly; requesting `/docs/` there does not imply
`docs/index.html`. Explicit Gateway page mappings also use object
keys rather than website rules. Object Storage website settings
provide one bucket-level error document, not recursive Astro 404
scopes. Redirects, slash normalization, and extensionless URLs
require a matching user-owned hosting or routing configuration.

### Verify the deployed client

Check the object inventory and representative metadata:

```sh
aws --endpoint-url https://storage.yandexcloud.net s3 ls \
  "s3://$BUCKET/$BASE_PREFIX" --recursive
aws --endpoint-url https://storage.yandexcloud.net s3api head-object \
  --bucket "$BUCKET" --key "${BASE_PREFIX}index.html"
```

Set `PUBLIC_URL` to the actual website, CDN, or Gateway URL
including the base:

```sh
PUBLIC_URL='https://www.example.com/docs'
curl -i "$PUBLIC_URL/"
curl -i "$PUBLIC_URL/a-known-page/"
curl -i "$PUBLIC_URL/a-missing-page"
```

Use one of your real routes in place of `a-known-page`. Confirm
status, body, Content-Type, slash behavior, and the intended 404
body/status. Load the page in a browser and check generated
assets and `public/` files at their configured origins. A public
URL returning 403 usually needs access-policy investigation; it
does not establish that a custom 404 is working.

### Update and roll back the client

Before rebuilding, save the previous complete `dist` outside
`dist`, its application lockfile, deployed object-key inventory,
and hosting configuration. For example, `mkdir -p releases` then
`cp -a dist releases/previous-dist` preserves the current
artifacts when that destination does not already exist. Retain
old hashed assets for pages still in browsers or caches.

Build and preview the new release, inspect its Manifest, then
upload new assets before replacing HTML:

```sh
aws --endpoint-url https://storage.yandexcloud.net s3 cp \
  "$CLIENT_DIR/" "s3://$BUCKET/$BASE_PREFIX" \
  --recursive --no-follow-symlinks --exclude '*.html'
aws --endpoint-url https://storage.yandexcloud.net s3 cp \
  "$CLIENT_DIR/" "s3://$BUCKET/$BASE_PREFIX" \
  --recursive --no-follow-symlinks
```

Do not use `--delete` for a routine update. Updates are not
atomic, so coordinate Client, Function, and routing changes and
allow both releases' assets during the transition. Verify again
before retiring old assets.

For rollback, set `CLIENT_DIR` to the saved release's Client
Artifact and `BASE_PREFIX` to its Manifest base. Repeat
`s3 cp --recursive` without `--dryrun` to overwrite the changed
files, then restore the previous website/Gateway/CDN
configuration and verify again. Use `cp` rather than
timestamp-based `sync` so older rollback bytes are actually
uploaded. New-only page objects can still answer after rollback;
remove only keys identified by comparing the two saved release
inventories. Keep shared assets and unrelated bucket contents. S3
versioning can provide an additional recovery method if you
configured it beforehand; this procedure does not depend on it.

## Deploy a Function Artifact to Cloud Functions

This procedure is **unverified in Yandex Cloud**. Skip it when
`artifacts.functions` is empty. Use an existing Function per
emitted Function Artifact and
[an authenticated Yandex CLI profile](https://yandex.cloud/en/docs/cli/quickstart).
Deploy the single listed Function Artifact to one existing
Function. Use the Manifest's artifact path and entrypoint instead
of guessing a per-route resource mapping.

### Package and create a version

Set `FUNCTION_DIR` from the Manifest. Start with a fresh ZIP
outside that directory and put its contents at the archive root:

```sh
FUNCTION_DIR='dist/function' # Replace with this artifact's actual Manifest path.
FUNCTION_ID='your-existing-function-id'
FUNCTION_ARCHIVE="$PWD/function-release.zip"

# Run in a subshell; function-release.zip must not already exist.
(cd "$FUNCTION_DIR" && zip -r "$FUNCTION_ARCHIVE" .)
unzip -l "$FUNCTION_ARCHIVE"
```

The archive must contain root-level `index.js`, `package.json`,
every chunk and other generated file, and `package-lock.json` for
`install`. Do not wrap them in a `function/` directory. Package
the original generated source, not a disposable local
dependency-install directory.

Create a version using the Manifest runtime and entrypoint.
Memory and timeout below are example user choices, not inferred
requirements:

```sh
yc serverless function version create \
  --function-id "$FUNCTION_ID" \
  --runtime nodejs22 \
  --entrypoint index.handler \
  --memory 256m \
  --execution-timeout 10s \
  --source-path "$FUNCTION_ARCHIVE" \
  --environment APP_ENV=beta

yc serverless function version list --function-id "$FUNCTION_ID"
```

Wait for the version to become active. Record its version ID and
inspect build and dependency-installation logs. These flags
follow
[the current version-create reference](https://yandex.cloud/en/docs/cli/cli-ref/serverless/cli-ref/function/version/create).
Choose runtime service-account permissions only when the
application needs them.

Set application runtime configuration through version environment
variables and read it with `process.env`; use
[Lockbox-backed secrets](https://yandex.cloud/en/docs/functions/operations/function/lockbox-secret-transmit)
for sensitive values. Set the full required configuration on each
new version. Astro client-visible build variables belong to the
build and can be embedded in the Client Artifact, so they must
not contain secrets.

Use a named tag for traffic, not `$latest`. After inspecting the
created version, set a candidate tag and test through an existing
test Gateway or the constrained direct procedure below:

```sh
NEW_VERSION_ID='the-active-version-id'
yc serverless function version set-tag --id "$NEW_VERSION_ID" --tag candidate
```

Creating a version moves `$latest`; a named live tag lets you
verify a candidate without changing the live integration. Save
the previous live version ID first.

### Archive and invocation limits

Check
[Cloud Functions limits](https://yandex.cloud/en/docs/functions/concepts/limits)
for the selected upload method. The console ZIP limit is 3.5 MB.
For packages sourced from Object Storage, the compressed ZIP
limit is 128 MB and the expanded archive limit is 680 MB. CLI
`--source-path` accepts a directory or ZIP, but a local size
report does not prove upload acceptance. For a larger package,
upload the ZIP to your existing private source bucket and replace
`--source-path` with `--package-bucket-name` and
`--package-object-name`; follow
[Yandex's version upload procedure](https://yandex.cloud/en/docs/functions/operations/function/version-manage).

The invocation request/response JSON limit is 3.5 MB, including
event metadata and base64 expansion of binary bodies. Through
Gateway, its smaller 2.5 MB request/response limit also applies.
Check execution time, memory, concurrency,
dependency-installation limits, and folder quotas for your
application. None is proved by a successful build or a non-fatal
size warning.

### Verify, update, and roll back the function

Verify through the actual intended HTTPS ingress.
`yc serverless function invoke` uses raw invocation and does not
reproduce the normal HTTP event expected by the handler. Keep
HTTP transformation enabled; do not append `integration=raw` to a
Function URL. See
[Yandex invocation formats](https://yandex.cloud/en/docs/functions/concepts/function-invoke).

Exercise the routes in `routes.onDemand` through concrete URLs,
including dynamic and rest parameters and non-root `base`. Check
GET/POST, repeated query values, text and binary bodies,
redirects, empty responses, and errors. For Gateway apps, also
verify middleware, authenticated flows, incoming cookies,
multiple `Set-Cookie` responses, Actions, and server islands
where used. Inspect the Function logs and confirm the candidate
version handled the requests.

For an update, build and package a fresh artifact, create a new
version with all environment settings, then move `candidate` and
verify. Upload its Client Artifact and update the Gateway
routes/variables as needed. Promote by moving the live tag used
by your ingress:

```sh
yc serverless function version set-tag --id "$NEW_VERSION_ID" --tag live
```

For rollback, move that same tag back to the saved version:

```sh
PREVIOUS_VERSION_ID='the-saved-live-version-id'
yc serverless function version set-tag --id "$PREVIOUS_VERSION_ID" --tag live
```

Restore the matching Client Artifact and Gateway
specification/variables when they changed. Repeat the HTTPS
checks and confirm the version in logs. Preserve old versions and
source archives until the rollback window ends. Tag operations
follow
[Yandex's canary-release procedure](https://yandex.cloud/en/docs/functions/tutorials/canary-release).

## Route pages and endpoints through API Gateway

The handler supports **payload format `0.1` only**; formats `1.0`
and `2.0` are outside the beta contract. Gateway is required for
Actions, server islands, on-demand pages, and applications
needing incoming Cookie or Authorization headers. Runtime access
to the invocation is available as `Astro.locals.runtime.event`
and `Astro.locals.runtime.context`.

The request origin uses the incoming `Host` over HTTPS, falling
back to Astro `site` when Host is absent. `X-Forwarded-Host` and
`X-Forwarded-Proto` do not change that origin. Verify the actual
public host and form origin through your router.

### Template and user-supplied variables

With `apiGateway: true`, `gatewayTemplate.path` identifies the
generated JSON OpenAPI template relative to `yandex-cloud.json`.
Copy it for deployment customization and preserve its complete
route map. The template and Manifest come from the same
completed-build route plan, including injected and internal
routes. If the field is absent, this build has no generated
template.

Inspect `x-yc-apigateway.variables`. Every resource variable has
an invalid placeholder default. Supply an existing bucket and
storage-reader service account when static routes exist, plus a
Function ID and invocation service account for each referenced
Function Artifact. Variable descriptions name the artifact they
bind. The invocation account needs `functions.functionInvoker` on
the Function, and the storage reader needs access to the chosen
objects. Use the actual generated variable names rather than
inventing one shared Function ID. See
[Gateway variables](https://yandex.cloud/en/docs/api-gateway/concepts/extensions/parametrization),
[Function integration](https://yandex.cloud/en/docs/api-gateway/concepts/extensions/cloud-functions),
and
[Object Storage integration](https://yandex.cloud/en/docs/api-gateway/concepts/extensions/object-storage).

Prerendered pages and endpoints use exact URL-to-key mappings
from the Manifest. On-demand patterns point to their referenced
Function with `x-yc-apigateway-any-method` and
`payload_format_version: "0.1"`, leaving method handling to
Astro. Parameters and optional rest paths come from the actual
route map. Compound parameter segments or overlaps whose Astro
priority cannot be represented by Gateway fail the build with
guidance. All runtime routes use the same Function, where Astro
preserves their priority.

The template sets `ignoreTrailingSlashes: false`. Static pages
use their canonical URL under `trailingSlash: "always"` or
`"never"`; redirects for other spellings remain user-owned. With
`"ignore"`, both spellings map to the emitted object. On-demand
requests reach Astro for its slash behavior. Preserve generated
rest parameter names, which can encode priority over recursive
404 fallbacks.

The
[routing examples](https://github.com/kvazzie/astro-yandex-cloud-adapter/blob/main/docs/beta-routing.md#consume-the-template-in-a-deployment-program)
include a consumer that fills every declared variable from
existing Pulumi or SST resource outputs and selects a named
Function tag in a deployment copy. For an existing test Gateway,
apply that customized file:

```sh
GATEWAY_ID='your-existing-test-gateway-id'
GATEWAY_SPEC='dist/yandex-api-gateway.deployment.json'
yc serverless api-gateway update --id "$GATEWAY_ID" --spec "$GATEWAY_SPEC"
```

This is a user-run update, following
[the CLI reference](https://yandex.cloud/en/docs/cli/cli-ref/serverless/cli-ref/api-gateway/update).
The adapter does not update the Gateway. Review the copied
specification, supplied identifiers and permissions before
running the command. Cloud deployment remains unverified.

### Asset URLs, 404s, and Gateway limits

The template covers pages and endpoints, not asset delivery. Set
Astro `build.assetsPrefix` to your actual direct Object
Storage/CDN asset origin before building, and verify the
generated URLs. Account for the base prefix in that origin's
object placement. This setting affects Astro-generated asset
URLs, not arbitrary `public/` references. Root-relative
`/robots.txt`, public images, and other well-known paths need
your own URLs or routing arrangement. See
[Astro's assetsPrefix reference](https://docs.astro.build/en/reference/configuration-reference/#buildassetsprefix).
When using Astro's extension/fallback asset-prefix map, configure
and verify each origin; the Manifest preserves the map instead of
selecting one origin.

Select `recursive404: true` together with `apiGateway: true` for
recursive 404 handling under either Object Storage Target.
Explicit static 404 pages create scopes. Completed
`getStaticPaths` output creates concrete dynamic scopes, not
literal `[slug]` prefixes. Unknown URLs use the nearest ancestor
scope and return 404; a direct request to a nested 404 also
returns 404. Matched endpoints keep their own response, including
a 404 body. An unmatched `/api/...` URL uses the nearest page
fallback.

Custom 404 pages must be prerendered; on-demand 404 pages fail
the build. Page Functions retain rendered fallback HTML, and
their artifact IDs appear in the Manifest's
`functionArtifactIds`. Endpoint-only Functions do not become
general page or asset servers. Browser assets referenced by
fallback HTML still need the application's Object Storage/CDN
delivery. Without an explicit custom 404, the adapter does not
create one; the service or Astro uses its normal fallback.
Without recursive handling, only the explicit root scope
participates.

Gateway's specification limit is **3.5 MB**, and its
request/response limit is **2.5 MB**. Check the customized
template size and real payloads, including binary encoding
overhead. See
[Gateway limits](https://yandex.cloud/en/docs/api-gateway/concepts/limits).

Save the previous deployed specification and all variable values
before an update. Verify exact pages, runtime endpoints, internal
routes, missing pages, and direct asset URLs through the test
Gateway before changing live routing. For rollback, restore the
prior specification and variables with the same update command,
along with the matching Function live tag and Client Artifact.

## Constrained direct Function invocation

This workflow has local generated-handler and installed-package
checks and is **unverified in Yandex Cloud**. It supports only
stateless user-defined endpoints, including ordinary static forms
posting to those endpoints. **Astro Actions, server islands, and
on-demand pages require Gateway**, including stateless Astro
Actions. Builds without the API Gateway Modifier reject those
required routes.

Yandex direct HTTPS invocation removes incoming **Cookie and
Authorization** headers before the application receives the
event. Platform-level authorization does not make that
Authorization header visible to Astro. Arrange invocation
permissions on your existing Function according to your intended
public or private access; the adapter grants none. See
[header filtering](https://yandex.cloud/en/docs/functions/concepts/function-invoke#filter).

Read the reserved parameter name from
`directInvocation.requestTargetParameter`, not from a guessed
constant. Encode the entire original `path?query` once as its
value on the provider Function URL. Include the Astro base in
that path. A separate provider `tag` selects a version:

```js
// Use metadata from your direct endpoint build.
import { readFile } from "node:fs/promises";
import { parseDeploymentManifest } from "@astro-yandex-cloud/adapter/deployment-manifest";

const manifest = parseDeploymentManifest(
  JSON.parse(await readFile("dist/yandex-cloud.json", "utf8")),
);
const parameter =
  manifest.directInvocation?.requestTargetParameter;
if (!parameter)
  throw new Error(
    "This build has no direct invocation support.",
  );

const url = new URL(
  "https://functions.yandexcloud.net/YOUR_FUNCTION_ID",
);
url.searchParams.set("tag", "candidate");
url.searchParams.set(
  parameter,
  "/docs/api/echo?message=hello&item=1&item=2",
);
console.log(url.href);
```

`URLSearchParams` performs the outer encoding; do not pre-encode
its input. Keep the reserved parameter for routing rather than
application data. Appending `/docs/api/echo` to the provider
Function URL does not replace this mechanism.

Static form submissions require
`directOrigin: "https://www.example.com"` and a matching incoming
`Origin`. The runtime validates it before constructing the public
URL Astro sees. It rejects missing or untrusted form origins
with 403. Keep `security.checkOrigin` enabled; Astro `site` alone
does not authorize a direct form. `directOrigin` accepts only an
HTTP or HTTPS origin and is available only without Gateway.

Use the generated URL as an ordinary static form's action and
verify a real browser POST from the configured origin. Also test
rejection from a different origin, path/query restoration,
repeated values, text/binary responses, and the absence of
incoming Cookie and Authorization. This is a stateless endpoint
form, not an Astro Action. Select a named version tag and use the
Function update/rollback procedure above.

## Limitations and support

The
[domain error catalogue](https://github.com/kvazzie/astro-yandex-cloud-adapter/blob/main/docs/domain-errors.md)
explains build failures, rejected Manifests and Function
requests, corrective actions, and warnings that allow the build
to continue.

- Runtime filesystem assets not discovered by Astro/Vite need
  application-owned packaging and verification. A Function does
  not become a general static-file server for the Client
  Artifact.
- Bundle builds cannot run native dependencies. `install` does
  not establish Sharp compatibility, even if a local native
  install succeeds.
- Multi-domain i18n is unsupported. Serverless Containers are not
  an implemented Target in this package.
- The adapter supplies no cache policy, resource handles,
  credentials, IAM configuration, deployment commands, or
  permission to allocate resources.
- Real Object Storage website behavior and the Function Runtime
  Bridge's cloud conformance remain release gates. No stable or
  supported Sharp claim follows from these instructions.

Use
[this repository's GitHub Issues](https://github.com/kvazzie/astro-yandex-cloud-adapter/issues)
for support. Include adapter, Astro, and build Node versions,
Target, dependency strategy, Manifest, and a minimal
reproduction. Remove credentials and private application data
before sharing logs or configuration. There is no response-time
commitment.
