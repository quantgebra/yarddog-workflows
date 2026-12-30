import {
    commitPackratTransaction,
    githubProvenanceFromEnv,
    maskSecret,
    maskUrl,
    normalizeOrigin,
    updatePackratTransactionMetadata,
} from "./packrat-common.mjs";
import { extractWorkspaceOciDependencies } from "./packrat-lockfiles.mjs";

// =====================================================================================================================
// attaches lockfile-resolved dependencies to the open PackRat OCI transaction, commits it atomically, and then
// optionally registers (and deploys) the digest-pinned release in YardDog
async function main() {
    const rawPackratUrl = (process.env.PACKRAT_URL ?? "").trim();
    const packratApiKey = (process.env.PACKRAT_API_KEY ?? "").trim();
    const transactionId = (process.env.PACKRAT_TRANSACTION_ID ?? "").trim();
    const rawYarddogUrl = (process.env.YARDDOG_URL ?? "").trim();
    const yarddogApiKey = (process.env.YARDDOG_API_KEY ?? "").trim();

    maskUrl(rawPackratUrl);
    maskSecret(packratApiKey);
    maskUrl(rawYarddogUrl);
    maskSecret(yarddogApiKey);

    const packratOrigin = normalizeOrigin(rawPackratUrl, "PACKRAT_URL");

    if (packratApiKey === "") {
        throw new Error("Missing required PACKRAT_API_KEY secret.");
    }

    const ociRepository = (process.env.OCI_REPOSITORY ?? "").trim().replace(/^\/+|\/+$/g, "");
    const ociRepositoryName = (process.env.PACKRAT_OCI_REPOSITORY_NAME ?? "main").trim() || "main";
    const version = (process.env.RELEASE_VERSION ?? "").trim();
    const digest = (process.env.IMAGE_DIGEST ?? "").trim();

    if (transactionId === "" || ociRepository === "" || version === "" || digest === "") {
        throw new Error("PACKRAT_TRANSACTION_ID, OCI_REPOSITORY, RELEASE_VERSION, and IMAGE_DIGEST are required.");
    }

    const provenance = githubProvenanceFromEnv();
    const resolvedDependencies = extractWorkspaceOciDependencies({
        repoRoot: process.cwd(),
        releaseVersion: version,
    });

    await updatePackratTransactionMetadata(packratOrigin, packratApiKey, transactionId, {
        ...provenance,
        dependencies: [
            {
                format: "oci",
                repository: ociRepositoryName,
                packageName: ociRepository,
                version: digest,
                dependencies: resolvedDependencies,
            },
        ],
    });

    await commitPackratTransaction(packratOrigin, packratApiKey, transactionId);
    console.log(
        `Committed PackRat OCI transaction ${transactionId} for ${ociRepository}@${version} (${digest}) `
        + `with ${String(resolvedDependencies.length)} resolved runtime dependencies.`,
    );

    const yarddogProject = (process.env.YARDDOG_PROJECT ?? "").trim();
    const yarddogAlias = (process.env.YARDDOG_PACKAGE_ALIAS ?? "app").trim() || "app";
    const yarddogDeployTo = (process.env.YARDDOG_DEPLOY_TO ?? "").trim();

    if (yarddogProject !== "" && rawYarddogUrl !== "" && yarddogApiKey !== "") {
        const yarddogOrigin = normalizeOrigin(rawYarddogUrl, "YARDDOG_URL");
        const releaseId = await registerYarddogRelease({
            yarddogOrigin,
            yarddogApiKey,
            project: yarddogProject,
            version,
            alias: yarddogAlias,
            digest,
        });

        if (yarddogDeployTo !== "" && releaseId !== null) {
            await triggerYarddogDeployment({
                yarddogOrigin,
                yarddogApiKey,
                releaseId,
                environmentSelector: yarddogDeployTo,
            });
        }
    }
}

// =====================================================================================================================
// registers an immutable digest-pinned release in YardDog (idempotent on 409 existing release)
async function registerYarddogRelease({
    yarddogOrigin,
    yarddogApiKey,
    project,
    version,
    alias,
    digest,
}) {
    const response = await fetch(`${yarddogOrigin}/api/releases`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${yarddogApiKey}`,
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        body: JSON.stringify({
            project,
            version,
            packageVersions: { [alias]: version },
            packageDigests: { [alias]: digest },
        }),
    });

    let releaseId = null;

    if (response.status === 201 || response.status === 200) {
        const body = await response.json();
        releaseId = body?.release?.id ?? body?.id ?? null;
        console.log(`Registered YardDog release ${version} for project "${project}" (id=${String(releaseId)}).`);
    }
    else if (response.status === 409) {
        const body = await response.json().catch(() => ({}));
        releaseId = body?.releaseId ?? body?.release?.id ?? null;
        console.log(`YardDog release ${version} for "${project}" already exists (id=${String(releaseId)}).`);
    }
    else {
        const detail = await response.text();
        throw new Error(`YardDog POST /api/releases failed (HTTP ${String(response.status)}): ${detail}`);
    }

    return releaseId;
}

// =====================================================================================================================
// resolves the target YardDog environment by name or UUID and queues a deployment
async function triggerYarddogDeployment({
    yarddogOrigin,
    yarddogApiKey,
    releaseId,
    environmentSelector,
}) {
    const envListResponse = await fetch(`${yarddogOrigin}/api/environments`, {
        headers: {
            "Authorization": `Bearer ${yarddogApiKey}`,
            "Accept": "application/json",
        },
    });

    if (!envListResponse.ok) {
        const detail = await envListResponse.text();
        throw new Error(`YardDog GET /api/environments failed (HTTP ${String(envListResponse.status)}): ${detail}`);
    }

    const envPayload = await envListResponse.json();
    const environments = Array.isArray(envPayload?.environments) ? envPayload.environments : [];
    const matched = environments.find(
        (env) => env.id === environmentSelector || env.name === environmentSelector,
    );

    if (!matched) {
        throw new Error(`YardDog environment "${environmentSelector}" was not found.`);
    }

    const deployResponse = await fetch(`${yarddogOrigin}/api/deployments`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${yarddogApiKey}`,
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        body: JSON.stringify({
            releaseId,
            environmentId: matched.id,
        }),
    });

    if (!deployResponse.ok) {
        const detail = await deployResponse.text();
        throw new Error(`YardDog POST /api/deployments failed (HTTP ${String(deployResponse.status)}): ${detail}`);
    }

    console.log(`Queued YardDog deployment of release ${releaseId} to "${matched.name}".`);
}

main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error::${message}`);
    process.exit(1);
});
