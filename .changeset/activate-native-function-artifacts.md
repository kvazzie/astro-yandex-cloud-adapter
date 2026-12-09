---
"@astro-yandex-cloud/adapter": patch
---

Prepare the Function Artifact from Astro's completed build.
Runtime dependencies are discovered with `@vercel/nft`. Install
mode pins exact npm and pnpm versions with their sources and
delivers opted-in local packages as archives. Bundle mode rejects
unresolved package imports, application files the server reads
from outside its output, and an image endpoint that would
transform images with Sharp. Preparation plans every filesystem
change before applying any, wraps the handler, writes package
metadata and scoped 404 handling, and adds the image endpoint
when a selected page renders images at runtime.
