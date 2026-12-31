import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { appendGithubOutput, maskSecret } from "./packrat-common.mjs";
import {
    extractOciLayoutArchive,
    pushOciLayoutToRegistry,
    readOciBuildMetadata,
} from "./oci-layout.mjs";

// =====================================================================================================================
// pushes a pre-built OCI Image Layout artifact verbatim to GHCR (or another OCI Distribution Spec v2 registry),
// preserving the exact manifest/index sha256 digest without rebuilding
async function main() {
    const archivePath = (process.env.OCI_ARCHIVE_PATH ?? "").trim();
    const metadataPath = (process.env.OCI_METADATA_PATH ?? "").trim();
    const rawRegistry = (process.env.OCI_REGISTRY ?? "ghcr.io").trim() || "ghcr.io";
    const rawRepository = (process.env.GHCR_REPOSITORY ?? process.env.GITHUB_REPOSITORY ?? "").trim();
    const ghcrRepository = rawRepository.replace(/^\/+|\/+$/g, "").toLowerCase();
    const expectedVersion = (process.env.EXPECTED_VERSION ?? "").trim();
    const rawExtraTags = (process.env.EXTRA_TAGS ?? "").trim();
    const username = (process.env.REGISTRY_USERNAME ?? process.env.GITHUB_ACTOR ?? "github-actions").trim();
    const token = (process.env.REGISTRY_TOKEN ?? "").trim();

    maskSecret(token);

    if (token === "") {
        throw new Error("Missing required REGISTRY_TOKEN (GITHUB_TOKEN with packages: write or PAT).");
    }

    if (archivePath === "" || metadataPath === "" || ghcrRepository === "") {
        throw new Error("OCI_ARCHIVE_PATH, OCI_METADATA_PATH, and GHCR_REPOSITORY are required.");
    }

    const metadata = readOciBuildMetadata(metadataPath);

    if (expectedVersion !== "" && metadata.version !== expectedVersion) {
        throw new Error(
            `OCI artifact version mismatch: metadata has "${metadata.version}", workflow expected "${expectedVersion}".`,
        );
    }

    const version = metadata.version;
    const digest = metadata.digest;
    const extraTags = rawExtraTags === ""
        ? []
        : rawExtraTags
            .split(/[\s,]+/)
            .map((entry) => entry.trim())
            .filter((entry) => entry !== "");
    const tags = Array.from(new Set([version, ...extraTags]));
    const registryOrigin = /^https?:\/\//i.test(rawRegistry)
        ? rawRegistry.replace(/\/+$/, "")
        : `https://${rawRegistry.replace(/\/+$/, "")}`;
    const registryHost = new URL(registryOrigin).host;

    const tempRoot = process.env.RUNNER_TEMP ?? os.tmpdir();
    const layoutDirectory = fs.mkdtempSync(path.join(tempRoot, "oci-ghcr-push-"));

    try {
        extractOciLayoutArchive({
            archivePath,
            targetDirectory: layoutDirectory,
        });

        const pushSummary = await pushOciLayoutToRegistry({
            layoutDirectory,
            rootDigest: digest,
            registryOrigin,
            repository: ghcrRepository,
            tags,
            username,
            password: token,
        });

        console.log(
            `Published ${registryHost}/${ghcrRepository} (${tags.join(", ")}) @ ${digest}: `
            + `${String(pushSummary.uploadedBlobs)} blobs uploaded, ${String(pushSummary.skippedBlobs)} reused.`,
        );
    }
    finally {
        fs.rmSync(layoutDirectory, { recursive: true, force: true });
    }

    appendGithubOutput("version", version);
    appendGithubOutput("digest", digest);
    appendGithubOutput("image", `${registryHost}/${ghcrRepository}:${version}`);
}

main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error::${message}`);
    process.exit(1);
});
