import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
    appendGithubOutput,
    maskSecret,
    maskUrl,
    normalizeOrigin,
} from "./packrat-common.mjs";

const PUBLIC_NPM_REGISTRY = "https://registry.npmjs.org";
const SEMVER_REGEXP = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

// =====================================================================================================================
// downloads exact SHA-verified tarballs from PackRat and publishes them byte-for-byte to npmjs.org via OIDC provenance
async function main() {
    if (process.env.GITHUB_ACTIONS !== "true") {
        throw new Error("Refusing to run public npm promotion outside GitHub Actions.");
    }

    const rawPackratUrl = (process.env.PACKRAT_URL ?? "").trim();
    const packratApiKey = (process.env.PACKRAT_API_KEY ?? "").trim();
    maskUrl(rawPackratUrl);
    maskSecret(packratApiKey);

    const packratOrigin = normalizeOrigin(rawPackratUrl, "PACKRAT_URL");

    if (packratApiKey === "") {
        throw new Error("Missing required PACKRAT_API_KEY secret.");
    }

    const version = (process.env.PROMOTE_VERSION ?? "").trim().replace(/^v/, "");

    if (!SEMVER_REGEXP.test(version)) {
        throw new Error(`Invalid SemVer promotion version "${version}".`);
    }

    const scope = (process.env.PACKRAT_NPM_SCOPE ?? "@quantgebra").trim() || "@quantgebra";
    const npmRepository = (process.env.PACKRAT_NPM_REPOSITORY ?? "main").trim() || "main";
    const distTag = (process.env.DIST_TAG ?? "latest").trim() || "latest";
    const rawPackages = parseList(process.env.PACKAGES ?? "");
    const packageNames = rawPackages.map((item) => (
        item.startsWith("@") ? item : `${scope.startsWith("@") ? scope : `@${scope}`}/${item}`
    ));

    let sourceCommit = "";

    if (packageNames.length > 0) {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "packrat-npm-promote-"));

        try {
            const cleanPublishEnv = buildCleanPublicNpmEnv();

            for (const packageName of packageNames) {
                const alreadyPublic = await isPublishedOnPublicNpm(packageName, version);
                const packratMeta = await fetchPackratVersionMetadata({
                    packratOrigin,
                    packratApiKey,
                    npmRepository,
                    packageName,
                    version,
                });

                if (sourceCommit === "" && typeof packratMeta.gitHead === "string" && packratMeta.gitHead !== "") {
                    sourceCommit = packratMeta.gitHead;
                }

                if (alreadyPublic) {
                    console.log(`Skipping ${packageName}@${version} (already published on public npmjs.org).`);
                }
                else {
                    const tarballPath = await downloadAndVerifyTarball({
                        tempDir,
                        packageName,
                        version,
                        packratApiKey,
                        dist: packratMeta.dist,
                    });
                    console.log(`Promoting verified tarball ${packageName}@${version} to npmjs.org (--tag ${distTag})...`);
                    childProcess.execFileSync(
                        "npm",
                        [
                            "publish",
                            tarballPath,
                            "--access",
                            "public",
                            "--tag",
                            distTag,
                            "--registry",
                            PUBLIC_NPM_REGISTRY,
                            "--provenance",
                        ],
                        {
                            stdio: "inherit",
                            env: cleanPublishEnv,
                        },
                    );
                }
            }
        }
        finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    }

    appendGithubOutput("version", version);
    appendGithubOutput("source_commit", sourceCommit);
}

// =====================================================================================================================
// splits whitespace- or comma-separated package names
function parseList(rawText) {
    return String(rawText)
        .split(/[\s,]+/)
        .map((item) => item.trim())
        .filter((item) => item !== "");
}

// =====================================================================================================================
// strips any PackRat NPM_CONFIG_USERCONFIG / NPM_TOKEN overrides so npm publish uses GitHub OIDC Trusted Publishing
function buildCleanPublicNpmEnv() {
    const clean = { ...process.env };
    delete clean.NPM_CONFIG_USERCONFIG;
    delete clean.npm_config_userconfig;
    delete clean.NPM_CONFIG_REGISTRY;
    delete clean.npm_config_registry;
    return clean;
}

// =====================================================================================================================
// checks whether the target version is already published on public npmjs.org
async function isPublishedOnPublicNpm(packageName, version) {
    let result = false;
    const response = await fetch(`${PUBLIC_NPM_REGISTRY}/${encodeURIComponent(packageName)}`, {
        headers: { "Accept": "application/vnd.npm.install-v1+json, application/json" },
    });

    if (response.status === 200) {
        const body = await response.json();
        result = Boolean(body?.versions && Object.hasOwn(body.versions, version));
    }
    else if (response.status !== 404) {
        const detail = await response.text();
        throw new Error(`npmjs.org lookup for ${packageName} failed (HTTP ${String(response.status)}): ${detail}`);
    }

    return result;
}

// =====================================================================================================================
// fetches the specific version metadata entry from PackRat's npm packument
async function fetchPackratVersionMetadata({
    packratOrigin,
    packratApiKey,
    npmRepository,
    packageName,
    version,
}) {
    const url = `${packratOrigin}/npm/${encodeURIComponent(npmRepository)}/${encodeURIComponent(packageName)}`;
    const response = await fetch(url, {
        headers: {
            "Authorization": `Bearer ${packratApiKey}`,
            "Accept": "application/json",
        },
    });

    if (!response.ok) {
        const detail = await response.text();
        throw new Error(`PackRat lookup for ${packageName} failed (HTTP ${String(response.status)}): ${detail}`);
    }

    const packument = await response.json();
    const versionEntry = packument?.versions?.[version];

    if (!versionEntry || !versionEntry.dist?.tarball) {
        throw new Error(`Version ${packageName}@${version} was not found in PackRat /npm/${npmRepository}.`);
    }

    return versionEntry;
}

// =====================================================================================================================
// downloads the exact .tgz from PackRat and verifies sha512 integrity and/or sha1 shasum before publishing to npm
async function downloadAndVerifyTarball({
    tempDir,
    packageName,
    version,
    packratApiKey,
    dist,
}) {
    const response = await fetch(dist.tarball, {
        headers: { "Authorization": `Bearer ${packratApiKey}` },
    });

    if (!response.ok) {
        throw new Error(`Failed to download tarball for ${packageName}@${version} (HTTP ${String(response.status)}).`);
    }

    const bytes = Buffer.from(await response.arrayBuffer());

    if (typeof dist.integrity === "string" && dist.integrity.startsWith("sha512-")) {
        const expectedBase64 = dist.integrity.slice("sha512-".length);
        const actualBase64 = crypto.createHash("sha512").update(bytes).digest("base64");

        if (actualBase64 !== expectedBase64) {
            throw new Error(`SHA-512 integrity mismatch for ${packageName}@${version} downloaded from PackRat.`);
        }
    }

    if (typeof dist.shasum === "string" && dist.shasum !== "") {
        const actualShasum = crypto.createHash("sha1").update(bytes).digest("hex");

        if (actualShasum.toLowerCase() !== dist.shasum.toLowerCase()) {
            throw new Error(`SHA-1 shasum mismatch for ${packageName}@${version} downloaded from PackRat.`);
        }
    }

    const safeFileName = `${packageName.replace(/^@/, "").replace(/[\\/]/g, "-")}-${version}.tgz`;
    const filePath = path.join(tempDir, safeFileName);
    fs.writeFileSync(filePath, bytes);

    return filePath;
}

main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error::${message}`);
    process.exit(1);
});
