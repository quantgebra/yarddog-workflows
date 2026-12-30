import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
    extractNodePackageDependencies,
    extractWorkspaceOciDependencies,
    parseNugetPackagesLockJson,
    parseUvLockDependencies,
} from "../scripts/packrat-lockfiles.mjs";

const SAMPLE_PNPM_LOCK = `lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      vitest:
        specifier: ^5.1.2
        version: 5.1.2

  pkg-core:
    dependencies:
      zod:
        specifier: ^4.6.5
        version: 4.6.7

  pkg-server:
    dependencies:
      '@quantgebra/pkg-core':
        specifier: workspace:*
        version: link:../pkg-core
      '@mikro-orm/postgresql':
        specifier: ^7.2.15
        version: 7.2.16(@mikro-orm/core@7.2.16)
    devDependencies:
      vitest:
        specifier: ^5.1.2
        version: 5.1.2

packages:

  '@mikro-orm/core@7.2.16':
    resolution: {integrity: sha512-core==}

  '@mikro-orm/postgresql@7.2.16':
    resolution: {integrity: sha512-pg==}

  kysely@0.29.10:
    resolution: {integrity: sha512-kysely==}

  vitest@5.1.2:
    resolution: {integrity: sha512-vitest==}

  zod@4.6.7:
    resolution: {integrity: sha512-zod==}

snapshots:

  '@mikro-orm/core@7.2.16': {}

  '@mikro-orm/postgresql@7.2.16(@mikro-orm/core@7.2.16)':
    dependencies:
      '@mikro-orm/core': 7.2.16
      kysely: 0.29.10

  kysely@0.29.10: {}

  vitest@5.1.2: {}

  zod@4.6.7: {}
`;

const SAMPLE_UV_LOCK = `version = 1
requires-python = ">=3.12"

[[package]]
name = "barnowl-service"
version = "0.1.0"
source = { virtual = "." }
dependencies = [
    { name = "httpx" },
]

[package.dev-dependencies]
dev = [
    { name = "pytest" },
]

[[package]]
name = "httpx"
version = "0.27.2"
source = { registry = "https://pypi.org/simple" }
dependencies = [
    { name = "anyio" },
]
sdist = { url = "https://files.pythonhosted.org/httpx-0.27.2.tar.gz", hash = "sha256:httpxhash" }

[[package]]
name = "anyio"
version = "4.6.0"
source = { registry = "https://pypi.org/simple" }
wheels = [
    { url = "https://files.pythonhosted.org/anyio-4.6.0.whl", hash = "sha256:anyiohash" },
]

[[package]]
name = "pytest"
version = "8.3.3"
source = { registry = "https://pypi.org/simple" }
sdist = { url = "https://files.pythonhosted.org/pytest-8.3.3.tar.gz", hash = "sha256:pytesthash" }
`;

const SAMPLE_NUGET_LOCK = {
    version: 1,
    dependencies: {
        "net8.0": {
            "Newtonsoft.Json": {
                type: "Direct",
                requested: "[13.0.3, )",
                resolved: "13.0.3",
                contentHash: "newtonsofthash==",
            },
            "Microsoft.Extensions.Logging.Abstractions": {
                type: "Transitive",
                resolved: "8.0.1",
                contentHash: "logginghash==",
            },
            "Sibling.Project": {
                type: "Project",
            },
        },
    },
};

test("extractNodePackageDependencies resolves pnpm workspace links, peer suffixes, transitive deps, and excludes devDependencies", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "yarddog-lockfiles-test-"));
    try {
        fs.writeFileSync(path.join(tempDir, "pnpm-lock.yaml"), SAMPLE_PNPM_LOCK, "utf8");
        fs.mkdirSync(path.join(tempDir, "pkg-core"), { recursive: true });
        fs.mkdirSync(path.join(tempDir, "pkg-server"), { recursive: true });
        fs.writeFileSync(
            path.join(tempDir, "pkg-core", "package.json"),
            JSON.stringify({ name: "@quantgebra/pkg-core", version: "0.4.12" }),
            "utf8",
        );
        fs.writeFileSync(
            path.join(tempDir, "pkg-server", "package.json"),
            JSON.stringify({ name: "@quantgebra/pkg-server", version: "0.4.12" }),
            "utf8",
        );

        const stamped = new Map([
            ["pkg-core", "0.4.12"],
            ["pkg-server", "0.4.12"],
        ]);
        const serverDeps = extractNodePackageDependencies({
            repoRoot: tempDir,
            packageDir: "pkg-server",
            stampedVersionByDir: stamped,
        });

        assert.deepEqual(serverDeps, [
            {
                ecosystem: "npm",
                name: "@mikro-orm/postgresql",
                version: "7.2.16",
                isDirect: true,
                integrity: "sha512-pg==",
            },
            {
                ecosystem: "npm",
                name: "@quantgebra/pkg-core",
                version: "0.4.12",
                isDirect: true,
            },
            {
                ecosystem: "npm",
                name: "@mikro-orm/core",
                version: "7.2.16",
                isDirect: false,
                integrity: "sha512-core==",
            },
            {
                ecosystem: "npm",
                name: "kysely",
                version: "0.29.10",
                isDirect: false,
                integrity: "sha512-kysely==",
            },
            {
                ecosystem: "npm",
                name: "zod",
                version: "4.6.7",
                isDirect: false,
                integrity: "sha512-zod==",
            },
        ]);
    }
    finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("parseUvLockDependencies and parseNugetPackagesLockJson extract runtime closures and skip dev/project entries", () => {
    const uvDeps = parseUvLockDependencies(SAMPLE_UV_LOCK);
    assert.deepEqual(uvDeps, [
        {
            ecosystem: "pypi",
            name: "httpx",
            version: "0.27.2",
            isDirect: true,
            integrity: "sha256:httpxhash",
        },
        {
            ecosystem: "pypi",
            name: "anyio",
            version: "4.6.0",
            isDirect: false,
            integrity: "sha256:anyiohash",
        },
    ]);

    const nugetDeps = parseNugetPackagesLockJson(SAMPLE_NUGET_LOCK);
    assert.deepEqual(nugetDeps, [
        {
            ecosystem: "nuget",
            name: "Newtonsoft.Json",
            version: "13.0.3",
            isDirect: true,
            integrity: "sha512-newtonsofthash==",
        },
        {
            ecosystem: "nuget",
            name: "Microsoft.Extensions.Logging.Abstractions",
            version: "8.0.1",
            isDirect: false,
            integrity: "sha512-logginghash==",
        },
    ]);
});

test("extractWorkspaceOciDependencies merges multi-ecosystem lockfiles in a polyglot workspace", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "yarddog-oci-lockfiles-test-"));
    try {
        fs.writeFileSync(path.join(tempDir, "pnpm-lock.yaml"), SAMPLE_PNPM_LOCK, "utf8");
        fs.writeFileSync(path.join(tempDir, "uv.lock"), SAMPLE_UV_LOCK, "utf8");
        fs.mkdirSync(path.join(tempDir, "src", "Api"), { recursive: true });
        fs.writeFileSync(
            path.join(tempDir, "src", "Api", "packages.lock.json"),
            JSON.stringify(SAMPLE_NUGET_LOCK),
            "utf8",
        );

        const deps = extractWorkspaceOciDependencies({
            repoRoot: tempDir,
            releaseVersion: "1.2.3",
        });

        assert.ok(deps.some((d) => d.ecosystem === "npm" && d.name === "@quantgebra/pkg-core" && d.version === "1.2.3"));
        assert.ok(deps.some((d) => d.ecosystem === "pypi" && d.name === "httpx" && d.version === "0.27.2"));
        assert.ok(deps.some((d) => d.ecosystem === "nuget" && d.name === "Newtonsoft.Json" && d.version === "13.0.3"));
        assert.ok(!deps.some((d) => d.name === "vitest"));
        assert.ok(!deps.some((d) => d.name === "pytest"));
    }
    finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});
