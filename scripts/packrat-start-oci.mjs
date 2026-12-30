import {
    appendGithubOutput,
    githubProvenanceFromEnv,
    maskSecret,
    maskUrl,
    normalizeOrigin,
    startPackratTransaction,
} from "./packrat-common.mjs";

// =====================================================================================================================
// opens an isolated PackRat OCI staging transaction carrying GitHub build provenance prior to docker/build-push-action
async function main() {
    const rawPackratUrl = (process.env.PACKRAT_URL ?? "").trim();
    const packratApiKey = (process.env.PACKRAT_API_KEY ?? "").trim();

    maskUrl(rawPackratUrl);
    maskSecret(packratApiKey);

    const packratOrigin = normalizeOrigin(rawPackratUrl, "PACKRAT_URL");

    if (packratApiKey === "") {
        throw new Error("Missing required PACKRAT_API_KEY secret.");
    }

    const provenance = githubProvenanceFromEnv();
    const transaction = await startPackratTransaction(packratOrigin, packratApiKey, provenance);
    appendGithubOutput("txn_id", transaction.id);
    console.log(`Opened PackRat OCI staging transaction ${transaction.id}.`);
}

main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error::${message}`);
    process.exit(1);
});
