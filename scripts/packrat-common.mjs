import * as fs from "node:fs";
import * as path from "node:path";

// =====================================================================================================================
// masks a secret value in GitHub Actions logs when non-empty
export function maskSecret(rawValue) {
    const trimmed = String(rawValue ?? "").trim();

    if (trimmed !== "") {
        console.log(`::add-mask::${trimmed}`);
    }
}

// =====================================================================================================================
// masks a private server URL, its trimmed form, and its host/hostname so public CI logs never reveal private domains
export function maskUrl(rawUrl) {
    const rawText = String(rawUrl ?? "").trim();

    if (rawText !== "") {
        maskSecret(rawText);
        const withoutTrailingSlash = rawText.replace(/\/+$/, "");
        maskSecret(withoutTrailingSlash);

        try {
            const parsed = new URL(
                /^https?:\/\//i.test(withoutTrailingSlash)
                    ? withoutTrailingSlash
                    : `https://${withoutTrailingSlash}`,
            );
            maskSecret(parsed.host);
            maskSecret(parsed.hostname);
        }
        catch {
            // URL validation is handled separately by normalizeOrigin
        }
    }
}

// =====================================================================================================================
// validates an HTTP(S) origin URL without embedded credentials and strips trailing slashes
export function normalizeOrigin(rawUrl, variableName) {
    const trimmed = String(rawUrl ?? "").trim().replace(/\/+$/, "");

    if (trimmed === "") {
        throw new Error(`Missing required ${variableName}.`);
    }

    let parsed;

    try {
        parsed = new URL(trimmed);
    }
    catch {
        throw new Error(`${variableName} must be a valid http:// or https:// URL.`);
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error(`${variableName} must use https:// or http://.`);
    }

    if (parsed.username !== "" || parsed.password !== "") {
        throw new Error(`${variableName} must not embed credentials in the URL.`);
    }

    return trimmed;
}

// =====================================================================================================================
// normalizes an OCI registry host[:port] (accepting either bare host[:port] or an https:// URL)
export function resolveOciRegistryHost(rawOciRegistry, fallbackPackratOrigin) {
    const candidate = String(rawOciRegistry ?? "").trim().replace(/\/+$/, "");
    let result;

    if (candidate !== "") {
        maskUrl(candidate);

        if (/^https?:\/\//i.test(candidate)) {
            const parsed = new URL(candidate);
            result = parsed.host;
        }
        else {
            result = candidate.replace(/\/.*$/, "");
        }
    }
    else {
        const parsed = new URL(fallbackPackratOrigin);
        result = parsed.host;
    }

    maskSecret(result);

    return result;
}

// =====================================================================================================================
// writes an isolated 0600 .npmrc routing a scope (e.g. @quantgebra) to a PackRat npm registry URL with bearer auth
export function writePackratNpmrc({ directory, fileName = "packrat.npmrc", scope, registryUrl, token }) {
    const normalizedRegistry = `${registryUrl.replace(/\/+$/, "")}/`;
    const hostAndPath = normalizedRegistry.replace(/^https?:\/\//i, "");
    const normalizedScope = scope.startsWith("@") ? scope : `@${scope}`;
    const lines = [
        `${normalizedScope}:registry=${normalizedRegistry}`,
        `//${hostAndPath}:_authToken=${token}`,
        "always-auth=true",
    ];
    fs.mkdirSync(directory, { recursive: true });
    const npmrcPath = path.join(directory, fileName);
    fs.writeFileSync(npmrcPath, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });

    return npmrcPath;
}

// =====================================================================================================================
// appends a key=value output pair to $GITHUB_OUTPUT when running in GitHub Actions
export function appendGithubOutput(key, value) {
    const outputPath = process.env.GITHUB_OUTPUT ?? "";

    if (outputPath !== "") {
        fs.appendFileSync(outputPath, `${key}=${String(value)}\n`, "utf8");
    }
}

// =====================================================================================================================
// appends a key=value environment variable to $GITHUB_ENV when running in GitHub Actions
export function appendGithubEnv(key, value) {
    const envPath = process.env.GITHUB_ENV ?? "";

    if (envPath !== "") {
        fs.appendFileSync(envPath, `${key}=${String(value)}\n`, "utf8");
    }
}

// =====================================================================================================================
// builds PackRat provenance fields from standard GitHub Actions environment variables
export function githubProvenanceFromEnv() {
    const serverUrl = (process.env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/+$/, "");
    const repository = (process.env.GITHUB_REPOSITORY ?? "").trim();
    const sha = (process.env.GITHUB_SHA ?? "").trim();
    const runId = (process.env.GITHUB_RUN_ID ?? "").trim();
    const workflow = (process.env.GITHUB_WORKFLOW ?? "CI").trim();
    const runNumber = (process.env.GITHUB_RUN_NUMBER ?? "").trim();
    const provenance = {};

    if (repository !== "" && serverUrl === "https://github.com") {
        provenance.githubRepo = `${serverUrl}/${repository}`;
    }

    if (/^[0-9a-fA-F]{7,40}$/.test(sha)) {
        provenance.githubCommit = sha;
    }

    if (repository !== "" && runId !== "" && serverUrl.startsWith("https://")) {
        provenance.buildUrl = `${serverUrl}/${repository}/actions/runs/${runId}`;
    }

    if (workflow !== "" && runNumber !== "") {
        provenance.buildLabel = `${workflow} #${runNumber}`.slice(0, 120);
    }

    return provenance;
}

// =====================================================================================================================
// records write-once build provenance on a PackRat package version or OCI manifest (tolerating 409 already-set)
export async function recordPackratProvenance({
    packratOrigin,
    apiKey,
    format,
    repository,
    packageName,
    version,
    provenance,
}) {
    const hasFields = Object.keys(provenance).length > 0;

    if (hasFields) {
        const body = {
            format,
            ...(repository ? { repository } : {}),
            packageName,
            version,
            ...provenance,
        };
        const response = await fetch(`${packratOrigin}/api/provenance`, {
            method: "PUT",
            headers: {
                "Authorization": `Bearer ${apiKey}`,
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
            body: JSON.stringify(body),
        });

        if (!response.ok && response.status !== 409) {
            const detail = await response.text();
            throw new Error(
                `Failed to record PackRat ${format} provenance for ${packageName}@${version} `
                + `(HTTP ${String(response.status)}): ${detail}`,
            );
        }
    }
}
