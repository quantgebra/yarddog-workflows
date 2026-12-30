import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
    appendGithubOutput,
    cancelPackratTransaction,
    commitPackratTransaction,
    githubProvenanceFromEnv,
    maskSecret,
    maskUrl,
    normalizeOrigin,
    startPackratTransaction,
    updatePackratTransactionMetadata,
    writePackratNpmrc,
} from "./packrat-common.mjs";
import { extractNodePackageDependencies } from "./packrat-lockfiles.mjs";

const REPO_ROOT = process.cwd();
const SEMVER_SERIES_REGEXP = /^(\d+)\.(\d+)\.(\d+)/;

// =====================================================================================================================
// computes monotonic <major>.<minor>.<patch>, packs workspace tarballs, attaches provenance + lockfile dependencies,
// and commits them atomically in one PackRat transaction
async function main() {
    if (process.env.GITHUB_ACTIONS !== "true") {
        throw new Error("Refusing to run outside GitHub Actions.");
    }

    const rawPackratUrl = (process.env.PACKRAT_URL ?? "").trim();
    const apiKey = (process.env.PACKRAT_API_KEY ?? "").trim();
    maskUrl(rawPackratUrl);
    maskSecret(apiKey);

    const packratOrigin = normalizeOrigin(rawPackratUrl, "PACKRAT_URL");

    if (apiKey === "") {
        throw new Error("Missing required PACKRAT_API_KEY secret.");
    }

    const npmRepository = (process.env.PACKRAT_NPM_REPOSITORY ?? "main").trim() || "main";
    const scope = (process.env.PACKRAT_NPM_SCOPE ?? "@quantgebra").trim() || "@quantgebra";
    const packageDirs = parseList(process.env.PACKAGES ?? "");

    if (packageDirs.length === 0) {
        throw new Error("PACKAGES input must list at least one workspace package directory.");
    }

    const versionManifestRelPath = (process.env.VERSION_MANIFEST ?? "").trim()
        || path.join(packageDirs[0], "package.json");
    const buildInfoRelPath = (process.env.BUILD_INFO_PATH ?? "").trim();

    const packageEntries = packageDirs.map((packageDir) => {
        const manifestPath = path.join(REPO_ROOT, packageDir, "package.json");
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        return {
            packageDir,
            manifestPath,
            packageName: manifest.name,
        };
    });

    const { major, minor } = readMajorMinorSeries(versionManifestRelPath);
    const gitPatchCount = computeFirstParentSeriesCount(versionManifestRelPath, major, minor);
    const maxPublishedPatch = await findHighestPublishedPatch({
        packratOrigin,
        apiKey,
        npmRepository,
        packageNames: packageEntries.map((entry) => entry.packageName),
        major,
        minor,
    });
    const nextPatch = Math.max(gitPatchCount, maxPublishedPatch + 1);
    const version = `${String(major)}.${String(minor)}.${String(nextPatch)}`;
    const commitSha = (process.env.GITHUB_SHA ?? gitOutput(["rev-parse", "HEAD"])).trim();
    const builtAt = new Date().toISOString();

    console.log(
        `Stamping ${String(packageEntries.length)} package(s) as ${version} `
        + `(git first-parent=${String(gitPatchCount)}, maxExistingPatch=${String(maxPublishedPatch)}, commit=${commitSha})`,
    );

    stampWorkspaceVersions(packageEntries, version, commitSha);

    if (buildInfoRelPath !== "") {
        writeBuildInfo(path.join(REPO_ROOT, buildInfoRelPath), version, commitSha, builtAt);
    }

    childProcess.execFileSync("pnpm", ["run", "build"], {
        cwd: REPO_ROOT,
        stdio: "inherit",
    });

    const stampedVersionByDir = new Map(
        packageEntries.map((entry) => [
            entry.packageDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || ".",
            version,
        ]),
    );
    const dependencyBundles = packageEntries.map((entry) => ({
        format: "npm",
        repository: npmRepository,
        packageName: entry.packageName,
        version,
        dependencies: extractNodePackageDependencies({
            repoRoot: REPO_ROOT,
            packageDir: entry.packageDir,
            stampedVersionByDir,
        }),
    }));

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "packrat-npm-publish-"));
    let transactionId = null;
    let isCommitted = false;

    try {
        const packedTarballs = packageEntries.map((entry) => ({
            ...entry,
            tarballPath: packWorkspacePackage(tempDir, entry.packageDir, entry.packageName),
        }));

        const provenance = githubProvenanceFromEnv();
        const transaction = await startPackratTransaction(packratOrigin, apiKey, provenance);
        transactionId = transaction.id;

        const stagedRegistryUrl = `${transaction.uploadUrl.replace(/\/+$/, "")}/npm/${encodeURIComponent(npmRepository)}`;
        const publishNpmrcPath = writePackratNpmrc({
            directory: tempDir,
            fileName: "publish.npmrc",
            scope,
            registryUrl: stagedRegistryUrl,
            token: apiKey,
        });
        const publishEnv = {
            ...process.env,
            NPM_CONFIG_USERCONFIG: publishNpmrcPath,
        };

        for (const item of packedTarballs) {
            console.log(`Staging ${item.packageName}@${version} into PackRat transaction ${transactionId}`);
            childProcess.execFileSync(
                "npm",
                [
                    "publish",
                    item.tarballPath,
                    "--tag",
                    "dev",
                    "--registry",
                    `${stagedRegistryUrl}/`,
                ],
                {
                    cwd: REPO_ROOT,
                    stdio: "inherit",
                    env: publishEnv,
                },
            );
        }

        await updatePackratTransactionMetadata(packratOrigin, apiKey, transactionId, {
            ...provenance,
            dependencies: dependencyBundles,
        });

        await commitPackratTransaction(packratOrigin, apiKey, transactionId);
        isCommitted = true;
        console.log(
            `Committed PackRat transaction ${transactionId} `
            + `(${String(packedTarballs.length)} package(s) @ ${version} with sealed provenance & resolved dependencies).`,
        );
    }
    finally {
        if (transactionId !== null && !isCommitted) {
            await cancelPackratTransaction(packratOrigin, apiKey, transactionId);
        }

        if (buildInfoRelPath !== "") {
            fs.rmSync(path.join(REPO_ROOT, buildInfoRelPath), { force: true });
        }

        fs.rmSync(tempDir, { recursive: true, force: true });
    }

    appendGithubOutput("version", version);
    appendGithubOutput("commit", commitSha);
    appendGithubOutput("built_at", builtAt);
}

// =====================================================================================================================
// splits a whitespace- or comma-delimited string into non-empty entries
function parseList(rawText) {
    return String(rawText)
        .split(/[\s,]+/)
        .map((item) => item.trim())
        .filter((item) => item !== "");
}

// =====================================================================================================================
// reads the <major>.<minor> series anchor from the designated manifest
function readMajorMinorSeries(versionManifestRelPath) {
    const absPath = path.join(REPO_ROOT, versionManifestRelPath);
    const manifest = JSON.parse(fs.readFileSync(absPath, "utf8"));
    const match = SEMVER_SERIES_REGEXP.exec(String(manifest.version ?? ""));

    if (match === null) {
        throw new Error(`Invalid SemVer base "${String(manifest.version)}" in ${versionManifestRelPath}.`);
    }

    return {
        major: Number(match[1]),
        minor: Number(match[2]),
    };
}

// =====================================================================================================================
// counts first-parent commits on the current branch since the commit that introduced "<major>.<minor>."
function computeFirstParentSeriesCount(versionManifestRelPath, major, minor) {
    const needle = `"version": "${String(major)}.${String(minor)}.`;
    let anchorCommit = "";

    try {
        const logOutput = gitOutput([
            "log",
            "--first-parent",
            "--reverse",
            `-S${needle}`,
            "--format=%H",
            "--",
            versionManifestRelPath,
        ]);
        const commits = logOutput.split("\n").map((line) => line.trim()).filter((line) => line !== "");
        anchorCommit = commits[0] ?? "";
    }
    catch {
        anchorCommit = "";
    }

    let result = 1;

    if (anchorCommit !== "") {
        const sinceAnchor = Number(gitOutput(["rev-list", "--count", "--first-parent", `${anchorCommit}..HEAD`]));
        result = sinceAnchor + 1;
    }
    else {
        result = Math.max(1, Number(gitOutput(["rev-list", "--count", "--first-parent", "HEAD"])));
    }

    return result;
}

// =====================================================================================================================
// checks both PackRat and public npmjs.org for the highest existing <major>.<minor>.<patch> across all packages
async function findHighestPublishedPatch({
    packratOrigin,
    apiKey,
    npmRepository,
    packageNames,
    major,
    minor,
}) {
    const exactPatchRegExp = new RegExp(`^${String(major)}\\.${String(minor)}\\.(\\d+)(?:$|-)` );
    let highestPatch = 0;

    for (const packageName of packageNames) {
        const encodedName = encodeURIComponent(packageName);
        const packratVersions = await fetchPackumentVersions(
            `${packratOrigin}/npm/${encodeURIComponent(npmRepository)}/${encodedName}`,
            { "Authorization": `Bearer ${apiKey}` },
        );
        const publicVersions = await fetchPackumentVersions(
            `https://registry.npmjs.org/${encodedName}`,
            {},
        );

        for (const candidateVersion of [...packratVersions, ...publicVersions]) {
            const match = exactPatchRegExp.exec(candidateVersion);

            if (match !== null) {
                const patchNumber = Number(match[1]);

                if (patchNumber > highestPatch) {
                    highestPatch = patchNumber;
                }
            }
        }
    }

    return highestPatch;
}

// =====================================================================================================================
// fetches the list of version keys from an npm registry packument, returning [] on 404
async function fetchPackumentVersions(url, extraHeaders) {
    let result = [];
    const response = await fetch(url, {
        headers: {
            "Accept": "application/vnd.npm.install-v1+json, application/json",
            ...extraHeaders,
        },
    });

    if (response.status === 200) {
        const body = await response.json();
        const versionsObject = body !== null && typeof body === "object" ? body.versions : null;

        if (versionsObject !== null && typeof versionsObject === "object") {
            result = Object.keys(versionsObject);
        }
    }
    else if (response.status !== 404) {
        const detail = await response.text();
        throw new Error(`Packument lookup failed with HTTP ${String(response.status)}: ${detail}`);
    }

    return result;
}

// =====================================================================================================================
// stamps the computed release version and gitHead commit SHA into each workspace package.json
function stampWorkspaceVersions(packageEntries, version, commitSha) {
    for (const entry of packageEntries) {
        const manifest = JSON.parse(fs.readFileSync(entry.manifestPath, "utf8"));
        manifest.version = version;

        if (/^[0-9a-fA-F]{7,40}$/.test(commitSha)) {
            manifest.gitHead = commitSha;
        }

        fs.writeFileSync(entry.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    }
}

// =====================================================================================================================
// writes server build-info.json metadata prior to building and packing
function writeBuildInfo(absPath, version, commit, builtAt) {
    const payload = {
        version,
        commit: commit || null,
        builtAt,
    };
    fs.writeFileSync(absPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

// =====================================================================================================================
// packs one workspace package via pnpm so workspace:* dependencies and publishConfig.exports are rewritten cleanly
function packWorkspacePackage(tempDir, packageDir, packageName) {
    const packDestination = path.join(tempDir, `pack-${packageDir.replace(/[\\/]/g, "-")}`);
    fs.mkdirSync(packDestination, { recursive: true });
    childProcess.execFileSync(
        "pnpm",
        ["--filter", packageName, "pack", "--pack-destination", packDestination],
        {
            cwd: REPO_ROOT,
            stdio: "inherit",
        },
    );
    const tgzFiles = fs.readdirSync(packDestination).filter((file) => file.endsWith(".tgz"));

    if (tgzFiles.length !== 1) {
        throw new Error(`Expected 1 packed .tgz for ${packageName}, found ${String(tgzFiles.length)}.`);
    }

    return path.join(packDestination, tgzFiles[0]);
}

// =====================================================================================================================
// executes a git command and returns trimmed stdout
function gitOutput(args) {
    return childProcess.execFileSync("git", args, {
        cwd: REPO_ROOT,
        encoding: "utf8",
    }).trim();
}

main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error::${message}`);
    process.exit(1);
});
