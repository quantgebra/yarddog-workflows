import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { appendGithubOutput, githubProvenanceFromEnv } from "./packrat-common.mjs";
import { extractWorkspaceOciDependencies } from "./packrat-lockfiles.mjs";
import {
    extractOciLayoutArchive,
    inspectOciLayout,
    writeOciBuildMetadata,
} from "./oci-layout.mjs";

// =====================================================================================================================
// verifies the BuildKit OCI Image Layout archive produced by docker/build-push-action, captures build-time lockfile
// runtime dependencies + GitHub provenance into oci-metadata.json, and emits digest outputs
function main() {
    const archivePath = (process.env.OCI_ARCHIVE_PATH ?? "").trim();
    const metadataPath = (process.env.OCI_METADATA_PATH ?? "").trim();
    const version = (process.env.RELEASE_VERSION ?? "").trim();
    const commit = (process.env.BUILD_COMMIT ?? process.env.GITHUB_SHA ?? "").trim();
    const builtAt = (process.env.BUILD_TIME ?? new Date().toISOString()).trim();

    if (archivePath === "" || metadataPath === "" || version === "") {
        throw new Error("OCI_ARCHIVE_PATH, OCI_METADATA_PATH, and RELEASE_VERSION are required.");
    }

    const tempRoot = process.env.RUNNER_TEMP ?? os.tmpdir();
    const inspectDirectory = fs.mkdtempSync(path.join(tempRoot, "oci-inspect-"));

    try {
        extractOciLayoutArchive({
            archivePath,
            targetDirectory: inspectDirectory,
        });
        const layoutInfo = inspectOciLayout({
            layoutDirectory: inspectDirectory,
        });
        const provenance = githubProvenanceFromEnv();
        const resolvedDependencies = extractWorkspaceOciDependencies({
            repoRoot: process.cwd(),
            releaseVersion: version,
        });

        writeOciBuildMetadata({
            metadataPath,
            version,
            commit,
            builtAt,
            layoutInfo,
            provenance,
            resolvedDependencies,
        });

        appendGithubOutput("digest", layoutInfo.rootDescriptor.digest);
        appendGithubOutput("media_type", layoutInfo.rootDescriptor.mediaType);
        console.log(
            `Verified OCI Image Layout ${layoutInfo.rootDescriptor.digest} (${layoutInfo.rootDescriptor.mediaType}): `
            + `${String(layoutInfo.blobs.length)} blobs, ${String(layoutInfo.childManifests.length)} child manifests, `
            + `${String(resolvedDependencies.length)} lockfile dependencies recorded.`,
        );
    }
    finally {
        fs.rmSync(inspectDirectory, { recursive: true, force: true });
    }
}

main();
