import * as os from "node:os";
import * as path from "node:path";
import {
    appendGithubEnv,
    appendGithubOutput,
    buildAuthenticatedPypiSimpleUrl,
    maskSecret,
    maskUrl,
    normalizeOrigin,
    resolveOciRegistryHost,
    writePackratPipConf,
} from "./packrat-common.mjs";

// =====================================================================================================================
// configures an isolated 0600 pip.conf (and uv index env var) for PackRat PyPI without modifying workspace files
function main() {
    const rawPackratUrl = (process.env.PACKRAT_URL ?? "").trim();
    const rawApiKey = (process.env.PACKRAT_API_KEY ?? "").trim();
    const rawOciRegistry = (process.env.PACKRAT_OCI_REGISTRY ?? "").trim();
    const repository = (process.env.PACKRAT_PYPI_REPOSITORY ?? "main").trim() || "main";
    const extraIndex = (process.env.PACKRAT_PYPI_EXTRA_INDEX ?? "true").trim() !== "false";

    maskUrl(rawPackratUrl);
    maskUrl(rawOciRegistry);
    maskSecret(rawApiKey);

    if (rawPackratUrl === "" || rawApiKey === "") {
        const isRequired = (process.env.PACKRAT_REQUIRED ?? "false").trim() === "true";

        if (isRequired) {
            throw new Error("PACKRAT_URL and PACKRAT_API_KEY secrets are required for this job.");
        }

        console.log("PackRat credentials not set; falling back to public pypi.org.");
        appendGithubOutput("enabled", "false");
        appendGithubOutput("pip_conf_path", "");
        appendGithubOutput("simple_index_url", "");
    }
    else {
        const packratOrigin = normalizeOrigin(rawPackratUrl, "PACKRAT_URL");
        const ociRegistryHost = resolveOciRegistryHost(rawOciRegistry, packratOrigin);
        const simpleIndexUrl = buildAuthenticatedPypiSimpleUrl({
            packratOrigin,
            repository,
            token: rawApiKey,
        });
        maskSecret(simpleIndexUrl);

        const tempRoot = process.env.RUNNER_TEMP ?? os.tmpdir();
        const pipConfPath = writePackratPipConf({
            directory: path.join(tempRoot, "packrat-pypi-config"),
            fileName: "pip.conf",
            simpleIndexUrl,
            extraIndex,
        });

        appendGithubEnv("PIP_CONFIG_FILE", pipConfPath);
        appendGithubEnv(extraIndex ? "UV_EXTRA_INDEX_URL" : "UV_INDEX_URL", simpleIndexUrl);
        appendGithubOutput("enabled", "true");
        appendGithubOutput("pip_conf_path", pipConfPath);
        appendGithubOutput("simple_index_url", simpleIndexUrl);
        appendGithubOutput("packrat_origin", packratOrigin);
        appendGithubOutput("oci_registry", ociRegistryHost);
        console.log(
            `Configured PackRat PyPI ${extraIndex ? "extra-index-url" : "index-url"} against /pypi/${repository}/simple/.`,
        );
    }
}

main();
