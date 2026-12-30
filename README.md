# `quantgebra/yarddog-workflows`

Reusable GitHub Actions workflows and composite actions for **build-once PackRat staging** and **byte-for-byte OIDC public-release promotion** across [Quantgebra](https://github.com/quantgebra) (open-source) and private repositories.

## Architecture Overview

1. **Each repository runs its own local `verify` job** (`ci.yaml`) on `pull_request` and `push` to `main` (typecheck, layer checks, SQLite/PostgreSQL tests, build), using:
   - [`.github/actions/setup-packrat-npm`](./.github/actions/setup-packrat-npm/action.yml) to resolve first-party `@quantgebra/*` npm packages from PackRat without committing private registry URLs into `.npmrc` or `pnpm-lock.yaml`.
   - [`.github/actions/setup-packrat-pypi`](./.github/actions/setup-packrat-pypi/action.yml) to configure an isolated `0600` `PIP_CONFIG_FILE` (and `UV_EXTRA_INDEX_URL`) pointing `pip` and `uv` at PackRat's PEP 503 simple index (`/pypi/<repo>/simple/`) without touching workspace files.
2. **Build once into PackRat on `main`:**
   - [`publish-packages.yaml`](./.github/workflows/publish-packages.yaml) computes a monotonic SemVer `<major>.<minor>.<patch>` version (above both PackRat and `npmjs.org`), packs workspace tarballs, extracts each package's exact lockfile-resolved runtime dependencies (`pnpm-lock.yaml` / `package-lock.json`), and commits them atomically in one PackRat transaction with sealed GitHub build provenance.
   - [`publish-pypi.yaml`](./.github/workflows/publish-pypi.yaml) computes a monotonic `<major>.<minor>.<patch>` version (above PackRat `/pypi/<repo>/simple/` and optionally `pypi.org`), stamps `[project]` or `[tool.poetry]` versions and pins workspace sibling path/version dependencies to `==<version>`, builds wheels and sdists (`python -m build`), extracts each package's runtime dependency closure from `poetry.lock` / `uv.lock`, uploads all distributions via Twine into a single PackRat transaction (`/transactions/<id>/pypi/<repo>/`), and commits atomically.
   - [`publish-oci.yaml`](./.github/workflows/publish-oci.yaml) opens a PackRat OCI staging transaction, builds and pushes the container image into `${oci_registry}/transactions/${txn_id}/${oci_repository}` (exposing BuildKit secrets `--secret id=npmrc` and `--secret id=pipconf` so credentials never touch image layers), attaches exact resolved runtime dependencies from workspace lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `uv.lock`, `poetry.lock`, `packages.lock.json`), commits the transaction atomically (cancelling on build failure), and then optionally registers/deploys the `sha256:…`-pinned release in YardDog.
3. **Promote exact verified bytes to public registries (`promote.yaml`):**
   - [`promote-release.yaml`](./.github/workflows/promote-release.yaml) (triggered manually via `workflow_dispatch` or automatically by PackRat's GitHub App lifecycle cascade) downloads exact `.tgz` npm tarballs and/or `.whl`/`.tar.gz` Python distributions from PackRat, verifies cryptographic digests (SHA-512/SHA-1 for npm, SHA-256 for PyPI), publishes them to `npmjs.org` (`--provenance`) and/or `pypi.org` via **GitHub Actions OIDC Trusted Publishing** (zero long-lived publish tokens), copies OCI manifests byte-for-byte to `ghcr.io` with `crane copy`, and cuts Git tag `v<version>` + GitHub Release notes.

## Required Organization / Repository Variables & Secrets

Configure once at the GitHub organization level (URLs may be stored as either Actions **Variables** `vars.*` or **Secrets** `secrets.*`):

| Name | Kind | Used By | Purpose |
| :--- | :--- | :--- | :--- |
| `PACKRAT_URL` | Variable or Secret | `setup-packrat-npm`, `setup-packrat-pypi`, `publish-packages`, `publish-pypi`, `publish-oci`, `promote-release` | Base HTTP(S) origin of your PackRat server (automatically masked with `::add-mask::`, including its hostname, in public CI logs). |
| `PACKRAT_OCI_REGISTRY` | Variable or Secret *(optional)* | `publish-oci`, `promote-release` | Dedicated OCI registry `host[:port]` when PackRat OCI is served on a subdomain separate from `PACKRAT_URL` (defaults to `PACKRAT_URL` host). |
| `PACKRAT_API_KEY` | Secret | `setup-packrat-npm`, `setup-packrat-pypi`, `publish-packages`, `publish-pypi`, `publish-oci`, `promote-release` | PackRat upload client API key with `publish` on `/npm/main`, `/pypi/main`, and/or `/oci/main` (or a read-only personal/ceiling key for `promote-release`). |
| `YARDDOG_URL` | Variable or Secret *(optional)* | `publish-oci` | Base HTTP(S) origin of your YardDog server for automatic release registration (masked in logs). |
| `YARDDOG_API_KEY` | Secret *(optional)* | `publish-oci` | YardDog service-account API key (`yd_…`) with `deploy` permission on the target project. |

> **OIDC Trusted Publishing setup:**
> - **npm (`npmjs.com`):** Configure Trusted Publishing on each public `@quantgebra/*` package to trust `<org>/<repo>` with workflow filename **`promote.yaml`**.
> - **PyPI (`pypi.org`):** Configure a Trusted Publisher on each public Python project to trust `<org>/<repo>` with workflow filename **`promote.yaml`**. Both caller and callee must declare `permissions: id-token: write`.

## BuildKit Secret Mounts in Dockerfiles

When building images with [`publish-oci.yaml`](./.github/workflows/publish-oci.yaml), mount `npmrc` or `pipconf` inside `RUN` steps so PackRat credentials are never baked into image layers or `docker history`:

```dockerfile
# Node / pnpm
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc \
    pnpm install --frozen-lockfile

# Python / pip
RUN --mount=type=secret,id=pipconf,target=/etc/pip.conf \
    pip install --no-cache-dir my-internal-package==0.1.14
```

## License

Apache-2.0 — see [`LICENSE`](./LICENSE).
