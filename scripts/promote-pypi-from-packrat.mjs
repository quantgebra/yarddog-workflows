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
import {
    normalizePypiPackageName,
    parsePep503SimpleLinks,
} from "./packrat-pyproject.mjs";

const PUBLIC_PYPI_UPLOAD_URL = "https://upload.pypi.org/legacy/";
const PUBLIC_PYPI_OIDC_MINT_URL = "https://pypi.org/_/oidc/mint-token";
const SEMVER_REGEXP = /^\d+\.\d+\.\d+(?:[A-Za-z0-9.-]+)?$/;

// =====================================================================================================================
// downloads exact SHA-256-verified wheels & sdists from PackRat and promotes them byte-for-byte to pypi.org via OIDC
async function main() {
    if (process.env.GITHUB_ACTIONS !== "true") {
        throw new Error("Refusing to run public PyPI promotion outside GitHub Actions.");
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
        throw new Error(`Invalid promotion version "${version}".`);
    }

    const pypiRepository = (process.env.PACKRAT_PYPI_REPOSITORY ?? "main").trim() || "main";
    const pythonBin = (process.env.PYTHON_EXECUTABLE ?? "python").trim() || "python";
    const packageNames = parseList(process.env.PYPI_PACKAGES ?? "");

    if (packageNames.length > 0) {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "packrat-pypi-promote-"));

        try {
            const filesToPublish = [];

            for (const packageName of packageNames) {
                const normalizedName = normalizePypiPackageName(packageName);
                const alreadyPublic = await isPublishedOnPublicPypi(normalizedName, version);
                const versionLinks = await fetchPackratPypiVersionLinks({
                    packratOrigin,
                    packratApiKey,
                    pypiRepository,
                    normalizedName,
                    version,
                });

                if (alreadyPublic) {
                    console.log(`Skipping ${packageName}==${version} (already published on public pypi.org).`);
                }
                else {
                    const pkgDir = path.join(tempDir, normalizedName);
                    fs.mkdirSync(pkgDir, { recursive: true });

                    for (const link of versionLinks) {
                        const verifiedPath = await downloadAndVerifyDistribution({
                            pkgDir,
                            packratOrigin,
                            packratApiKey,
                            packageName,
                            version,
                            link,
                        });
                        filesToPublish.push(verifiedPath);
                    }
                }
            }

            if (filesToPublish.length > 0) {
                const pypiOidcToken = await mintPypiOidcToken();
                maskSecret(pypiOidcToken);
                const cleanTwineEnv = buildCleanPublicTwineEnv(pypiOidcToken);
                console.log(`Promoting ${String(filesToPublish.length)} SHA-256-verified distribution(s) to pypi.org via OIDC...`);
                childProcess.execFileSync(
                    pythonBin,
                    [
                        "-m",
                        "twine",
                        "upload",
                        "--non-interactive",
                        "--repository-url",
                        PUBLIC_PYPI_UPLOAD_URL,
                        ...filesToPublish,
                    ],
                    {
                        stdio: "inherit",
                        env: cleanTwineEnv,
                    },
                );
            }
        }
        finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    }

    appendGithubOutput("version", version);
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
// checks whether the target version already has files published on public pypi.org
async function isPublishedOnPublicPypi(normalizedName, version) {
    let result = false;
    const response = await fetch(`https://pypi.org/pypi/${encodeURIComponent(normalizedName)}/json`, {
        headers: { "Accept": "application/json" },
    });

    if (response.status === 200) {
        const body = await response.json();
        const files = body?.releases?.[version];
        result = Array.isArray(files) && files.length > 0;
    }
    else if (response.status !== 404) {
        const detail = await response.text();
        throw new Error(`pypi.org lookup for ${normalizedName} failed (HTTP ${String(response.status)}): ${detail}`);
    }

    return result;
}

// =====================================================================================================================
// fetches all PEP 503 distribution links for the exact target version from PackRat
async function fetchPackratPypiVersionLinks({
    packratOrigin,
    packratApiKey,
    pypiRepository,
    normalizedName,
    version,
}) {
    const simpleUrl = `${packratOrigin}/pypi/${encodeURIComponent(pypiRepository)}/simple/${encodeURIComponent(normalizedName)}/`;
    const response = await fetch(simpleUrl, {
        headers: {
            "Authorization": `Bearer ${packratApiKey}`,
            "Accept": "text/html",
        },
    });

    if (!response.ok) {
        const detail = await response.text();
        throw new Error(`PackRat PyPI lookup for ${normalizedName} failed (HTTP ${String(response.status)}): ${detail}`);
    }

    const html = await response.text();
    const allLinks = parsePep503SimpleLinks(html, normalizedName);
    const matchingLinks = allLinks.filter((item) => item.version === version);

    if (matchingLinks.length === 0) {
        throw new Error(`Version ${normalizedName}==${version} was not found in PackRat /pypi/${pypiRepository}/simple/.`);
    }

    return matchingLinks;
}

// =====================================================================================================================
// downloads a wheel or sdist from PackRat and verifies its SHA-256 digest against PackRat's PEP 503 anchor
async function downloadAndVerifyDistribution({
    pkgDir,
    packratOrigin,
    packratApiKey,
    packageName,
    version,
    link,
}) {
    const downloadUrl = new URL(link.href, `${packratOrigin}/`).toString();
    const response = await fetch(downloadUrl, {
        headers: { "Authorization": `Bearer ${packratApiKey}` },
    });

    if (!response.ok) {
        throw new Error(`Failed to download ${link.fileName} for ${packageName}==${version} (HTTP ${String(response.status)}).`);
    }

    const bytes = Buffer.from(await response.arrayBuffer());

    if (link.sha256 === "") {
        throw new Error(`PackRat simple index link for ${link.fileName} is missing required #sha256= digest.`);
    }

    const actualSha256 = crypto.createHash("sha256").update(bytes).digest("hex").toLowerCase();

    if (actualSha256 !== link.sha256.toLowerCase()) {
        throw new Error(`SHA-256 mismatch for ${link.fileName} (${packageName}==${version}) downloaded from PackRat.`);
    }

    const safeFileName = path.basename(link.fileName);
    const filePath = path.join(pkgDir, safeFileName);
    fs.writeFileSync(filePath, bytes);

    return filePath;
}

// =====================================================================================================================
// exchanges GitHub Actions' OIDC JWT (audience=pypi) for a temporary PyPI Trusted Publishing upload token
async function mintPypiOidcToken() {
    const requestUrl = (process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "").trim();
    const requestToken = (process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? "").trim();

    if (requestUrl === "" || requestToken === "") {
        throw new Error(
            "Missing GitHub Actions OIDC environment (ACTIONS_ID_TOKEN_REQUEST_URL); declare 'permissions: id-token: write'.",
        );
    }

    const separator = requestUrl.includes("?") ? "&" : "?";
    const oidcResponse = await fetch(`${requestUrl}${separator}audience=pypi`, {
        headers: {
            "Authorization": `Bearer ${requestToken}`,
            "Accept": "application/json",
        },
    });

    if (!oidcResponse.ok) {
        const detail = await oidcResponse.text();
        throw new Error(`Failed to request GitHub OIDC JWT for PyPI (HTTP ${String(oidcResponse.status)}): ${detail}`);
    }

    const oidcPayload = await oidcResponse.json();
    const githubJwt = String(oidcPayload?.value ?? "").trim();

    if (githubJwt === "") {
        throw new Error("GitHub OIDC endpoint returned an empty JWT.");
    }
    maskSecret(githubJwt);

    const mintResponse = await fetch(PUBLIC_PYPI_OIDC_MINT_URL, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        body: JSON.stringify({ token: githubJwt }),
    });

    if (!mintResponse.ok) {
        const detail = await mintResponse.text();
        throw new Error(`PyPI OIDC token minting failed (HTTP ${String(mintResponse.status)}): ${detail}`);
    }

    const mintPayload = await mintResponse.json();
    const apiToken = String(mintPayload?.token ?? "").trim();

    if (apiToken === "") {
        throw new Error("PyPI OIDC mint endpoint returned an empty upload token.");
    }

    return apiToken;
}

// =====================================================================================================================
// strips any PackRat PIP_CONFIG_FILE / TWINE_REPOSITORY_URL overrides before uploading to public pypi.org
function buildCleanPublicTwineEnv(oidcApiToken) {
    const clean = { ...process.env };
    delete clean.PIP_CONFIG_FILE;
    delete clean.UV_EXTRA_INDEX_URL;
    delete clean.UV_INDEX_URL;
    delete clean.TWINE_REPOSITORY_URL;
    clean.TWINE_USERNAME = "__token__";
    clean.TWINE_PASSWORD = oidcApiToken;
    clean.TWINE_NON_INTERACTIVE = "1";
    return clean;
}

main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error::${message}`);
    process.exit(1);
});
