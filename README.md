# `quantgebra/yarddog-workflows`

Reusable GitHub Actions workflows and composite actions for **build-once OCI & package staging**, **PackRat & GHCR publishing**, **YardDog release registration**, and **byte-for-byte OIDC public-release promotion** across [Quantgebra](https://github.com/quantgebra) (open-source) and private repositories.

## Architecture Overview

1. **Each repository runs its own local `verify` job** (`ci.yaml`) on `pull_request` and `push` to `main` (typecheck, layer checks, SQLite/PostgreSQL tests, build), using:
   - [`.github/actions/setup-packrat-npm`](./.github/actions/setup-packrat-npm/action.yml) to resolve first-party `@quantgebra/*` npm packages from PackRat without committing private registry URLs into `.npmrc` or `pnpm-lock.yaml`.
   - [`.github/actions/setup-packrat-pypi`](./.github/actions/setup-packrat-pypi/action.yml) to configure an isolated `0600` `PIP_CONFIG_FILE` (and `UV_EXTRA_INDEX_URL`) pointing `pip` and `uv` at PackRat's PEP 503 simple index (`/pypi/<repo>/simple/`) without touching workspace files.
2. **Stage packages once into PackRat on `main`:**
   - [`publish-packages.yaml`](./.github/workflows/publish-packages.yaml) computes a monotonic SemVer `<major>.<minor>.<patch>` version (above both PackRat and `npmjs.org`), packs workspace tarballs, extracts each package's exact lockfile-resolved runtime dependencies (`pnpm-lock.yaml` / `package-lock.json`), and commits them atomically in one PackRat transaction with sealed GitHub build provenance.
   - [`publish-pypi.yaml`](./.github/workflows/publish-pypi.yaml) computes a monotonic `<major>.<minor>.<patch>` version (above PackRat `/pypi/<repo>/simple/` and optionally `pypi.org`), stamps `[project]` or `[tool.poetry]` versions and pins workspace sibling path/version dependencies to `==<version>`, builds wheels and sdists (`python -m build`), extracts each package's runtime dependency closure from `poetry.lock` / `uv.lock`, uploads all distributions via Twine into a single PackRat transaction (`/transactions/<id>/pypi/<repo>/`), and commits atomically.
3. **Decoupled OCI Build &rarr; Publish (PackRat and/or GHCR) &rarr; YardDog Release:**
   - [`build-oci.yaml`](./.github/workflows/build-oci.yaml) builds the container image **once** via BuildKit (`docker/build-push-action@v6`), optionally mounting PackRat BuildKit secrets `--secret id=npmrc` and `--secret id=pipconf`, cryptographically verifies the resulting OCI Image Layout (`oci-image.tar`), captures exact resolved runtime dependencies from workspace lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `uv.lock`, `poetry.lock`, `packages.lock.json`) into `oci-metadata.json`, and uploads a 1-day workflow artifact (`upload_artifact: false` on PR dry-builds so every PR validates the `Dockerfile` without pushing anywhere).
   - [`publish-oci-packrat.yaml`](./.github/workflows/publish-oci-packrat.yaml) downloads the pre-built OCI Image Layout artifact, opens an isolated PackRat OCI transaction, pushes the exact pre-built blobs and manifest/index DAG in 16 MiB chunks into `/v2/transactions/<txn_id>/<oci_repository>`, attaches the build-time lockfile dependency graph + GitHub provenance, and commits atomically (cancelling on failure).
   - [`publish-oci-ghcr.yaml`](./.github/workflows/publish-oci-ghcr.yaml) downloads the **exact same** pre-built OCI Image Layout artifact and pushes it verbatim to `ghcr.io/<owner>/<image>` (via `GITHUB_TOKEN` with `packages: write` or an explicit `REGISTRY_TOKEN`), guaranteeing **bit-for-bit identical `sha256:…` digests** across PackRat and GHCR with zero second Docker build.
   - [`create-yarddog-release.yaml`](./.github/workflows/create-yarddog-release.yaml) registers a `sha256:…`-pinned release in YardDog (`/api/releases`, idempotent on `409` re-runs) and optionally queues a deployment (`/api/deployments`) — cleanly decoupled so it can run after `publish-oci-packrat.yaml`, `publish-oci-ghcr.yaml`, `publish-packages.yaml`, or `publish-pypi.yaml`.
4. **Promote exact verified bytes to public registries (`promote.yaml`):**
   - [`promote-release.yaml`](./.github/workflows/promote-release.yaml) (triggered manually via `workflow_dispatch` or automatically by PackRat's GitHub App lifecycle cascade) downloads exact `.tgz` npm tarballs and/or `.whl`/`.tar.gz` Python distributions from PackRat, verifies cryptographic digests (SHA-512/SHA-1 for npm, SHA-256 for PyPI), publishes them to `npmjs.org` (`--provenance`) and/or `pypi.org` via **GitHub Actions OIDC Trusted Publishing** (zero long-lived publish tokens), copies OCI manifests byte-for-byte to `ghcr.io` with `crane copy`, and cuts Git tag `v<version>` + GitHub Release notes.

## Required Organization / Repository Variables & Secrets

Configure once at the GitHub organization level (URLs may be stored as either Actions **Variables** `vars.*` or **Secrets** `secrets.*`):

| Name | Kind | Used By | Purpose |
| :--- | :--- | :--- | :--- |
| `PACKRAT_URL` | Variable or Secret | `setup-packrat-npm`, `setup-packrat-pypi`, `publish-packages`, `publish-pypi`, `build-oci`, `publish-oci-packrat`, `promote-release` | Base HTTP(S) origin of your PackRat server (automatically masked with `::add-mask::`, including its hostname, in public CI logs). |
| `PACKRAT_OCI_REGISTRY` | Variable or Secret *(optional)* | `publish-oci-packrat`, `promote-release` | Dedicated OCI registry `host[:port]` when PackRat OCI is served on a subdomain separate from `PACKRAT_URL` (defaults to `PACKRAT_URL` host). |
| `PACKRAT_API_KEY` | Secret | `setup-packrat-npm`, `setup-packrat-pypi`, `publish-packages`, `publish-pypi`, `build-oci`, `publish-oci-packrat`, `promote-release` | PackRat upload client API key with `publish` on `/npm/main`, `/pypi/main`, and/or `/oci/main` (or a read-only personal/ceiling key for `build-oci` and `promote-release`). |
| `YARDDOG_URL` | Variable or Secret *(optional)* | `create-yarddog-release` | Base HTTP(S) origin of your YardDog server for automatic release registration (masked in logs). |
| `YARDDOG_API_KEY` | Secret *(optional)* | `create-yarddog-release` | YardDog service-account API key (`yd_…`) with `deploy` permission on the target project. |

> **OIDC Trusted Publishing setup:**
> - **npm (`npmjs.com`):** Configure Trusted Publishing on each public `@quantgebra/*` package to trust `<org>/<repo>` with workflow filename **`promote.yaml`**.
> - **PyPI (`pypi.org`):** Configure a Trusted Publisher on each public Python project to trust `<org>/<repo>` with workflow filename **`promote.yaml`**. Both caller and callee must declare `permissions: id-token: write`.

## BuildKit Secret Mounts in Dockerfiles

When building images with [`build-oci.yaml`](./.github/workflows/build-oci.yaml), mount `npmrc` or `pipconf` inside `RUN` steps so PackRat credentials are never baked into image layers or `docker history`:

```dockerfile
# Node / pnpm
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=false \
    NPM_CONFIG_USERCONFIG=/root/.npmrc pnpm install --frozen-lockfile

# Python / pip
RUN --mount=type=secret,id=pipconf,target=/etc/pip.conf,required=false \
    pip install --no-cache-dir my-internal-package==0.1.14
```

## Stamping `BUILD_VERSION` into Server Images & Packages (`build-info.json`)

Because Git manifests (`package.json` / `pyproject.toml`) carry only the `<major>.<minor>.0` series anchor while CI mints monotonic `<major>.<minor>.<patch>` versions at publish time, never hardcode a runtime version string in application source code:

1. **Packages (`publish-packages.yaml` / `publish-pypi.yaml`)**: Pass `build_info_path: "<server-pkg>/build-info.json"`, list `/<server-pkg>/build-info.json` in `.gitignore`, and include `"build-info.json"` in `<server-pkg>/package.json` `"files"` so published tarballs/wheels include `{ "version", "commit", "builtAt" }`.
2. **Containers (`build-oci.yaml`)**: `build-oci.yaml` automatically passes `--build-arg BUILD_VERSION=...`, `BUILD_COMMIT=...`, and `BUILD_TIME=...` to BuildKit. Capture them in your `Dockerfile` *after* the compile/install layer (so patch bumps do not invalidate compile caches), write `build-info.json` when `BUILD_VERSION` is non-empty, and copy it into the runtime image:

```dockerfile
# Node / TypeScript builder stage (after `pnpm run build && pnpm prune --prod`)
ARG BUILD_VERSION=""
ARG BUILD_COMMIT=""
ARG BUILD_TIME=""
RUN node ./tools/write-build-info.mjs ./my-server/build-info.json

# Runtime stage
COPY --from=builder /app/my-server/package.json /app/my-server/build-info.json* ./my-server/
```

At runtime, read `build-info.json` when present (falling back to `<manifest-version>-dev` in unstamped local runs) and expose that single version across the Web UI brand subtitle, `/health` (or `/api/health`), and MCP `initialize` `serverInfo.version`.

## License

Apache-2.0 — see [`LICENSE`](./LICENSE).
