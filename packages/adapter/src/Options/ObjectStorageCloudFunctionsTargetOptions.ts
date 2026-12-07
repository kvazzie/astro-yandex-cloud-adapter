import {
	Targets,
	TargetSchema,
} from "@astro-yandex-cloud/deployment-manifest/v1/target-encoding";
import * as S from "effect/Schema";

import {
	optionalLiteralWithDefault,
	optionalWithDefault,
} from "./.schemaHelpers.ts";

const directOriginMessage =
	"directOrigin must be an explicit HTTP or HTTPS origin without a path, credentials, query, or fragment.";

const directOriginSchema = S.String.pipe(
	// URL parsing normalizes `/a/..` to `/`, so the written form is checked first.
	S.filter(
		(origin) =>
			/^https?:\/\/[^/?#\\\s]+\/?$/i.test(origin) ||
			directOriginMessage,
	),
	S.compose(S.URL),
	S.filter(
		(origin) =>
			((origin.protocol === "https:" ||
				origin.protocol === "http:") &&
				!origin.username &&
				!origin.password &&
				// An empty `?` or `#` leaves search and hash empty but stays in href.
				origin.href === `${origin.origin}/`) ||
			directOriginMessage,
	),
	S.brand("HttpOrigin"),
);

const objectStorageCloudFunctionsTargetOptionsDefaultValues = {
	target: "object-storage-functions",
	dependencyStrategy: "bundle",
	includeLocal: false,
	includeDependencies: [] as string[],
	functions: "shared",
	apiGateway: false,
	recursive404: false,
};

export const ObjectStorageCloudFunctionsTargetOptions = S.extend(
	S.Struct({
		target: S.compose(
			S.Literal("object-storage-functions"),
			TargetSchema,
		).pipe(
			S.filter(
				(
					target,
				): target is Targets.ObjectStorageCloudFunctionsTarget =>
					target === Targets.ObjectStorageCloudFunctionsTarget,
			),
		),
		dependencyStrategy: optionalWithDefault(
			S.Literal("bundle", "install"),
			objectStorageCloudFunctionsTargetOptionsDefaultValues.dependencyStrategy,
		),
		includeLocal: optionalWithDefault(S.Boolean, false),
		// Packages that dependency tracing cannot see; see ADR 0011.
		includeDependencies: optionalWithDefault(
			S.Array(S.String.pipe(S.minLength(1))),
			[],
		),
		functions: optionalWithDefault(
			S.Literal("shared"),
			objectStorageCloudFunctionsTargetOptionsDefaultValues.functions,
		),
	}),
	S.Union(
		S.Struct({
			apiGateway: S.Literal(true),
			recursive404: optionalWithDefault(
				S.Boolean,
				objectStorageCloudFunctionsTargetOptionsDefaultValues.recursive404,
			),
		}),
		S.Struct({
			apiGateway: optionalLiteralWithDefault(false),
			recursive404: optionalLiteralWithDefault(false),
			directOrigin: S.optional(directOriginSchema),
		}),
	),
).pipe(
	S.filter(
		(options) =>
			!options.includeLocal ||
			options.dependencyStrategy === "install" ||
			"includeLocal requires dependencyStrategy: install.",
	),
	S.filter(
		(options) =>
			options.includeDependencies.length === 0 ||
			options.dependencyStrategy === "install" ||
			"includeDependencies requires dependencyStrategy: install.",
	),
	S.annotations({ parseOptions: { onExcessProperty: "error" } }),
);

S.decodeUnknownSync(ObjectStorageCloudFunctionsTargetOptions)(
	objectStorageCloudFunctionsTargetOptionsDefaultValues,
);
