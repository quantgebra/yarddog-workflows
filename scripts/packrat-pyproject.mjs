// =====================================================================================================================
// normalizes a Python distribution name per PEP 503 (lowercase, runs of -, _, . collapsed to -)
export function normalizePypiPackageName(rawName) {
    return String(rawName ?? "").trim().toLowerCase().replace(/[-_.]+/g, "-");
}

// =====================================================================================================================
// parses package name, base version, format ("pep621" or "poetry"), and direct runtime dependency names from pyproject.toml
export function parsePyprojectMetadata(tomlText) {
    const sections = splitTomlSections(tomlText);
    const projectSection = sections.get("project");
    const poetrySection = sections.get("tool.poetry");

    let format = "";
    let name = "";
    let version = "";
    const directRuntimeDepNames = [];

    if (projectSection !== undefined) {
        format = "pep621";
        name = extractTomlStringKey(projectSection, "name");
        version = extractTomlStringKey(projectSection, "version");
        const rawDeps = extractTomlStringArray(projectSection, "dependencies");

        for (const spec of rawDeps) {
            const parsedReq = parsePep508RequirementName(spec);

            if (parsedReq !== "") {
                directRuntimeDepNames.push(parsedReq);
            }
        }
    }
    else if (poetrySection !== undefined) {
        format = "poetry";
        name = extractTomlStringKey(poetrySection, "name");
        version = extractTomlStringKey(poetrySection, "version");
        const poetryDepsSection = sections.get("tool.poetry.dependencies") ?? "";

        for (const rawLine of poetryDepsSection.split(/\r?\n/)) {
            const trimmed = stripTomlComment(rawLine).trim();

            if (trimmed === "" || !trimmed.includes("=")) {
                continue;
            }

            const eqIndex = trimmed.indexOf("=");
            const depKey = unquoteTomlKey(trimmed.slice(0, eqIndex).trim());

            if (depKey !== "" && depKey.toLowerCase() !== "python") {
                const rhs = trimmed.slice(eqIndex + 1).trim();

                if (!/\boptional\s*=\s*true\b/.test(rhs)) {
                    directRuntimeDepNames.push(depKey);
                }
            }
        }
    }
    else {
        throw new Error("pyproject.toml must contain either a [project] or [tool.poetry] table.");
    }

    if (name === "" || version === "") {
        throw new Error("pyproject.toml is missing required name or version field.");
    }

    return {
        format,
        name,
        normalizedName: normalizePypiPackageName(name),
        version,
        directRuntimeDepNames,
    };
}

// =====================================================================================================================
// stamps version = "<stampedVersion>" in [project] or [tool.poetry] and rewrites sibling dependencies to exact == pins
export function stampPyprojectManifest(tomlText, stampedVersion, siblingVersionByNormalizedName = new Map()) {
    const lines = tomlText.split(/\r?\n/);
    const outputLines = [];
    let currentSection = "";
    let inPep621DependenciesArray = false;

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const trimmed = stripTomlComment(line).trim();
        const headerMatch = /^\[([^\[\]]+)\]$/.exec(trimmed);

        if (headerMatch !== null) {
            currentSection = headerMatch[1].trim();
            inPep621DependenciesArray = false;
            outputLines.push(line);
            continue;
        }

        if (currentSection === "project" || currentSection === "tool.poetry") {
            if (/^version\s*=\s*["'][^"']*["']/.test(trimmed)) {
                outputLines.push(line.replace(/^(version\s*=\s*)["'][^"']*["']/, `$1"${stampedVersion}"`));
                continue;
            }
        }

        if (currentSection === "project") {
            if (!inPep621DependenciesArray && /^dependencies\s*=\s*\[/.test(trimmed)) {
                const rewrittenLine = rewritePep621DependencyLiteralsOnLine(line, siblingVersionByNormalizedName);
                outputLines.push(rewrittenLine);

                if (!trimmed.endsWith("]")) {
                    inPep621DependenciesArray = true;
                }
                continue;
            }

            if (inPep621DependenciesArray) {
                const rewrittenLine = rewritePep621DependencyLiteralsOnLine(line, siblingVersionByNormalizedName);
                outputLines.push(rewrittenLine);

                if (trimmed.endsWith("]")) {
                    inPep621DependenciesArray = false;
                }
                continue;
            }
        }

        if (currentSection === "project.optional-dependencies") {
            if (!inPep621DependenciesArray && /^[A-Za-z0-9._-]+\s*=\s*\[/.test(trimmed)) {
                const rewrittenLine = rewritePep621DependencyLiteralsOnLine(line, siblingVersionByNormalizedName);
                outputLines.push(rewrittenLine);

                if (!trimmed.endsWith("]")) {
                    inPep621DependenciesArray = true;
                }
                continue;
            }

            if (inPep621DependenciesArray) {
                const rewrittenLine = rewritePep621DependencyLiteralsOnLine(line, siblingVersionByNormalizedName);
                outputLines.push(rewrittenLine);

                if (trimmed.endsWith("]")) {
                    inPep621DependenciesArray = false;
                }
                continue;
            }
        }

        if (currentSection === "tool.poetry.dependencies") {
            const rewrittenPoetryLine = rewritePoetryDependencyLine(line, siblingVersionByNormalizedName);

            if (rewrittenPoetryLine !== null) {
                outputLines.push(rewrittenPoetryLine);
                continue;
            }
        }

        outputLines.push(line);
    }

    return outputLines.join("\n");
}

// =====================================================================================================================
// parses PackRat PEP 503 simple index anchor tags into { version, fileName, href, sha256 } entries
export function parsePep503SimpleLinks(htmlText, rawPackageName = "") {
    const expectedNormalized = rawPackageName !== "" ? normalizePypiPackageName(rawPackageName) : "";
    const results = [];
    const anchorRegExp = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

    for (const match of htmlText.matchAll(anchorRegExp)) {
        const rawHref = match[1].replace(/&amp;/g, "&").trim();
        const anchorText = match[2].replace(/<[^>]*>/g, "").trim();
        const [hrefWithoutHash, hashFragment = ""] = rawHref.split("#", 2);
        const shaMatch = /(?:^|&)sha256=([0-9a-fA-F]{64})(?:&|$)/.exec(hashFragment);
        const sha256 = shaMatch !== null ? shaMatch[1].toLowerCase() : "";

        const packratPathMatch = /\/pypi\/[^/]+\/files\/([^/]+)\/([^/]+)\/([^/?#]+)$/.exec(hrefWithoutHash);
        let version = "";
        let fileName = anchorText;

        if (packratPathMatch !== null) {
            const pathPkg = decodeURIComponent(packratPathMatch[1]);
            version = decodeURIComponent(packratPathMatch[2]);
            fileName = decodeURIComponent(packratPathMatch[3]);

            if (expectedNormalized !== "" && normalizePypiPackageName(pathPkg) !== expectedNormalized) {
                continue;
            }
        }
        else if (fileName !== "") {
            version = inferVersionFromDistributionFilename(fileName, expectedNormalized);
        }

        if (version !== "") {
            results.push({
                version,
                fileName,
                href: hrefWithoutHash,
                sha256,
            });
        }
    }

    return results;
}

// =====================================================================================================================
// extracts the PEP 508 requirement package name before extras, version operators, @ URL, or ; environment markers
export function parsePep508RequirementName(rawRequirement) {
    const trimmed = String(rawRequirement ?? "").trim();
    const match = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)/.exec(trimmed);
    return match !== null ? match[1] : "";
}

// =====================================================================================================================
// splits TOML text into a map of sectionName -> raw body lines
function splitTomlSections(tomlText) {
    const sections = new Map();
    let currentSection = "";
    let buffer = [];

    for (const line of tomlText.split(/\r?\n/)) {
        const trimmed = stripTomlComment(line).trim();
        const headerMatch = /^\[([^\[\]]+)\]$/.exec(trimmed);

        if (headerMatch !== null) {
            if (currentSection !== "") {
                sections.set(currentSection, buffer.join("\n"));
            }
            currentSection = headerMatch[1].trim();
            buffer = [];
        }
        else if (currentSection !== "") {
            buffer.push(line);
        }
    }

    if (currentSection !== "") {
        sections.set(currentSection, buffer.join("\n"));
    }

    return sections;
}

// =====================================================================================================================
// extracts a top-level key = "value" string from a TOML table body
function extractTomlStringKey(sectionBody, keyName) {
    const regExp = new RegExp(`^\\s*${keyName}\\s*=\\s*["']([^"']+)["']`, "m");
    const match = regExp.exec(sectionBody);
    return match !== null ? match[1].trim() : "";
}

// =====================================================================================================================
// extracts string literals from a key = [ ... ] array inside a TOML table body
function extractTomlStringArray(sectionBody, keyName) {
    const startRegExp = new RegExp(`^\\s*${keyName}\\s*=\\s*\\[`, "m");
    const startMatch = startRegExp.exec(sectionBody);
    const items = [];

    if (startMatch !== null) {
        const afterBracket = sectionBody.slice(startMatch.index + startMatch[0].length);
        const endIndex = findClosingSquareBracket(afterBracket);
        const arrayContent = endIndex >= 0 ? afterBracket.slice(0, endIndex) : afterBracket;

        for (const strMatch of arrayContent.matchAll(/"([^"]+)"|'([^']+)'/g)) {
            const candidate = (strMatch[1] ?? strMatch[2] ?? "").trim();

            if (candidate !== "") {
                items.push(candidate);
            }
        }
    }

    return items;
}

// =====================================================================================================================
// finds the closing ] of a TOML array while ignoring brackets inside quoted strings and comments
function findClosingSquareBracket(text) {
    let quoteChar = "";
    let inComment = false;

    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];

        if (inComment) {
            if (ch === "\n") {
                inComment = false;
            }
            continue;
        }

        if (quoteChar !== "") {
            if (ch === "\\" && i + 1 < text.length) {
                i += 1;
                continue;
            }
            if (ch === quoteChar) {
                quoteChar = "";
            }
            continue;
        }

        if (ch === "#") {
            inComment = true;
        }
        else if (ch === '"' || ch === "'") {
            quoteChar = ch;
        }
        else if (ch === "]") {
            return i;
        }
    }

    return -1;
}

// =====================================================================================================================
// rewrites PEP 621 quoted dependency specifiers matching sibling workspace packages to exact ==<version> pins
function rewritePep621DependencyLiteralsOnLine(line, siblingVersionByNormalizedName) {
    const codePart = stripTomlComment(line);
    const commentSuffix = line.slice(codePart.length);

    const rewrittenCode = codePart.replace(/"([^"]*)"|'([^']*)'/g, (fullLiteral, doubleInner, singleInner) => {
        const quote = doubleInner !== undefined ? '"' : "'";
        const rawReq = doubleInner ?? singleInner ?? "";
        const rewrittenReq = rewritePep508SiblingRequirement(rawReq, siblingVersionByNormalizedName);
        return `${quote}${rewrittenReq}${quote}`;
    });

    return `${rewrittenCode}${commentSuffix}`;
}

// =====================================================================================================================
// rewrites one PEP 508 requirement string if its package name belongs to the workspace sibling map
function rewritePep508SiblingRequirement(rawReq, siblingVersionByNormalizedName) {
    const [beforeMarker, markerPart] = rawReq.split(";", 2);
    const trimmedMain = beforeMarker.trim();
    const match = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(\[[^\]]+\])?/.exec(trimmedMain);
    let result = rawReq;

    if (match !== null) {
        const pkgName = match[1];
        const extras = match[2] ?? "";
        const normalized = normalizePypiPackageName(pkgName);
        const siblingVersion = siblingVersionByNormalizedName.get(normalized);

        if (siblingVersion !== undefined) {
            const markerSuffix = markerPart !== undefined ? `; ${markerPart.trim()}` : "";
            result = `${pkgName}${extras}==${siblingVersion}${markerSuffix}`;
        }
    }

    return result;
}

// =====================================================================================================================
// rewrites a [tool.poetry.dependencies] entry (e.g. pkg = { path = "../pkg", develop = true }) to exact "==<version>"
function rewritePoetryDependencyLine(line, siblingVersionByNormalizedName) {
    const codePart = stripTomlComment(line);
    const trimmed = codePart.trim();

    if (trimmed === "" || !trimmed.includes("=")) {
        return null;
    }

    const eqIndex = codePart.indexOf("=");
    const rawKey = codePart.slice(0, eqIndex).trim();
    const depName = unquoteTomlKey(rawKey);
    const normalized = normalizePypiPackageName(depName);
    const siblingVersion = siblingVersionByNormalizedName.get(normalized);

    if (siblingVersion === undefined) {
        return null;
    }

    const leadingWhitespace = /^(\s*)/.exec(codePart)?.[1] ?? "";
    const rhs = codePart.slice(eqIndex + 1).trim();
    const commentSuffix = line.slice(codePart.length);
    const extrasMatch = /\bextras\s*=\s*(\[[^\]]*\])/.exec(rhs);
    const optionalTrue = /\boptional\s*=\s*true\b/.test(rhs);
    let replacementRhs = `"==${siblingVersion}"`;

    if (extrasMatch !== null || optionalTrue) {
        const fields = [`version = "==${siblingVersion}"`];

        if (extrasMatch !== null) {
            fields.push(`extras = ${extrasMatch[1]}`);
        }
        if (optionalTrue) {
            fields.push("optional = true");
        }
        replacementRhs = `{ ${fields.join(", ")} }`;
    }

    const formattedComment = commentSuffix !== "" ? ` ${commentSuffix.trim()}` : "";
    return `${leadingWhitespace}${rawKey} = ${replacementRhs}${formattedComment}`;
}

// =====================================================================================================================
// infers a distribution version from a standard wheel or sdist filename when link URLs omit a /version/ segment
function inferVersionFromDistributionFilename(fileName, expectedNormalized) {
    let result = "";

    if (fileName.endsWith(".whl")) {
        const stem = fileName.slice(0, -".whl".length);
        const parts = stem.split("-");

        if (parts.length >= 5) {
            const distNorm = normalizePypiPackageName(parts[0]);

            if (expectedNormalized === "" || distNorm === expectedNormalized) {
                result = parts[1];
            }
        }
    }
    else if (fileName.endsWith(".tar.gz")) {
        const stem = fileName.slice(0, -".tar.gz".length);
        const lastDash = stem.lastIndexOf("-");

        if (lastDash > 0) {
            const distNorm = normalizePypiPackageName(stem.slice(0, lastDash));

            if (expectedNormalized === "" || distNorm === expectedNormalized) {
                result = stem.slice(lastDash + 1);
            }
        }
    }

    return result;
}

// =====================================================================================================================
// strips an unquoted trailing # comment from a single TOML line
function stripTomlComment(line) {
    let quoteChar = "";

    for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];

        if (quoteChar !== "") {
            if (ch === "\\" && i + 1 < line.length) {
                i += 1;
                continue;
            }
            if (ch === quoteChar) {
                quoteChar = "";
            }
            continue;
        }

        if (ch === '"' || ch === "'") {
            quoteChar = ch;
        }
        else if (ch === "#") {
            return line.slice(0, i);
        }
    }

    return line;
}

// =====================================================================================================================
// strips surrounding single or double quotes from a TOML key
function unquoteTomlKey(rawKey) {
    let key = rawKey.trim();

    if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
        key = key.slice(1, -1);
    }

    return key;
}
