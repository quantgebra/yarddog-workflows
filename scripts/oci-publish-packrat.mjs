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
    resolveOciRegistryHost,
    startPackratTransaction,
    updatePackratTransactionMetadata,
} from "./packrat-common.mjs";
import {
    extractOciLayoutArchive,
    pushOciLayoutToRegistry,
    readOciBuildMetadata,
} from "./oci-layout.mjs";

// =====================================================================================================================
// determines the scheme+host origin for PackRat's OCI /v2 endpoint (supporting explicit http(s):// in PACKRAT_OCI_REGISTRY
// or inheriting the scheme of PACKRAT_URL)
function resolveOciRegistryOrigin(rawOciRegistry, packratOrigin) {
    const host = resolveOciRegistryHost(rawOciRegistry, packratOrigin);
    const trimmedRaw = String(rawOciRegistry ?? "").trim();
    let protocol = new URL(packratOrigin).protocol;

    if (/^https?:\/\//i.test(trimmedRaw)) {
        protocol = new URL(trimmedRaw).protocol;
    }

    return `${protocol}//${host}`;
}

// =====================================================================================================================
// stages a pre-built OCI Image Layout artifact into an isolated PackRat OCI transaction, attaches build-time lockfile
// dependencies + GitHub provenance, and commits atomically (cancelling on failure)
async function main() {
    const rawPackratUrl = (process.env.PACKRAT_URL ?? "").trim();
    const rawOciRegistry = (process.env.PACKRAT_OCI_REGISTRY ?? "").trim();
    const packratApiKey = (process.env.PACKRAT_API_KEY ?? "").trim();
    const archivePath = (process.env.OCI_ARCHIVE_PATH ?? "").trim();
    const metadataPath = (process.env.OCI_METADATA_PATH ?? "").trim();
    const ociRepository = (process.env.OCI_REPOSITORY ?? "").trim().replace(/^\/+|\/+$/g, "");
    const ociRepositoryName = (process.env.PACKRAT_OCI_REPOSITORY_NAME ?? "main").trim() || "main";
    const expectedVersion = (process.env.EXPECTED_VERSION ?? "").trim();
    const channelTag = (process.env.CHANNEL_TAG ?? "").trim();

    maskUrl(rawPackratUrl);
    maskUrl(rawOciRegistry);
    maskSecret(packratApiKey);

    const packratOrigin = normalizeOrigin(rawPackratUrl, "PACKRAT_URL");

    if (packratApiKey === "") {
        throw new Error("Missing required PACKRAT_API_KEY secret.");
    }

    if (archivePath === "" || metadataPath === "" || ociRepository === "") {
        throw new Error("OCI_ARCHIVE_PATH, OCI_METADATA_PATH, and OCI_REPOSITORY are required.");
    }

    const metadata = readOciBuildMetadata(metadataPath);

    if (expectedVersion !== "" && metadata.version !== expectedVersion) {
        throw new Error(
            `OCI artifact version mismatch: metadata has "${metadata.version}", workflow expected "${expectedVersion}".`,
        );
    }

    const version = metadata.version;
    const digest = metadata.digest;
    const tags = channelTag !== "" && channelTag !== version ? [version, channelTag] : [version];
    const provenance = Object.keys(metadata.provenance ?? {}).length > 0
        ? metadata.provenance
        : githubProvenanceFromEnv();
    const resolvedDependencies = Array.isArray(metadata.resolvedDependencies) ? metadata.resolvedDependencies : [];
    const ociRegistryOrigin = resolveOciRegistryOrigin(rawOciRegistry, packratOrigin);

    const tempRoot = process.env.RUNNER_TEMP ?? os.tmpdir();
    const layoutDirectory = fs.mkdtempSync(path.join(tempRoot, "oci-packrat-push-"));

    try {
        extractOciLayoutArchive({
            archivePath,
            targetDirectory: layoutDirectory,
        });

        const transaction = await startPackratTransaction(packratOrigin, packratApiKey, provenance);
        console.log(`Opened PackRat OCI staging transaction ${transaction.id}.`);

        try {
            const pushSummary = await pushOciLayoutToRegistry({
                layoutDirectory,
                rootDigest: digest,
                registryOrigin: ociRegistryOrigin,
                repository: `transactions/${transaction.id}/${ociRepository}`,
                tags,
                username: "packrat",
                password: packratApiKey,
            });

            await updatePackratTransactionMetadata(packratOrigin, packratApiKey, transaction.id, {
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

            await commitPackratTransaction(packratOrigin, packratApiKey, transaction.id);
            console.log(
                `Committed PackRat OCI transaction ${transaction.id} for ${ociRepository}@${version} (${digest}): `
                + `${String(pushSummary.uploadedBlobs)} blobs uploaded, ${String(pushSummary.skippedBlobs)} reused, `
                + `${String(resolvedDependencies.length)} runtime dependencies recorded.`,
            );
        }
        catch (error) {
            await cancelPackratTransaction(packratOrigin, packratApiKey, transaction.id);
            throw error;
        }
    }
    finally {
        fs.rmSync(layoutDirectory, { recursive: true, force: true });
    }

    appendGithubOutput("version", version);
    appendGithubOutput("digest", digest);
    appendGithubOutput("oci_repository", ociRepository);
}

main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error::${message}`);
    process.exit(1);
});
