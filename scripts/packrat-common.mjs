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
// builds an authenticated PEP 503 simple index URL (https://__token__:<key>@<host>/pypi/<repository>/simple/)
export function buildAuthenticatedPypiSimpleUrl({ packratOrigin, repository = "main", token }) {
    const parsed = new URL(packratOrigin.replace(/\/+$/, ""));
    parsed.username = "__token__";
    parsed.password = token;
    parsed.pathname = `/pypi/${encodeURIComponent(repository)}/simple/`;
    parsed.search = "";
    parsed.hash = "";

    return parsed.toString();
}

// =====================================================================================================================
// writes an isolated 0600 pip.conf pointing pip at a PackRat PyPI simple index (as extra-index-url or primary index-url)
export function writePackratPipConf({ directory, fileName = "pip.conf", simpleIndexUrl, extraIndex = true }) {
    const normalizedSimpleUrl = `${simpleIndexUrl.replace(/\/+$/, "")}/`;
    const keyName = extraIndex ? "extra-index-url" : "index-url";
    const lines = [
        "[global]",
        `${keyName} = ${normalizedSimpleUrl}`,
    ];
    fs.mkdirSync(directory, { recursive: true });
    const pipConfPath = path.join(directory, fileName);
    fs.writeFileSync(pipConfPath, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });

    return pipConfPath;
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
// opens a new PackRat staging transaction, optionally carrying initial provenance and dependency bundles
export async function startPackratTransaction(packratOrigin, apiKey, initialMetadata = {}) {
    const hasInitialFields = initialMetadata !== null
        && typeof initialMetadata === "object"
        && Object.keys(initialMetadata).length > 0;
    const headers = {
        "Authorization": `Bearer ${apiKey}`,
        "Accept": "application/json",
    };

    if (hasInitialFields) {
        headers["Content-Type"] = "application/json";
    }

    const response = await fetch(`${packratOrigin}/transactions`, {
        method: "POST",
        headers,
        ...(hasInitialFields ? { body: JSON.stringify(initialMetadata) } : {}),
    });

    if (!response.ok) {
        const detail = await response.text();
        throw new Error(`Failed to open PackRat transaction (HTTP ${String(response.status)}): ${detail}`);
    }

    return await response.json();
}

// =====================================================================================================================
// attaches or updates provenance and/or resolved dependency bundles on an open PackRat transaction
export async function updatePackratTransactionMetadata(packratOrigin, apiKey, transactionId, metadata) {
    const response = await fetch(`${packratOrigin}/transactions/${encodeURIComponent(transactionId)}/metadata`, {
        method: "PATCH",
        headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        body: JSON.stringify(metadata),
    });

    if (!response.ok) {
        const detail = await response.text();
        throw new Error(
            `Failed to update PackRat transaction ${transactionId} metadata (HTTP ${String(response.status)}): ${detail}`,
        );
    }

    return await response.json();
}

// =====================================================================================================================
// commits all staged artifacts, OCI manifests, provenance, and resolved dependencies atomically
export async function commitPackratTransaction(packratOrigin, apiKey, transactionId) {
    const response = await fetch(`${packratOrigin}/transactions/${encodeURIComponent(transactionId)}/commit`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Accept": "application/json",
        },
    });

    if (!response.ok) {
        const detail = await response.text();
        throw new Error(
            `Failed to commit PackRat transaction ${transactionId} (HTTP ${String(response.status)}): ${detail}`,
        );
    }

    return await response.json();
}

// =====================================================================================================================
// best-effort transaction cancellation on build or publish failure
export async function cancelPackratTransaction(packratOrigin, apiKey, transactionId) {
    let isCancelled = false;

    try {
        const response = await fetch(`${packratOrigin}/transactions/${encodeURIComponent(transactionId)}/cancel`, {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${apiKey}`,
                "Accept": "application/json",
            },
        });
        isCancelled = response.ok;
    }
    catch {
        // Ignore secondary cleanup error
    }

    return isCancelled;
}
