import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
    extractOciLayoutArchive,
    inspectOciLayout,
    parseBearerChallenge,
    pushOciLayoutToRegistry,
    readOciBuildMetadata,
    writeOciBuildMetadata,
} from "../scripts/oci-layout.mjs";
import {
    parseAliasMap,
    runCreateYarddogRelease,
} from "../scripts/yarddog-create-release.mjs";

// =====================================================================================================================
// writes one content-addressed blob into <layoutDir>/blobs/sha256/<hex> and returns its OCI descriptor
function writeBlob(layoutDir, bytes, mediaType) {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, "utf8");
    const hex = crypto.createHash("sha256").update(buffer).digest("hex");
    const shaDir = path.join(layoutDir, "blobs", "sha256");
    fs.mkdirSync(shaDir, { recursive: true });
    fs.writeFileSync(path.join(shaDir, hex), buffer);

    return {
        mediaType,
        digest: `sha256:${hex}`,
        size: buffer.length,
    };
}

// =====================================================================================================================
// packs a synthetic OCI Image Layout directory (multi-platform index + empty & multi-chunk layers) into an archive
function createSampleMultiArchOciArchive(tempDir) {
    const layoutDir = path.join(tempDir, "sample-layout");
    fs.mkdirSync(layoutDir, { recursive: true });
    fs.writeFileSync(
        path.join(layoutDir, "oci-layout"),
        JSON.stringify({ imageLayoutVersion: "1.0.0" }),
    );

    const sharedLayerBytes = crypto.randomBytes(65_537);
    const emptyConfigDescriptor = writeBlob(
        layoutDir,
        Buffer.alloc(0),
        "application/vnd.oci.empty.v1+json",
    );
    const amd64ConfigDescriptor = writeBlob(
        layoutDir,
        JSON.stringify({ architecture: "amd64", os: "linux" }),
        "application/vnd.oci.image.config.v1+json",
    );
    const arm64ConfigDescriptor = writeBlob(
        layoutDir,
        JSON.stringify({ architecture: "arm64", os: "linux" }),
        "application/vnd.oci.image.config.v1+json",
    );
    const sharedLayerDescriptor = writeBlob(
        layoutDir,
        sharedLayerBytes,
        "application/vnd.oci.image.layer.v1.tar+gzip",
    );

    const amd64Manifest = {
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: amd64ConfigDescriptor,
        layers: [sharedLayerDescriptor, emptyConfigDescriptor],
    };
    const amd64ManifestDescriptor = {
        ...writeBlob(
            layoutDir,
            JSON.stringify(amd64Manifest),
            "application/vnd.oci.image.manifest.v1+json",
        ),
        platform: { architecture: "amd64", os: "linux" },
    };

    const arm64Manifest = {
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: arm64ConfigDescriptor,
        layers: [sharedLayerDescriptor],
    };
    const arm64ManifestDescriptor = {
        ...writeBlob(
            layoutDir,
            JSON.stringify(arm64Manifest),
            "application/vnd.oci.image.manifest.v1+json",
        ),
        platform: { architecture: "arm64", os: "linux" },
    };

    const rootIndex = {
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: [amd64ManifestDescriptor, arm64ManifestDescriptor],
    };
    const rootIndexDescriptor = writeBlob(
        layoutDir,
        JSON.stringify(rootIndex),
        "application/vnd.oci.image.index.v1+json",
    );

    fs.writeFileSync(
        path.join(layoutDir, "index.json"),
        JSON.stringify({
            schemaVersion: 2,
            mediaType: "application/vnd.oci.image.index.v1+json",
            manifests: [rootIndexDescriptor],
        }),
    );

    const archivePath = path.join(tempDir, "oci-image.tar");
    childProcess.execFileSync("tar", ["-cf", archivePath, "-C", layoutDir, "."]);

    return {
        archivePath,
        rootIndexDescriptor,
        amd64ManifestDescriptor,
        arm64ManifestDescriptor,
        sharedLayerDescriptor,
        sharedLayerBytes,
    };
}

describe("OCI Image Layout inspection & registry v2 pushing", () => {
    it("verifies multi-arch OCI layout archives, round-trips oci-metadata.json, and pushes chunked blobs with Basic auth (PackRat transaction layout)", async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "oci-test-packrat-"));

        try {
            const sample = createSampleMultiArchOciArchive(tempDir);
            const extractedDir = extractOciLayoutArchive({
                archivePath: sample.archivePath,
                targetDirectory: path.join(tempDir, "extracted"),
            });
            const layoutInfo = inspectOciLayout({
                layoutDirectory: extractedDir,
            });

            assert.equal(layoutInfo.rootDescriptor.digest, sample.rootIndexDescriptor.digest);
            assert.equal(layoutInfo.childManifests.length, 2);
            assert.equal(layoutInfo.blobs.length, 4);

            const metadataPath = path.join(tempDir, "oci-metadata.json");
            writeOciBuildMetadata({
                metadataPath,
                version: "0.2.3",
                commit: "abcdef1234567890",
                builtAt: "2026-12-30T20:00:00Z",
                layoutInfo,
                provenance: { githubRepo: "https://github.com/quantgebra/yarddog" },
                resolvedDependencies: [{ name: "@quantgebra/workdog-config", version: "0.2.2" }],
            });
            const loadedMeta = readOciBuildMetadata(metadataPath);
            assert.equal(loadedMeta.version, "0.2.3");
            assert.equal(loadedMeta.digest, sample.rootIndexDescriptor.digest);

            // Simulate PackRat transactional OCI endpoint (/v2/transactions/<id>/<repo>/...) with 16 KiB chunks
            const storedBlobs = new Map();
            const activeUploads = new Map();
            const storedManifests = new Map();
            const taggedManifests = new Map();
            let uploadSeq = 0;

            const mockPackratFetch = async (rawUrl, init = {}) => {
                const parsed = new URL(rawUrl);
                const method = (init.method ?? "GET").toUpperCase();
                const auth = init.headers?.Authorization ?? init.headers?.authorization ?? "";
                assert.match(auth, /^Basic /);

                if (parsed.pathname === "/v2/") {
                    return new Response("{}", { status: 200 });
                }

                const blobHeadMatch = parsed.pathname.match(/^\/v2\/(.+)\/blobs\/(sha256:[0-9a-f]{64})$/);

                if (blobHeadMatch && method === "HEAD") {
                    return new Response(null, {
                        status: storedBlobs.has(blobHeadMatch[2]) ? 200 : 404,
                    });
                }

                const startUploadMatch = parsed.pathname.match(/^\/v2\/(.+)\/blobs\/uploads\/$/);

                if (startUploadMatch && method === "POST") {
                    uploadSeq += 1;
                    const id = `upload-${String(uploadSeq)}`;
                    activeUploads.set(id, Buffer.alloc(0));

                    return new Response(null, {
                        status: 202,
                        headers: {
                            Location: `/v2/${startUploadMatch[1]}/blobs/uploads/${id}`,
                        },
                    });
                }

                const uploadSessionMatch = parsed.pathname.match(/^\/v2\/(.+)\/blobs\/uploads\/(upload-\d+)$/);

                if (uploadSessionMatch && method === "PATCH") {
                    const id = uploadSessionMatch[2];
                    const existing = activeUploads.get(id);
                    const chunk = Buffer.from(init.body);
                    const expectedRange = `${String(existing.length)}-${String(existing.length + chunk.length - 1)}`;
                    assert.equal(init.headers["Content-Range"], expectedRange);
                    activeUploads.set(id, Buffer.concat([existing, chunk]));

                    return new Response(null, {
                        status: 202,
                        headers: {
                            Location: `/v2/${uploadSessionMatch[1]}/blobs/uploads/${id}`,
                        },
                    });
                }

                if (uploadSessionMatch && method === "PUT") {
                    const id = uploadSessionMatch[2];
                    const digest = parsed.searchParams.get("digest");
                    const assembled = activeUploads.get(id);
                    const computed = `sha256:${crypto.createHash("sha256").update(assembled).digest("hex")}`;
                    assert.equal(computed, digest);
                    storedBlobs.set(digest, assembled);
                    activeUploads.delete(id);

                    return new Response(null, {
                        status: 201,
                        headers: {
                            "Docker-Content-Digest": digest,
                        },
                    });
                }

                const manifestMatch = parsed.pathname.match(/^\/v2\/(.+)\/manifests\/([^/]+)$/);

                if (manifestMatch && method === "HEAD") {
                    return new Response(null, {
                        status: storedManifests.has(manifestMatch[2]) ? 200 : 404,
                    });
                }

                if (manifestMatch && method === "PUT") {
                    const ref = decodeURIComponent(manifestMatch[2]);
                    const bodyBytes = Buffer.from(init.body);
                    const digest = `sha256:${crypto.createHash("sha256").update(bodyBytes).digest("hex")}`;
                    const doc = JSON.parse(bodyBytes.toString("utf8"));

                    // Enforce PackRat's strict child-before-parent invariant
                    for (const child of doc.manifests ?? []) {
                        assert.ok(
                            storedManifests.has(child.digest),
                            `Child manifest ${child.digest} must be uploaded before parent index`,
                        );
                    }

                    if (doc.config) {
                        assert.ok(storedBlobs.has(doc.config.digest), "Config blob must exist before manifest");
                    }

                    for (const layer of doc.layers ?? []) {
                        assert.ok(storedBlobs.has(layer.digest), "Layer blob must exist before manifest");
                    }

                    storedManifests.set(digest, bodyBytes);

                    if (!ref.startsWith("sha256:")) {
                        taggedManifests.set(ref, digest);
                    }

                    return new Response(null, {
                        status: 201,
                        headers: {
                            "Docker-Content-Digest": digest,
                        },
                    });
                }

                throw new Error(`Unexpected mock request: ${method} ${rawUrl}`);
            };

            const summary = await pushOciLayoutToRegistry({
                layoutDirectory: extractedDir,
                rootDigest: sample.rootIndexDescriptor.digest,
                registryOrigin: "https://packrat.example.test",
                repository: "transactions/txn-123/quantgebra/yarddog-server",
                tags: ["0.2.3", "main"],
                username: "packrat",
                password: "pr_test_secret",
                chunkSizeBytes: 16_384,
                fetchImpl: mockPackratFetch,
            });

            assert.equal(summary.digest, sample.rootIndexDescriptor.digest);
            assert.equal(summary.uploadedBlobs, 4);
            assert.equal(summary.skippedBlobs, 0);
            assert.equal(taggedManifests.get("0.2.3"), sample.rootIndexDescriptor.digest);
            assert.equal(taggedManifests.get("main"), sample.rootIndexDescriptor.digest);
            assert.deepEqual(storedBlobs.get(sample.sharedLayerDescriptor.digest), sample.sharedLayerBytes);
        }
        finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it("supports GHCR Bearer token exchange and preserves existing query strings (?_state=...) on upload Location headers", async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "oci-test-ghcr-"));

        try {
            const challenge = parseBearerChallenge(
                'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:user/image:pull"',
            );
            assert.deepEqual(challenge, {
                realm: "https://ghcr.io/token",
                service: "ghcr.io",
                scope: "repository:user/image:pull",
            });

            const sample = createSampleMultiArchOciArchive(tempDir);
            const extractedDir = extractOciLayoutArchive({
                archivePath: sample.archivePath,
                targetDirectory: path.join(tempDir, "extracted"),
            });

            let tokenExchanges = 0;
            const finalizedStateTokens = [];

            const mockGhcrFetch = async (rawUrl, init = {}) => {
                const parsed = new URL(rawUrl);
                const method = (init.method ?? "GET").toUpperCase();
                const auth = init.headers?.Authorization ?? "";

                if (parsed.origin === "https://ghcr.io" && parsed.pathname === "/token") {
                    assert.match(auth, /^Basic /);
                    assert.equal(parsed.searchParams.get("service"), "ghcr.io");
                    assert.equal(parsed.searchParams.get("scope"), "repository:quantgebra/yarddog-server:pull,push");
                    tokenExchanges += 1;

                    return new Response(JSON.stringify({ token: "gho_jwt_token_1" }), { status: 200 });
                }

                if (parsed.pathname === "/v2/" && auth.startsWith("Basic ")) {
                    return new Response("unauthorized", {
                        status: 401,
                        headers: {
                            "WWW-Authenticate": 'Bearer realm="https://ghcr.io/token",service="ghcr.io"',
                        },
                    });
                }

                assert.equal(auth, "Bearer gho_jwt_token_1");

                if (parsed.pathname.includes("/blobs/sha256:") && method === "HEAD") {
                    return new Response(null, { status: 404 });
                }

                if (parsed.pathname.endsWith("/blobs/uploads/") && method === "POST") {
                    return new Response(null, {
                        status: 202,
                        headers: {
                            Location: "/v2/quantgebra/yarddog-server/blobs/uploads/uuid-1?_state=hmac_step_1",
                        },
                    });
                }

                if (parsed.pathname.endsWith("/blobs/uploads/uuid-1") && method === "PATCH") {
                    assert.equal(parsed.searchParams.get("_state"), "hmac_step_1");

                    return new Response(null, {
                        status: 202,
                        headers: {
                            Location: "/v2/quantgebra/yarddog-server/blobs/uploads/uuid-1?_state=hmac_step_2",
                        },
                    });
                }

                if (parsed.pathname.endsWith("/blobs/uploads/uuid-1") && method === "PUT") {
                    finalizedStateTokens.push(parsed.searchParams.get("_state"));
                    assert.match(parsed.searchParams.get("digest") ?? "", /^sha256:[0-9a-f]{64}$/);

                    return new Response(null, { status: 201 });
                }

                if (parsed.pathname.includes("/manifests/") && method === "HEAD") {
                    return new Response(null, { status: 404 });
                }

                if (parsed.pathname.includes("/manifests/") && method === "PUT") {
                    return new Response(null, { status: 201 });
                }

                throw new Error(`Unexpected GHCR request: ${method} ${rawUrl}`);
            };

            const summary = await pushOciLayoutToRegistry({
                layoutDirectory: extractedDir,
                rootDigest: sample.rootIndexDescriptor.digest,
                registryOrigin: "https://ghcr.io",
                repository: "quantgebra/yarddog-server",
                tags: ["0.2.3", "latest"],
                username: "octocat",
                password: "ghs_test_token",
                chunkSizeBytes: 131_072,
                fetchImpl: mockGhcrFetch,
            });

            assert.equal(tokenExchanges, 1);
            assert.equal(summary.digest, sample.rootIndexDescriptor.digest);
            assert.ok(finalizedStateTokens.includes("hmac_step_2"));
            assert.ok(finalizedStateTokens.includes("hmac_step_1")); // 0-byte empty blob skips PATCH and preserves initial _state
        }
        finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
});

describe("Decoupled YardDog release registration helper", () => {
    it("parses single-alias, multi-alias, and JSON maps and handles 409 idempotent release + 202 deployment", async () => {
        assert.deepEqual(parseAliasMap("app=0.2.3, worker=0.2.2", "packages"), {
            app: "0.2.3",
            worker: "0.2.2",
        });
        assert.deepEqual(parseAliasMap("sha256:abcd", "digests", "app"), {
            app: "sha256:abcd",
        });

        const skipResult = await runCreateYarddogRelease({
            env: {
                YARDDOG_PROJECT: "",
                YARDDOG_URL: "",
                YARDDOG_API_KEY: "",
            },
            fetchImpl: async () => {
                throw new Error("Should not call fetch when skipped");
            },
        });
        assert.equal(skipResult.skipped, true);

        const calls = [];
        const deployedResult = await runCreateYarddogRelease({
            env: {
                YARDDOG_URL: "https://yarddog.example.test/",
                YARDDOG_API_KEY: "yd_test_key",
                YARDDOG_PROJECT: "PaceDog to Docker",
                RELEASE_VERSION: "0.2.3",
                YARDDOG_PACKAGE_ALIAS: "app",
                IMAGE_DIGEST: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
                YARDDOG_DEPLOY_TO: "Prod.Env",
                IGNORE_EXISTING: "true",
                GITHUB_REPOSITORY: "quantgebra/pacedog",
                GITHUB_SHA: "1234567890abcdef",
            },
            fetchImpl: async (rawUrl, init = {}) => {
                const parsed = new URL(rawUrl);
                calls.push({ method: init.method, pathname: parsed.pathname, body: init.body ? JSON.parse(init.body) : null });

                if (parsed.pathname === "/api/releases" && init.method === "POST") {
                    return new Response(
                        JSON.stringify({ error: "release_exists", releaseId: "rel-uuid-1" }),
                        { status: 409 },
                    );
                }

                if (parsed.pathname === "/api/releases/rel-uuid-1" && init.method === "GET") {
                    return new Response(
                        JSON.stringify({
                            id: "rel-uuid-1",
                            version: "0.2.3",
                            project: { id: "proj-1", name: "PaceDog to Docker" },
                            packages: [
                                {
                                    alias: "app",
                                    name: "quantgebra/pacedog-server",
                                    version: "0.2.3",
                                    digest: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
                                },
                            ],
                        }),
                        { status: 200 },
                    );
                }

                if (parsed.pathname === "/api/deployments" && init.method === "POST") {
                    return new Response(
                        JSON.stringify({
                            id: "dep-uuid-1",
                            status: "queued",
                            environment: { id: "env-1", name: "Prod.Env" },
                        }),
                        { status: 202 },
                    );
                }

                throw new Error(`Unexpected YardDog call: ${init.method} ${rawUrl}`);
            },
        });

        assert.equal(deployedResult.skipped, false);
        assert.equal(deployedResult.releaseId, "rel-uuid-1");
        assert.equal(deployedResult.deploymentId, "dep-uuid-1");
        assert.equal(calls.length, 3);
        assert.deepEqual(calls[0].body.packageVersions, { app: "0.2.3" });
        assert.deepEqual(calls[2].body, { releaseId: "rel-uuid-1", environment: "Prod.Env" });
    });
});
