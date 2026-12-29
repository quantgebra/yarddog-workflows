# `quantgebra/yarddog-workflows`

Reusable GitHub Actions workflows and composite actions for **build-once PackRat staging** and **byte-for-byte OIDC public-release promotion** across [Quantgebra](https://github.com/quantgebra) (open-source) and private repositories.

## Architecture Overview

1. **Each repository runs its own local `verify` job** (`ci.yaml`) on `pull_request` and `push` to `main` (typecheck, layer checks, SQLite/PostgreSQL tests, build), using [`.github/actions/setup-packrat-npm`](./.github/actions/setup-packrat-npm/action.yml) to resolve first-party `@quantgebra/*` packages from PackRat without committing private registry URLs into `.npmrc` or `pnpm-lock.yaml`.
2. **Build once into PackRat on `main`:**
   - [`publish-packages.yaml`](./.github/workflows/publish-packages.yaml) computes a monotonic SemVer `<major>.<minor>.<patch>` version (above both PackRat and `npmjs.org`), packs workspace tarballs, and commits them atomically in one PackRat transaction with full GitHub build provenance.
   - [`publish-oci.yaml`](./.github/workflows/publish-oci.yaml) builds and pushes the matching OCI container image to PackRat (using BuildKit `--secret id=npmrc` so credentials never touch image layers), records OCI build provenance, and optionally registers the `sha256:…`-pinned release in YardDog.
3. **Promote exact verified bytes to public registries (`promote.yaml`):**
   - [`promote-release.yaml`](./.github/workflows/promote-release.yaml) (triggered manually via `workflow_dispatch` or automatically by PackRat's GitHub App lifecycle cascade) downloads the exact `.tgz` tarballs from PackRat, verifies SHA-512 Subresource Integrity and SHA-1 `shasum`, publishes them to `npmjs.org` via **GitHub Actions OIDC Trusted Publishing (`--provenance`)** (zero `NPM_TOKEN`), copies OCI manifests byte-for-byte to `ghcr.io` with `crane copy`, and cuts Git tag `v<version>` + GitHub Release notes.

## Required Organization / Repository Variables & Secrets

Configure once at the GitHub organization level (URLs may be stored as either Actions **Variables** `vars.*` or **Secrets** `secrets.*`):

| Name | Kind | Used By | Purpose |
| :--- | :--- | :--- | :--- |
| `PACKRAT_URL` | Variable or Secret | `setup-packrat-npm`, `publish-packages`, `publish-oci`, `promote-release` | Base HTTP(S) origin of your PackRat server (automatically masked with `::add-mask::`, including its hostname, in public CI logs). |
| `PACKRAT_OCI_REGISTRY` | Variable or Secret *(optional)* | `publish-oci`, `promote-release` | Dedicated OCI registry `host[:port]` when PackRat OCI is served on a subdomain separate from `PACKRAT_URL` (defaults to `PACKRAT_URL` host). |
| `PACKRAT_API_KEY` | Secret | `setup-packrat-npm`, `publish-packages`, `publish-oci`, `promote-release` | PackRat service-account API key (`pr_…`) with `publish` on `/npm/main` and `/oci/main` (or a read-only ceiling key for `promote-release`). |
| `YARDDOG_URL` | Variable or Secret *(optional)* | `publish-oci` | Base HTTP(S) origin of your YardDog server for automatic release registration (masked in logs). |
| `YARDDOG_API_KEY` | Secret *(optional)* | `publish-oci` | YardDog service-account API key (`yd_…`) with `deploy` permission on the target project. |

> **npm OIDC Trusted Publishing setup:** On `npmjs.com`, configure Trusted Publishing on each public `@quantgebra/*` package to trust `<org>/<repo>` with workflow filename **`promote.yaml`** (npm validates the caller workflow filename in the package's own repository, and both caller and callee declare `permissions: id-token: write`).

## License

Apache-2.0 — see [`LICENSE`](./LICENSE).
