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
} from "./packrat-common.mjs";
import { extractPythonPackageDependencies } from "./packrat-lockfiles.mjs";
import {
    normalizePypiPackageName,
    parsePep503SimpleLinks,
    parsePyprojectMetadata,
    stampPyprojectManifest,
} from "./packrat-pyproject.mjs";

const REPO_ROOT = process.cwd();
const SEMVER_SERIES_REGEXP = /^(\d+)\.(\d+)\.(\d+)/;

// =====================================================================================================================
// computes monotonic <major>.<minor>.<patch>, stamps pyproject.toml manifests + sibling pins, builds wheels & sdists,
// attaches provenance + lockfile runtime dependencies, and commits them atomically in one PackRat transaction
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

    const pypiRepository = (process.env.PACKRAT_PYPI_REPOSITORY ?? "main").trim() || "main";
    const checkPublicPypi = (process.env.CHECK_PUBLIC_PYPI ?? "true").trim() !== "false";
    const pythonBin = (process.env.PYTHON_EXECUTABLE ?? "python").trim() || "python";
    const packageDirs = parseList(process.env.PACKAGES ?? "");

    if (packageDirs.length === 0) {
        throw new Error("PACKAGES input must list at least one Python package directory (or '.').");
    }

    const versionManifestRelPath = (process.env.VERSION_MANIFEST ?? "").trim()
        || path.posix.join(packageDirs[0].replace(/\\/g, "/"), "pyproject.toml");
    const buildInfoRelPath = (process.env.BUILD_INFO_PATH ?? "").trim();

    const packageEntries = packageDirs.map((packageDir) => {
        const manifestPath = path.join(REPO_ROOT, packageDir, "pyproject.toml");
        const rawToml = fs.readFileSync(manifestPath, "utf8");
        const parsed = parsePyprojectMetadata(rawToml);
        return {
            packageDir,
            manifestPath,
            packageName: parsed.name,
            normalizedName: parsed.normalizedName,
        };
    });

    const { major, minor } = readMajorMinorSeries(versionManifestRelPath);
    const gitPatchCount = computeFirstParentSeriesCount(versionManifestRelPath, major, minor);
    const maxPublishedPatch = await findHighestPublishedPatch({
        packratOrigin,
        apiKey,
        pypiRepository,
        checkPublicPypi,
        normalizedPackageNames: packageEntries.map((entry) => entry.normalizedName),
        major,
        minor,
    });
    const nextPatch = Math.max(gitPatchCount, maxPublishedPatch + 1);
    const version = `${String(major)}.${String(minor)}.${String(nextPatch)}`;
    const commitSha = (process.env.GITHUB_SHA ?? gitOutput(["rev-parse", "HEAD"])).trim();
    const builtAt = new Date().toISOString();

    console.log(
        `Stamping ${String(packageEntries.length)} Python package(s) as ${version} `
        + `(git first-parent=${String(gitPatchCount)}, maxExistingPatch=${String(maxPublishedPatch)}, commit=${commitSha})`,
    );

    const siblingVersionByNormalizedName = new Map(
        packageEntries.map((entry) => [entry.normalizedName, version]),
    );
    stampWorkspaceManifests(packageEntries, version, siblingVersionByNormalizedName);

    if (buildInfoRelPath !== "") {
        writeBuildInfo(path.join(REPO_ROOT, buildInfoRelPath), version, commitSha, builtAt);
    }

    const dependencyBundles = packageEntries.map((entry) => ({
        format: "pypi",
        repository: pypiRepository,
        packageName: entry.packageName,
        version,
        dependencies: extractPythonPackageDependencies({
            repoRoot: REPO_ROOT,
            packageDir: entry.packageDir,
            stampedVersionByName: siblingVersionByNormalizedName,
        }),
    }));

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "packrat-pypi-publish-"));
    let transactionId = null;
    let isCommitted = false;

    try {
        const builtPackages = packageEntries.map((entry, idx) => ({
            ...entry,
            artifactPaths: buildPythonDistributions(tempDir, idx, entry.packageDir, entry.packageName, pythonBin),
        }));

        const provenance = githubProvenanceFromEnv();
        const transaction = await startPackratTransaction(packratOrigin, apiKey, provenance);
        transactionId = transaction.id;

        const stagedRepositoryUrl = `${transaction.uploadUrl.replace(/\/+$/, "")}/pypi/${encodeURIComponent(pypiRepository)}/`;
        const twineEnv = {
            ...process.env,
            TWINE_USERNAME: "__token__",
            TWINE_PASSWORD: apiKey,
            TWINE_NON_INTERACTIVE: "1",
        };

        for (const item of builtPackages) {
            console.log(
                `Staging ${item.packageName}==${version} (${String(item.artifactPaths.length)} distribution files) `
                + `into PackRat transaction ${transactionId}`,
            );
            childProcess.execFileSync(
                pythonBin,
                [
                    "-m",
                    "twine",
                    "upload",
                    "--non-interactive",
                    "--repository-url",
                    stagedRepositoryUrl,
                    ...item.artifactPaths,
                ],
                {
                    cwd: REPO_ROOT,
                    stdio: "inherit",
                    env: twineEnv,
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
            + `(${String(builtPackages.length)} Python package(s) @ ${version} with sealed provenance & resolved dependencies).`,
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
// reads the <major>.<minor> series anchor from the designated pyproject.toml manifest
function readMajorMinorSeries(versionManifestRelPath) {
    const absPath = path.join(REPO_ROOT, versionManifestRelPath);
    const parsed = parsePyprojectMetadata(fs.readFileSync(absPath, "utf8"));
    const match = SEMVER_SERIES_REGEXP.exec(String(parsed.version ?? ""));

    if (match === null) {
        throw new Error(`Invalid SemVer base "${String(parsed.version)}" in ${versionManifestRelPath}.`);
    }

    return {
        major: Number(match[1]),
        minor: Number(match[2]),
    };
}

// =====================================================================================================================
// counts first-parent commits on the current branch since the commit that introduced version = "<major>.<minor>."
function computeFirstParentSeriesCount(versionManifestRelPath, major, minor) {
    const needle = `version = "${String(major)}.${String(minor)}.`;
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

    return result;
}

// =====================================================================================================================
// queries PackRat PyPI simple index (and optionally public pypi.org) for the highest published <major>.<minor>.<patch>
async function findHighestPublishedPatch({
    packratOrigin,
    apiKey,
    pypiRepository,
    checkPublicPypi,
    normalizedPackageNames,
    major,
    minor,
}) {
    const exactPatchRegExp = new RegExp(`^${String(major)}\\.${String(minor)}\\.(\\d+)$`);
    let highestPatch = -1;

    for (const normalizedName of normalizedPackageNames) {
        const packratVersions = await fetchPackratPypiVersions({
            packratOrigin,
            apiKey,
            pypiRepository,
            normalizedName,
        });
        const publicVersions = checkPublicPypi
            ? await fetchPublicPypiVersions(normalizedName)
            : [];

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
// fetches all published version strings for a package from PackRat's PEP 503 simple index, returning [] on 404
async function fetchPackratPypiVersions({ packratOrigin, apiKey, pypiRepository, normalizedName }) {
    const url = `${packratOrigin}/pypi/${encodeURIComponent(pypiRepository)}/simple/${encodeURIComponent(normalizedName)}/`;
    const response = await fetch(url, {
        headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Accept": "text/html",
        },
    });
    let versions = [];

    if (response.status === 200) {
        const html = await response.text();
        const links = parsePep503SimpleLinks(html, normalizedName);
        versions = [...new Set(links.map((link) => link.version))];
    }
    else if (response.status !== 404) {
        const detail = await response.text();
        throw new Error(`PackRat PyPI simple lookup failed with HTTP ${String(response.status)}: ${detail}`);
    }

    return versions;
}

// =====================================================================================================================
// fetches all published version strings for a package from public pypi.org JSON API, returning [] on 404
async function fetchPublicPypiVersions(normalizedName) {
    const normalized = normalizePypiPackageName(normalizedName);
    const response = await fetch(`https://pypi.org/pypi/${encodeURIComponent(normalized)}/json`, {
        headers: { "Accept": "application/json" },
    });
    let versions = [];

    if (response.status === 200) {
        const body = await response.json();
        const releasesObj = body !== null && typeof body === "object" ? body.releases : null;

        if (releasesObj !== null && typeof releasesObj === "object") {
            versions = Object.keys(releasesObj);
        }
    }
    else if (response.status !== 404) {
        const detail = await response.text();
        throw new Error(`pypi.org JSON lookup failed with HTTP ${String(response.status)}: ${detail}`);
    }

    return versions;
}

// =====================================================================================================================
// stamps the computed version and rewrites internal sibling requirements across all workspace pyproject.toml files
function stampWorkspaceManifests(packageEntries, version, siblingVersionByNormalizedName) {
    for (const entry of packageEntries) {
        const rawToml = fs.readFileSync(entry.manifestPath, "utf8");
        const stampedToml = stampPyprojectManifest(rawToml, version, siblingVersionByNormalizedName);
        fs.writeFileSync(entry.manifestPath, stampedToml, "utf8");
    }
}

// =====================================================================================================================
// writes server build-info.json metadata prior to building distributions
function writeBuildInfo(absPath, version, commit, builtAt) {
    const payload = {
        version,
        commit: commit || null,
        builtAt,
    };
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

// =====================================================================================================================
// builds both .whl and .tar.gz sdist for one Python package directory via python -m build
function buildPythonDistributions(tempDir, index, packageDir, packageName, pythonBin) {
    const outDir = path.join(tempDir, `dist-${String(index).padStart(2, "0")}-${packageName.replace(/[^A-Za-z0-9._-]/g, "_")}`);
    fs.mkdirSync(outDir, { recursive: true });
    const absPackageDir = path.join(REPO_ROOT, packageDir);
    childProcess.execFileSync(
        pythonBin,
        ["-m", "build", "--outdir", outDir, absPackageDir],
        {
            cwd: REPO_ROOT,
            stdio: "inherit",
        },
    );
    const files = fs.readdirSync(outDir)
        .filter((file) => file.endsWith(".whl") || file.endsWith(".tar.gz"))
        .sort()
        .map((file) => path.join(outDir, file));
    const hasWheel = files.some((file) => file.endsWith(".whl"));
    const hasSdist = files.some((file) => file.endsWith(".tar.gz"));

    if (!hasWheel || !hasSdist) {
        throw new Error(
            `Expected at least one .whl and one .tar.gz for ${packageName}, built: ${files.map((f) => path.basename(f)).join(", ")}`,
        );
    }

    return files;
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
