import * as os from "node:os";
import * as path from "node:path";
import {
    appendGithubEnv,
    appendGithubOutput,
    maskSecret,
    maskUrl,
    normalizeOrigin,
    resolveOciRegistryHost,
    writePackratNpmrc,
} from "./packrat-common.mjs";

// =====================================================================================================================
// configures an isolated PackRat .npmrc userconfig for npm and pnpm without modifying tracked workspace files
function main() {
    const rawPackratUrl = (process.env.PACKRAT_URL ?? "").trim();
    const rawApiKey = (process.env.PACKRAT_API_KEY ?? "").trim();
    const rawOciRegistry = (process.env.PACKRAT_OCI_REGISTRY ?? "").trim();
    const scope = (process.env.PACKRAT_NPM_SCOPE ?? "@quantgebra").trim() || "@quantgebra";
    const repository = (process.env.PACKRAT_NPM_REPOSITORY ?? "main").trim() || "main";

    maskUrl(rawPackratUrl);
    maskUrl(rawOciRegistry);
    maskSecret(rawApiKey);

    if (rawPackratUrl === "" || rawApiKey === "") {
        const isRequired = (process.env.PACKRAT_REQUIRED ?? "false").trim() === "true";

        if (isRequired) {
            throw new Error("PACKRAT_URL and PACKRAT_API_KEY secrets are required for this job.");
        }

        console.log("PackRat credentials not set; falling back to public registry.npmjs.org.");
        appendGithubOutput("enabled", "false");
        appendGithubOutput("npmrc_path", "");
    }
    else {
        const packratOrigin = normalizeOrigin(rawPackratUrl, "PACKRAT_URL");
        const ociRegistryHost = resolveOciRegistryHost(rawOciRegistry, packratOrigin);
        const registryUrl = `${packratOrigin}/npm/${encodeURIComponent(repository)}`;
        const tempRoot = process.env.RUNNER_TEMP ?? os.tmpdir();
        const npmrcPath = writePackratNpmrc({
            directory: path.join(tempRoot, "packrat-npm-config"),
            scope,
            registryUrl,
            token: rawApiKey,
        });

        appendGithubEnv("NPM_CONFIG_USERCONFIG", npmrcPath);
        appendGithubOutput("enabled", "true");
        appendGithubOutput("npmrc_path", npmrcPath);
        appendGithubOutput("packrat_origin", packratOrigin);
        appendGithubOutput("oci_registry", ociRegistryHost);
        console.log(`Configured scoped npm registry (${scope}) against PackRat /npm/${repository}.`);
    }
}

main();
