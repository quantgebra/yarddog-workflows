import {
    cancelPackratTransaction,
    maskSecret,
    maskUrl,
    normalizeOrigin,
} from "./packrat-common.mjs";

// =====================================================================================================================
// best-effort cleanup cancelling an open PackRat transaction if an OCI build or push fails before commit
async function main() {
    const rawPackratUrl = (process.env.PACKRAT_URL ?? "").trim();
    const packratApiKey = (process.env.PACKRAT_API_KEY ?? "").trim();
    const transactionId = (process.env.PACKRAT_TRANSACTION_ID ?? "").trim();

    maskUrl(rawPackratUrl);
    maskSecret(packratApiKey);

    if (rawPackratUrl !== "" && packratApiKey !== "" && transactionId !== "") {
        const packratOrigin = normalizeOrigin(rawPackratUrl, "PACKRAT_URL");
        const cancelled = await cancelPackratTransaction(packratOrigin, packratApiKey, transactionId);
        console.log(
            cancelled
                ? `Cancelled aborted PackRat OCI transaction ${transactionId}.`
                : `Skipped cancelling PackRat OCI transaction ${transactionId} (already closed or unreachable).`,
        );
    }
}

main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`::warning::${message}`);
});
