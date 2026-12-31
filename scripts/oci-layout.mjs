import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const DIGEST_PATTERN = /^sha256:([0-9a-f]{64})$/;
const HASH_BUFFER_BYTES = 4 * 1024 * 1024;
const DEFAULT_UPLOAD_CHUNK_BYTES = 16 * 1024 * 1024;

// =====================================================================================================================
// extracts an OCI Image Layout tar archive into targetDirectory using system tar
export function extractOciLayoutArchive({ archivePath, targetDirectory }) {
    if (!fs.existsSync(archivePath)) {
        throw new Error(`OCI layout archive does not exist: ${archivePath}`);
    }

    fs.rmSync(targetDirectory, { recursive: true, force: true });
    fs.mkdirSync(targetDirectory, { recursive: true });
    childProcess.execFileSync("tar", ["-xf", archivePath, "-C", targetDirectory], {
        stdio: ["ignore", "pipe", "pipe"],
    });

    return targetDirectory;
}

// =====================================================================================================================
// resolves the on-disk blob path inside an OCI Image Layout directory and validates the sha256:<hex> format
export function resolveOciLayoutBlobPath(layoutDirectory, digest) {
    const match = String(digest ?? "").trim().match(DIGEST_PATTERN);

    if (match === null) {
        throw new Error(`Invalid OCI sha256 digest: "${String(digest)}".`);
    }

    return path.join(layoutDirectory, "blobs", "sha256", match[1]);
}

// =====================================================================================================================
// computes the streaming SHA-256 digest and byte size of a file without loading the entire blob into memory
function computeFileSha256AndSize(filePath) {
    if (!fs.existsSync(filePath)) {
        throw new Error(`Missing OCI blob file on disk: ${filePath}`);
    }

    const hash = crypto.createHash("sha256");
    const buffer = Buffer.allocUnsafe(HASH_BUFFER_BYTES);
    const fd = fs.openSync(filePath, "r");
    let totalBytes = 0;

    try {
        let bytesRead = fs.readSync(fd, buffer, 0, buffer.length, totalBytes);

        while (bytesRead > 0) {
            hash.update(buffer.subarray(0, bytesRead));
            totalBytes += bytesRead;
            bytesRead = fs.readSync(fd, buffer, 0, buffer.length, totalBytes);
        }
    }
    finally {
        fs.closeSync(fd);
    }

    return {
        digest: `sha256:${hash.digest("hex")}`,
        size: totalBytes,
    };
}

// =====================================================================================================================
// validates one OCI descriptor against its blob file in blobs/sha256/<hex>
function verifyDescriptorBlob(layoutDirectory, descriptor, label) {
    if (
        typeof descriptor !== "object"
        || descriptor === null
        || typeof descriptor.mediaType !== "string"
        || descriptor.mediaType.trim() === ""
        || typeof descriptor.digest !== "string"
        || typeof descriptor.size !== "number"
        || !Number.isInteger(descriptor.size)
        || descriptor.size < 0
    ) {
        throw new Error(`Malformed OCI descriptor for ${label}.`);
    }

    const blobPath = resolveOciLayoutBlobPath(layoutDirectory, descriptor.digest);
    const actual = computeFileSha256AndSize(blobPath);

    if (actual.size !== descriptor.size) {
        throw new Error(
            `OCI blob size mismatch for ${label} (${descriptor.digest}): expected ${String(descriptor.size)} bytes, `
            + `found ${String(actual.size)} bytes.`,
        );
    }

    if (actual.digest !== descriptor.digest) {
        throw new Error(
            `OCI blob digest mismatch for ${label}: expected ${descriptor.digest}, computed ${actual.digest}.`,
        );
    }

    return {
        mediaType: descriptor.mediaType.trim(),
        digest: descriptor.digest,
        size: descriptor.size,
    };
}

// =====================================================================================================================
// inspects and cryptographically verifies an OCI Image Layout directory, returning the root descriptor plus all
// referenced blobs and child manifests in topological post-order (children before parent)
export function inspectOciLayout({ layoutDirectory, expectedDigest = "" }) {
    const layoutMarkerPath = path.join(layoutDirectory, "oci-layout");
    const indexPath = path.join(layoutDirectory, "index.json");

    if (!fs.existsSync(layoutMarkerPath) || !fs.existsSync(indexPath)) {
        throw new Error(`Directory is not a valid OCI Image Layout (missing oci-layout or index.json): ${layoutDirectory}`);
    }

    const layoutMarker = JSON.parse(fs.readFileSync(layoutMarkerPath, "utf8"));

    if (layoutMarker?.imageLayoutVersion !== "1.0.0") {
        throw new Error(`Unsupported OCI imageLayoutVersion: "${String(layoutMarker?.imageLayoutVersion)}".`);
    }

    const indexDoc = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    const manifests = Array.isArray(indexDoc?.manifests) ? indexDoc.manifests : [];

    if (manifests.length === 0) {
        throw new Error("OCI layout index.json contains no manifest descriptors.");
    }

    const trimmedExpected = String(expectedDigest ?? "").trim();
    let rawRootDescriptor = null;

    if (trimmedExpected !== "") {
        rawRootDescriptor = manifests.find((entry) => entry?.digest === trimmedExpected) ?? null;

        if (rawRootDescriptor === null) {
            throw new Error(`Expected digest ${trimmedExpected} was not found in OCI layout index.json.`);
        }
    }
    else if (manifests.length === 1) {
        rawRootDescriptor = manifests[0];
    }
    else {
        throw new Error(
            `OCI layout index.json contains ${String(manifests.length)} top-level descriptors; specify expectedDigest.`,
        );
    }

    const rootDescriptor = verifyDescriptorBlob(layoutDirectory, rawRootDescriptor, "root manifest");
    const blobMap = new Map();
    const childManifestMap = new Map();
    const visiting = new Set();

    const visitManifest = (descriptor, isRoot) => {
        if (visiting.has(descriptor.digest)) {
            throw new Error(`Cycle detected in OCI manifest graph at ${descriptor.digest}.`);
        }

        visiting.add(descriptor.digest);
        const manifestBytes = fs.readFileSync(resolveOciLayoutBlobPath(layoutDirectory, descriptor.digest));
        let doc;

        try {
            doc = JSON.parse(manifestBytes.toString("utf8"));
        }
        catch {
            throw new Error(`OCI manifest ${descriptor.digest} is not valid JSON.`);
        }

        if (Array.isArray(doc?.manifests)) {
            for (const childRaw of doc.manifests) {
                const verifiedChild = verifyDescriptorBlob(
                    layoutDirectory,
                    childRaw,
                    `child manifest of ${descriptor.digest}`,
                );
                visitManifest(verifiedChild, false);
            }
        }

        if (doc?.config !== undefined && doc?.config !== null) {
            const verifiedConfig = verifyDescriptorBlob(
                layoutDirectory,
                doc.config,
                `config blob of ${descriptor.digest}`,
            );

            if (!blobMap.has(verifiedConfig.digest)) {
                blobMap.set(verifiedConfig.digest, verifiedConfig);
            }
        }

        if (Array.isArray(doc?.layers)) {
            for (const layerRaw of doc.layers) {
                const verifiedLayer = verifyDescriptorBlob(
                    layoutDirectory,
                    layerRaw,
                    `layer blob of ${descriptor.digest}`,
                );

                if (!blobMap.has(verifiedLayer.digest)) {
                    blobMap.set(verifiedLayer.digest, verifiedLayer);
                }
            }
        }

        visiting.delete(descriptor.digest);

        if (!isRoot && !childManifestMap.has(descriptor.digest)) {
            childManifestMap.set(descriptor.digest, descriptor);
        }
    };

    visitManifest(rootDescriptor, true);

    return {
        rootDescriptor,
        blobs: Array.from(blobMap.values()),
        childManifests: Array.from(childManifestMap.values()),
    };
}

// =====================================================================================================================
// writes build-time OCI metadata (digest, version, provenance, lockfile runtime dependencies) alongside oci-image.tar
export function writeOciBuildMetadata({
    metadataPath,
    version,
    commit,
    builtAt,
    layoutInfo,
    provenance,
    resolvedDependencies,
}) {
    const payload = {
        schemaVersion: 1,
        version,
        digest: layoutInfo.rootDescriptor.digest,
        mediaType: layoutInfo.rootDescriptor.mediaType,
        size: layoutInfo.rootDescriptor.size,
        commit,
        builtAt,
        provenance: provenance ?? {},
        resolvedDependencies: Array.isArray(resolvedDependencies) ? resolvedDependencies : [],
    };
    fs.mkdirSync(path.dirname(metadataPath), { recursive: true });
    fs.writeFileSync(metadataPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");

    return payload;
}

// =====================================================================================================================
// reads and validates oci-metadata.json produced by build-oci.yaml
export function readOciBuildMetadata(metadataPath) {
    if (!fs.existsSync(metadataPath)) {
        throw new Error(`Missing OCI build metadata file: ${metadataPath}`);
    }

    const parsed = JSON.parse(fs.readFileSync(metadataPath, "utf8"));

    if (
        typeof parsed !== "object"
        || parsed === null
        || typeof parsed.version !== "string"
        || parsed.version.trim() === ""
        || !DIGEST_PATTERN.test(String(parsed.digest ?? ""))
    ) {
        throw new Error(`Invalid OCI build metadata in ${metadataPath}.`);
    }

    return parsed;
}

// =====================================================================================================================
// parses a Docker/OCI WWW-Authenticate: Bearer realm="...",service="...",scope="..." challenge header
export function parseBearerChallenge(wwwAuthenticateHeader) {
    const raw = String(wwwAuthenticateHeader ?? "").trim();
    let result = null;

    if (/^Bearer\s+/i.test(raw)) {
        const paramsText = raw.replace(/^Bearer\s+/i, "");
        const attributes = {};
        const attrRegex = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
        let match = attrRegex.exec(paramsText);

        while (match !== null) {
            attributes[match[1].toLowerCase()] = match[2];
            match = attrRegex.exec(paramsText);
        }

        if (typeof attributes.realm === "string" && attributes.realm.trim() !== "") {
            result = {
                realm: attributes.realm.trim(),
                service: attributes.service ?? "",
                scope: attributes.scope ?? "",
            };
        }
    }

    return result;
}

// =====================================================================================================================
// exchanges Basic credentials against a registry Bearer token endpoint (such as https://ghcr.io/token)
async function exchangeBearerToken({ challenge, repository, basicCredentials, fetchImpl }) {
    const tokenUrl = new URL(challenge.realm);

    if (challenge.service !== "") {
        tokenUrl.searchParams.set("service", challenge.service);
    }

    const requestedScope = challenge.scope !== ""
        ? challenge.scope
        : `repository:${repository}:pull,push`;
    tokenUrl.searchParams.set("scope", requestedScope);

    const response = await fetchImpl(tokenUrl.toString(), {
        method: "GET",
        headers: {
            "Authorization": `Basic ${basicCredentials}`,
            "Accept": "application/json",
        },
    });

    if (!response.ok) {
        const detail = await response.text();
        throw new Error(`OCI registry token exchange failed (HTTP ${String(response.status)}): ${detail}`);
    }

    const payload = await response.json();
    const token = String(payload?.token ?? payload?.access_token ?? "").trim();

    if (token === "") {
        throw new Error("OCI registry token response did not contain a token.");
    }

    return `Bearer ${token}`;
}

// =====================================================================================================================
// pushes a verified local OCI Image Layout DAG (blobs, child manifests, and tagged root manifest/index) to any OCI
// Distribution Spec v2 registry (including PackRat /v2/transactions/<id>/... and GHCR ghcr.io) using chunked PATCH
// uploads so layers > 64 MiB never trip single-request body limits
export async function pushOciLayoutToRegistry({
    layoutDirectory,
    rootDigest = "",
    registryOrigin,
    repository,
    tags,
    username,
    password,
    chunkSizeBytes = DEFAULT_UPLOAD_CHUNK_BYTES,
    fetchImpl = fetch,
}) {
    const normalizedRepo = String(repository ?? "").trim().replace(/^\/+|\/+$/g, "");
    const cleanTags = Array.from(
        new Set(
            (Array.isArray(tags) ? tags : [])
                .map((tag) => String(tag ?? "").trim())
                .filter((tag) => tag !== ""),
        ),
    );

    if (normalizedRepo === "") {
        throw new Error("Target OCI repository path is required.");
    }

    if (cleanTags.length === 0) {
        throw new Error("At least one target OCI tag is required.");
    }

    const parsedOrigin = new URL(registryOrigin);
    const baseOrigin = `${parsedOrigin.protocol}//${parsedOrigin.host}`;
    const layoutInfo = inspectOciLayout({
        layoutDirectory,
        expectedDigest: rootDigest,
    });

    const basicCredentials = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
    let authorizationHeader = `Basic ${basicCredentials}`;

    const probeResponse = await fetchImpl(`${baseOrigin}/v2/`, {
        method: "GET",
        headers: {
            "Authorization": authorizationHeader,
        },
    });

    if (probeResponse.status === 401) {
        const challenge = parseBearerChallenge(probeResponse.headers.get("www-authenticate"));

        if (challenge === null) {
            const detail = await probeResponse.text();
            throw new Error(`OCI registry authentication failed at ${baseOrigin}/v2/ (HTTP 401): ${detail}`);
        }

        authorizationHeader = await exchangeBearerToken({
            challenge: {
                ...challenge,
                scope: `repository:${normalizedRepo}:pull,push`,
            },
            repository: normalizedRepo,
            basicCredentials,
            fetchImpl,
        });
    }
    else if (!probeResponse.ok) {
        const detail = await probeResponse.text();
        throw new Error(
            `OCI registry v2 check failed at ${baseOrigin}/v2/ (HTTP ${String(probeResponse.status)}): ${detail}`,
        );
    }

    const registryRequest = async (urlOrPath, init = {}) => {
        const resolvedUrl = new URL(urlOrPath, baseOrigin);
        const isSameRegistryHost = resolvedUrl.host === parsedOrigin.host;
        const buildHeaders = () => ({
            ...(isSameRegistryHost ? { "Authorization": authorizationHeader } : {}),
            ...(init.headers ?? {}),
        });

        let response = await fetchImpl(resolvedUrl.toString(), {
            ...init,
            headers: buildHeaders(),
        });

        if (response.status === 401 && isSameRegistryHost) {
            const challenge = parseBearerChallenge(response.headers.get("www-authenticate"));

            if (challenge !== null) {
                authorizationHeader = await exchangeBearerToken({
                    challenge,
                    repository: normalizedRepo,
                    basicCredentials,
                    fetchImpl,
                });
                response = await fetchImpl(resolvedUrl.toString(), {
                    ...init,
                    headers: buildHeaders(),
                });
            }
        }

        return response;
    };

    let uploadedBlobs = 0;
    let skippedBlobs = 0;

    for (const blob of layoutInfo.blobs) {
        const headResponse = await registryRequest(`/v2/${normalizedRepo}/blobs/${blob.digest}`, {
            method: "HEAD",
        });

        if (headResponse.status === 200) {
            skippedBlobs += 1;
        }
        else {
            const startResponse = await registryRequest(`/v2/${normalizedRepo}/blobs/uploads/`, {
                method: "POST",
                headers: {
                    "Content-Length": "0",
                },
            });

            if (startResponse.status !== 202) {
                const detail = await startResponse.text();
                throw new Error(
                    `Failed to start OCI blob upload for ${blob.digest} (HTTP ${String(startResponse.status)}): ${detail}`,
                );
            }

            let uploadLocation = startResponse.headers.get("location");

            if (!uploadLocation) {
                throw new Error(`OCI registry omitted Location header when starting upload for ${blob.digest}.`);
            }

            let currentUploadUrl = new URL(uploadLocation, baseOrigin).toString();
            const blobPath = resolveOciLayoutBlobPath(layoutDirectory, blob.digest);

            if (blob.size > 0) {
                const chunkBuffer = Buffer.allocUnsafe(Math.min(chunkSizeBytes, blob.size));
                const fd = fs.openSync(blobPath, "r");
                let offset = 0;

                try {
                    while (offset < blob.size) {
                        const toRead = Math.min(chunkSizeBytes, blob.size - offset);
                        const bytesRead = fs.readSync(fd, chunkBuffer, 0, toRead, offset);

                        if (bytesRead <= 0) {
                            throw new Error(`Unexpected EOF reading OCI blob ${blob.digest} at offset ${String(offset)}.`);
                        }

                        const slice = Buffer.from(chunkBuffer.subarray(0, bytesRead));
                        const rangeEnd = offset + bytesRead - 1;
                        const patchResponse = await registryRequest(currentUploadUrl, {
                            method: "PATCH",
                            headers: {
                                "Content-Type": "application/octet-stream",
                                "Content-Length": String(bytesRead),
                                "Content-Range": `${String(offset)}-${String(rangeEnd)}`,
                            },
                            body: slice,
                        });

                        if (patchResponse.status !== 202 && patchResponse.status !== 204) {
                            const detail = await patchResponse.text();
                            throw new Error(
                                `Failed uploading chunk ${String(offset)}-${String(rangeEnd)} for ${blob.digest} `
                                + `(HTTP ${String(patchResponse.status)}): ${detail}`,
                            );
                        }

                        const nextLocation = patchResponse.headers.get("location");

                        if (nextLocation) {
                            currentUploadUrl = new URL(nextLocation, currentUploadUrl).toString();
                        }

                        offset += bytesRead;
                    }
                }
                finally {
                    fs.closeSync(fd);
                }
            }

            const finalizeUrl = new URL(currentUploadUrl, baseOrigin);
            finalizeUrl.searchParams.set("digest", blob.digest);

            const finalizeResponse = await registryRequest(finalizeUrl.toString(), {
                method: "PUT",
                headers: {
                    "Content-Length": "0",
                },
            });

            if (finalizeResponse.status !== 201) {
                const detail = await finalizeResponse.text();
                throw new Error(
                    `Failed finalizing OCI blob upload for ${blob.digest} (HTTP ${String(finalizeResponse.status)}): ${detail}`,
                );
            }

            uploadedBlobs += 1;
        }
    }

    for (const childManifest of layoutInfo.childManifests) {
        const headChild = await registryRequest(`/v2/${normalizedRepo}/manifests/${childManifest.digest}`, {
            method: "HEAD",
            headers: {
                "Accept": childManifest.mediaType,
            },
        });

        if (headChild.status !== 200) {
            const childBytes = fs.readFileSync(resolveOciLayoutBlobPath(layoutDirectory, childManifest.digest));
            const putChild = await registryRequest(`/v2/${normalizedRepo}/manifests/${childManifest.digest}`, {
                method: "PUT",
                headers: {
                    "Content-Type": childManifest.mediaType,
                    "Content-Length": String(childBytes.length),
                },
                body: childBytes,
            });

            if (putChild.status !== 201 && putChild.status !== 200) {
                const detail = await putChild.text();
                throw new Error(
                    `Failed pushing child OCI manifest ${childManifest.digest} `
                    + `(HTTP ${String(putChild.status)}): ${detail}`,
                );
            }
        }
    }

    const rootBytes = fs.readFileSync(resolveOciLayoutBlobPath(layoutDirectory, layoutInfo.rootDescriptor.digest));

    for (const tag of cleanTags) {
        const putRoot = await registryRequest(`/v2/${normalizedRepo}/manifests/${encodeURIComponent(tag)}`, {
            method: "PUT",
            headers: {
                "Content-Type": layoutInfo.rootDescriptor.mediaType,
                "Content-Length": String(rootBytes.length),
            },
            body: rootBytes,
        });

        if (putRoot.status !== 201 && putRoot.status !== 200) {
            const detail = await putRoot.text();
            throw new Error(
                `Failed pushing OCI manifest tag "${tag}" (HTTP ${String(putRoot.status)}): ${detail}`,
            );
        }

        const reportedDigest = (putRoot.headers.get("docker-content-digest") ?? "").trim();

        if (reportedDigest !== "" && reportedDigest !== layoutInfo.rootDescriptor.digest) {
            throw new Error(
                `Registry reported digest ${reportedDigest} for tag "${tag}", expected ${layoutInfo.rootDescriptor.digest}.`,
            );
        }
    }

    return {
        digest: layoutInfo.rootDescriptor.digest,
        mediaType: layoutInfo.rootDescriptor.mediaType,
        tags: cleanTags,
        uploadedBlobs,
        skippedBlobs,
        pushedChildManifests: layoutInfo.childManifests.length,
    };
}
