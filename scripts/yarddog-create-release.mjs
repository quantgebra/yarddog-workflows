import * as fs from "node:fs";
import * as url from "node:url";
import {
    appendGithubOutput,
    maskSecret,
    maskUrl,
    normalizeOrigin,
} from "./packrat-common.mjs";

// =====================================================================================================================
// parses an alias=value list (comma/newline-separated) or JSON object into a clean key->value map; when
// allowBareSingleAlias is non-null, binds a single bare value without "=" to that alias
export function parseAliasMap(rawText, fieldLabel, allowBareSingleAlias = null) {
    const trimmed = String(rawText ?? "").trim();
    let result = {};

    if (trimmed !== "") {
        if (trimmed.startsWith("{")) {
            let parsed;

            try {
                parsed = JSON.parse(trimmed);
            }
            catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                throw new Error(`Invalid JSON in ${fieldLabel}: ${detail}`);
            }

            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                throw new Error(`${fieldLabel} JSON must be an object mapping package aliases to strings.`);
            }

            const out = {};

            for (const [key, val] of Object.entries(parsed)) {
                out[key.trim()] = String(val).trim();
            }

            result = out;
        }
        else {
            const entries = trimmed
                .split(/[\r\n,]+/)
                .map((part) => part.trim())
                .filter((part) => part !== "");

            if (entries.length === 1 && !entries[0].includes("=") && allowBareSingleAlias !== null) {
                result = { [allowBareSingleAlias]: entries[0] };
            }
            else {
                const out = {};

                for (const entry of entries) {
                    const eqIndex = entry.indexOf("=");

                    if (eqIndex <= 0 || eqIndex === entry.length - 1) {
                        throw new Error(
                            `Invalid entry "${entry}" in ${fieldLabel}; expected "alias=value" (for example "app=0.2.3").`,
                        );
                    }

                    const alias = entry.slice(0, eqIndex).trim();
                    const value = entry.slice(eqIndex + 1).trim();
                    out[alias] = value;
                }

                result = out;
            }
        }
    }

    return result;
}

// =====================================================================================================================
// appends markdown to $GITHUB_STEP_SUMMARY when running in GitHub Actions
function appendStepSummary(markdown) {
    const summaryPath = process.env.GITHUB_STEP_SUMMARY ?? "";

    if (summaryPath !== "") {
        fs.appendFileSync(summaryPath, `${markdown}\n`, "utf8");
    }
}

// =====================================================================================================================
// sends one authenticated JSON REST call to YardDog
async function callYarddogApi(yarddogOrigin, apiKey, method, apiPath, body, fetchImpl) {
    const response = await fetchImpl(`${yarddogOrigin}${apiPath}`, {
        method,
        headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Accept": "application/json",
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let json = null;

    if (text !== "") {
        try {
            json = JSON.parse(text);
        }
        catch {
            json = null;
        }
    }

    return {
        status: response.status,
        json,
        text,
    };
}

// =====================================================================================================================
// registers an immutable digest-pinned release in YardDog (and optionally queues a deployment), masking private server
// URLs and supporting graceful no-op skips when optional YardDog configuration is omitted
export async function runCreateYarddogRelease({
    env = process.env,
    fetchImpl = fetch,
} = {}) {
    const rawYarddogUrl = String(env.YARDDOG_URL ?? "").trim();
    const yarddogApiKey = String(env.YARDDOG_API_KEY ?? "").trim();
    const project = String(env.YARDDOG_PROJECT ?? "").trim();
    const version = String(env.RELEASE_VERSION ?? "").trim();
    const packageAlias = String(env.YARDDOG_PACKAGE_ALIAS ?? "app").trim() || "app";
    const singleDigest = String(env.IMAGE_DIGEST ?? "").trim();
    const rawPackages = String(env.YARDDOG_PACKAGES ?? "").trim();
    const rawDigests = String(env.YARDDOG_DIGESTS ?? "").trim();
    const explicitNote = String(env.RELEASE_NOTE ?? "").trim();
    const deployTo = String(env.YARDDOG_DEPLOY_TO ?? "").trim();
    const deployNote = String(env.DEPLOY_NOTE ?? "").trim();
    const ignoreExisting = String(env.IGNORE_EXISTING ?? "true").trim().toLowerCase() !== "false";
    const isRequired = String(env.YARDDOG_REQUIRED ?? "false").trim().toLowerCase() === "true";

    maskUrl(rawYarddogUrl);
    maskSecret(yarddogApiKey);

    let summaryResult;

    if (project === "" || rawYarddogUrl === "" || yarddogApiKey === "") {
        if (isRequired) {
            throw new Error(
                "YardDog release registration requires project, YARDDOG_URL, and YARDDOG_API_KEY when required=true.",
            );
        }

        console.log("Skipping YardDog release registration (project, YARDDOG_URL, or YARDDOG_API_KEY not configured).");
        appendGithubOutput("skipped", "true");
        appendGithubOutput("release_id", "");
        appendGithubOutput("release_version", "");
        appendGithubOutput("deployment_id", "");
        summaryResult = {
            skipped: true,
            releaseId: "",
            releaseVersion: "",
            deploymentId: "",
        };
    }
    else {
        const yarddogOrigin = normalizeOrigin(rawYarddogUrl, "YARDDOG_URL");
        const packageVersions = rawPackages !== ""
            ? parseAliasMap(rawPackages, "packages")
            : (version !== "" ? { [packageAlias]: version } : {});
        const aliases = Object.keys(packageVersions);

        if (aliases.length === 0) {
            throw new Error("Either version (with package_alias) or packages (alias=version) must be provided.");
        }

        const singleAlias = aliases.length === 1 ? aliases[0] : null;
        const packageDigests = rawDigests !== ""
            ? parseAliasMap(rawDigests, "digests", singleAlias)
            : (singleDigest !== "" && singleAlias !== null ? { [singleAlias]: singleDigest } : {});

        let defaultNote = "";
        const ghRepo = String(env.GITHUB_REPOSITORY ?? "").trim();
        const ghSha = String(env.GITHUB_SHA ?? "").trim();
        const ghServer = String(env.GITHUB_SERVER_URL ?? "").trim().replace(/\/+$/, "");
        const ghRunId = String(env.GITHUB_RUN_ID ?? "").trim();

        if (ghRepo !== "" && ghSha !== "") {
            const shortSha = ghSha.slice(0, 7);
            const runSuffix = ghServer !== "" && ghRunId !== ""
                ? ` (${ghServer}/${ghRepo}/actions/runs/${ghRunId})`
                : "";
            defaultNote = `Published by GitHub Actions from ${ghRepo}@${shortSha}${runSuffix}`;
        }

        const releasePayload = {
            project,
            packageVersions,
        };

        if (Object.keys(packageDigests).length > 0) {
            releasePayload.packageDigests = packageDigests;
        }

        if (version !== "") {
            releasePayload.version = version;
        }

        if (explicitNote !== "" || defaultNote !== "") {
            releasePayload.note = explicitNote !== "" ? explicitNote : defaultNote;
        }

        const createResult = await callYarddogApi(
            yarddogOrigin,
            yarddogApiKey,
            "POST",
            "/api/releases",
            releasePayload,
            fetchImpl,
        );
        let release = null;

        if ((createResult.status === 201 || createResult.status === 200) && createResult.json !== null) {
            release = createResult.json.release ?? createResult.json;
            console.log(
                `Registered YardDog release ${release.version} (id=${String(release.id)}) for project "${project}".`,
            );
        }
        else if (createResult.status === 409 && ignoreExisting) {
            const existingId = createResult.json?.releaseId ?? createResult.json?.release?.id ?? null;

            if (existingId === null) {
                throw new Error("YardDog returned HTTP 409 without a releaseId.");
            }

            const existingResult = await callYarddogApi(
                yarddogOrigin,
                yarddogApiKey,
                "GET",
                `/api/releases/${encodeURIComponent(existingId)}`,
                undefined,
                fetchImpl,
            );

            if (existingResult.status !== 200 || existingResult.json === null) {
                throw new Error(
                    `Release already exists (${String(existingId)}), and fetching it failed with HTTP ${String(existingResult.status)}.`,
                );
            }

            release = existingResult.json;
            console.log(
                `YardDog release ${release.version} (id=${String(release.id)}) already exists; continuing cleanly.`,
            );
        }
        else {
            const detail = createResult.json?.message ?? createResult.json?.error ?? createResult.text;
            throw new Error(`YardDog POST /api/releases failed (HTTP ${String(createResult.status)}): ${detail}`);
        }

        let deploymentId = "";
        let deploymentEnvironmentName = "";
        let deploymentStatus = "";

        if (deployTo !== "") {
            const deployPayload = {
                releaseId: release.id,
                environment: deployTo,
                ...(deployNote !== "" ? { note: deployNote } : {}),
            };
            const deployResult = await callYarddogApi(
                yarddogOrigin,
                yarddogApiKey,
                "POST",
                "/api/deployments",
                deployPayload,
                fetchImpl,
            );

            if ((deployResult.status !== 202 && deployResult.status !== 201 && deployResult.status !== 200) || deployResult.json === null) {
                const detail = deployResult.json?.message ?? deployResult.json?.error ?? deployResult.text;
                throw new Error(
                    `Release ${release.version} was registered (${String(release.id)}), but deploying to "${deployTo}" `
                    + `failed (HTTP ${String(deployResult.status)}): ${detail}`,
                );
            }

            deploymentId = String(deployResult.json.id ?? "");
            deploymentEnvironmentName = String(deployResult.json.environment?.name ?? deployTo);
            deploymentStatus = String(deployResult.json.status ?? "queued");
            console.log(
                `Queued YardDog deployment ${deploymentId} of ${release.version} to "${deploymentEnvironmentName}".`,
            );
        }

        appendGithubOutput("skipped", "false");
        appendGithubOutput("release_id", release.id);
        appendGithubOutput("release_version", release.version);
        appendGithubOutput("deployment_id", deploymentId);

        const packageLines = (Array.isArray(release.packages) ? release.packages : [])
            .map((pkg) => `- \`${pkg.alias}\` (\`${pkg.name}\`): \`${pkg.version}\`${pkg.digest ? ` @ \`${pkg.digest}\`` : ""}`)
            .join("\n");
        const deployLine = deploymentId !== ""
            ? `- **Deployment**: \`${deploymentEnvironmentName}\` (\`${deploymentStatus}\`, id=\`${deploymentId}\`)\n`
            : "";

        appendStepSummary(
            `### YardDog Release Registered\n`
            + `- **Project**: ${release.project?.name ?? project}\n`
            + `- **Release**: \`${release.version}\` (id=\`${String(release.id)}\`)\n`
            + deployLine
            + (packageLines !== "" ? `${packageLines}\n` : ""),
        );

        summaryResult = {
            skipped: false,
            releaseId: String(release.id),
            releaseVersion: String(release.version),
            deploymentId,
        };
    }

    return summaryResult;
}

const isDirectEntry = process.argv[1] !== undefined
    && import.meta.url === url.pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
    runCreateYarddogRelease().catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`::error::${message}`);
        process.exit(1);
    });
}
