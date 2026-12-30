import * as fs from "node:fs";
import * as path from "node:path";
import {
    normalizePypiPackageName,
    parsePyprojectMetadata,
} from "./packrat-pyproject.mjs";

const IGNORED_DIRECTORY_NAMES = new Set([
    ".git",
    "node_modules",
    "dist",
    "build",
    "out",
    "bin",
    "obj",
    ".venv",
    "venv",
    "__pycache__",
]);

// =====================================================================================================================
// extracts resolved runtime dependencies for one npm/pnpm workspace package directory from pnpm-lock.yaml or package-lock.json
export function extractNodePackageDependencies({
    repoRoot,
    packageDir = ".",
    stampedVersionByDir = new Map(),
}) {
    const pnpmLockPath = path.join(repoRoot, "pnpm-lock.yaml");
    const npmLockPath = path.join(repoRoot, "package-lock.json");
    let result = [];

    if (fs.existsSync(pnpmLockPath)) {
        const lockText = fs.readFileSync(pnpmLockPath, "utf8");
        const parsedLock = parsePnpmLockfile(lockText);
        const importerKey = normalizeImporterKey(packageDir);
        result = resolvePnpmImporterClosure({
            repoRoot,
            parsedLock,
            rootImporterKeys: [importerKey],
            stampedVersionByDir,
            includeWorkspaceLinks: true,
        });
    }
    else if (fs.existsSync(npmLockPath)) {
        result = extractNpmPackageLockDependencies({
            repoRoot,
            packageDir,
        });
    }

    return result;
}

// =====================================================================================================================
// extracts resolved runtime dependencies for one Python package directory from pyproject.toml + poetry.lock / uv.lock
export function extractPythonPackageDependencies({
    repoRoot,
    packageDir = ".",
    stampedVersionByName = new Map(),
}) {
    const absPackageDir = path.join(repoRoot, packageDir);
    const pyprojectPath = path.join(absPackageDir, "pyproject.toml");
    let result = [];

    if (fs.existsSync(pyprojectPath)) {
        const meta = parsePyprojectMetadata(fs.readFileSync(pyprojectPath, "utf8"));
        const lockGraph = loadWorkspacePythonLockGraph(repoRoot, absPackageDir);
        const collected = [];
        const queue = [];
        const visited = new Set([meta.normalizedName]);

        for (const rawDirectName of meta.directRuntimeDepNames) {
            const normDirect = normalizePypiPackageName(rawDirectName);
            const siblingVersion = stampedVersionByName.get(normDirect);

            if (siblingVersion !== undefined) {
                collected.push({
                    ecosystem: "pypi",
                    name: rawDirectName,
                    version: siblingVersion,
                    isDirect: true,
                });
                const siblingDir = findSiblingPackageDirByName(repoRoot, normDirect);

                if (siblingDir !== null) {
                    const siblingMeta = parsePyprojectMetadata(
                        fs.readFileSync(path.join(siblingDir, "pyproject.toml"), "utf8"),
                    );

                    for (const transitiveName of siblingMeta.directRuntimeDepNames) {
                        queue.push({ rawName: transitiveName, isDirect: false });
                    }
                }
            }
            else {
                queue.push({ rawName: rawDirectName, isDirect: true });
            }
        }

        while (queue.length > 0) {
            const current = queue.shift();
            const normKey = normalizePypiPackageName(current.rawName);
            const siblingVersion = stampedVersionByName.get(normKey);

            if (siblingVersion !== undefined) {
                if (!visited.has(normKey)) {
                    visited.add(normKey);
                    collected.push({
                        ecosystem: "pypi",
                        name: current.rawName,
                        version: siblingVersion,
                        isDirect: current.isDirect,
                    });
                    const siblingDir = findSiblingPackageDirByName(repoRoot, normKey);

                    if (siblingDir !== null) {
                        const siblingMeta = parsePyprojectMetadata(
                            fs.readFileSync(path.join(siblingDir, "pyproject.toml"), "utf8"),
                        );

                        for (const childName of siblingMeta.directRuntimeDepNames) {
                            queue.push({ rawName: childName, isDirect: false });
                        }
                    }
                }
                continue;
            }

            const locked = lockGraph.get(normKey);

            if (!locked || locked.isRootEditableOrVirtual || locked.version === "") {
                continue;
            }

            collected.push({
                ecosystem: "pypi",
                name: locked.name,
                version: locked.version,
                isDirect: current.isDirect,
                ...(locked.integrity !== "" ? { integrity: locked.integrity } : {}),
            });

            if (!visited.has(normKey)) {
                visited.add(normKey);

                for (const childName of locked.runtimeDepNames) {
                    queue.push({ rawName: childName, isDirect: false });
                }
            }
        }

        result = deduplicateAndSortDependencies(collected);
    }

    return result;
}

// =====================================================================================================================
// extracts all runtime dependencies across lockfiles present in repoRoot (pnpm-lock.yaml, package-lock.json, uv.lock, poetry.lock, packages.lock.json)
export function extractWorkspaceOciDependencies({
    repoRoot,
    releaseVersion = "",
}) {
    const collected = [];
    const pnpmLockPath = path.join(repoRoot, "pnpm-lock.yaml");
    const npmLockPath = path.join(repoRoot, "package-lock.json");
    const uvLockPath = path.join(repoRoot, "uv.lock");

    if (fs.existsSync(pnpmLockPath)) {
        const lockText = fs.readFileSync(pnpmLockPath, "utf8");
        const parsedLock = parsePnpmLockfile(lockText);
        const importerKeys = [...parsedLock.importers.keys()];
        const stampedVersionByDir = new Map();

        if (releaseVersion !== "") {
            for (const importerKey of importerKeys) {
                if (importerKey !== ".") {
                    stampedVersionByDir.set(importerKey, releaseVersion);
                }
            }
        }

        collected.push(
            ...resolvePnpmImporterClosure({
                repoRoot,
                parsedLock,
                rootImporterKeys: importerKeys,
                stampedVersionByDir,
                includeWorkspaceLinks: true,
            }),
        );
    }
    else if (fs.existsSync(npmLockPath)) {
        collected.push(...extractNpmPackageLockDependencies({ repoRoot, packageDir: "." }));
    }

    if (fs.existsSync(uvLockPath)) {
        const uvText = fs.readFileSync(uvLockPath, "utf8");
        collected.push(...parseUvLockDependencies(uvText));
    }

    const poetryLockPaths = findPoetryLockFiles(repoRoot);

    for (const poetryLockPath of poetryLockPaths) {
        const poetryText = fs.readFileSync(poetryLockPath, "utf8");
        collected.push(...parsePoetryLockDependencies(poetryText));
    }

    const nugetLockPaths = findNugetLockFiles(repoRoot);

    for (const nugetLockPath of nugetLockPaths) {
        const nugetJson = JSON.parse(fs.readFileSync(nugetLockPath, "utf8"));
        collected.push(...parseNugetPackagesLockJson(nugetJson));
    }

    return deduplicateAndSortDependencies(collected);
}

// =====================================================================================================================
// parses poetry.lock TOML content and extracts runtime (main group) Python package dependencies and SHA-256 hashes
export function parsePoetryLockDependencies(poetryLockText) {
    const parsedMap = parsePoetryLockGraph(poetryLockText);
    const collected = [];

    for (const pkg of parsedMap.values()) {
        if (!pkg.isDevOnly && !pkg.isRootEditableOrVirtual && pkg.version !== "") {
            collected.push({
                ecosystem: "pypi",
                name: pkg.name,
                version: pkg.version,
                isDirect: true,
                ...(pkg.integrity !== "" ? { integrity: pkg.integrity } : {}),
            });
        }
    }

    return deduplicateAndSortDependencies(collected);
}

// =====================================================================================================================
// parses poetry.lock into a normalizedName -> package record map for transitive runtime graph traversal
function parsePoetryLockGraph(poetryLockText) {
    const blocks = poetryLockText.split(/^\[\[package\]\]\s*$/m).slice(1);
    const packagesByName = new Map();

    for (const block of blocks) {
        const lines = block.split(/\r?\n/);
        let pkgName = "";
        let pkgVersion = "";
        let category = "";
        let groupsRaw = "";
        let isRootEditableOrVirtual = false;
        let integrity = "";
        let activeSubTable = "";
        const runtimeDepNames = [];

        for (const rawLine of lines) {
            const trimmed = rawLine.trim();

            if (trimmed === "" || trimmed.startsWith("#")) {
                continue;
            }

            if (trimmed.startsWith("[")) {
                activeSubTable = trimmed;
                continue;
            }

            if (activeSubTable === "[package.dependencies]") {
                const eqIdx = trimmed.indexOf("=");

                if (eqIdx > 0) {
                    let depKey = trimmed.slice(0, eqIdx).trim();

                    if ((depKey.startsWith('"') && depKey.endsWith('"')) || (depKey.startsWith("'") && depKey.endsWith("'"))) {
                        depKey = depKey.slice(1, -1);
                    }
                    const rhs = trimmed.slice(eqIdx + 1).trim();

                    if (depKey !== "" && !/\boptional\s*=\s*true\b/.test(rhs)) {
                        runtimeDepNames.push(depKey);
                    }
                }
                continue;
            }

            if (activeSubTable === "[package.source]") {
                if ((trimmed.startsWith("type =") && /"directory"/.test(trimmed)) || /^develop\s*=\s*true\b/.test(trimmed)) {
                    isRootEditableOrVirtual = true;
                }
                continue;
            }

            if (activeSubTable !== "") {
                continue;
            }

            const nameMatch = /^name\s*=\s*"([^"]+)"/.exec(trimmed);

            if (nameMatch !== null) {
                pkgName = nameMatch[1];
                continue;
            }

            const versionMatch = /^version\s*=\s*"([^"]+)"/.exec(trimmed);

            if (versionMatch !== null) {
                pkgVersion = versionMatch[1];
                continue;
            }

            const categoryMatch = /^category\s*=\s*"([^"]+)"/.exec(trimmed);

            if (categoryMatch !== null) {
                category = categoryMatch[1];
                continue;
            }

            if (trimmed.startsWith("groups =")) {
                groupsRaw = trimmed;
                continue;
            }

            if (/^develop\s*=\s*true\b/.test(trimmed)) {
                isRootEditableOrVirtual = true;
                continue;
            }

            if (integrity === "") {
                const hashMatch = /\bhash\s*=\s*"(sha256:[0-9a-fA-F]+)"/.exec(trimmed);

                if (hashMatch !== null) {
                    integrity = hashMatch[1];
                }
            }
        }

        const isDevCategory = category !== "" && category !== "main";
        const isDevGroups = groupsRaw !== "" && !/"main"/.test(groupsRaw);
        const isDevOnly = isDevCategory || isDevGroups;

        if (pkgName !== "" && !isDevOnly) {
            packagesByName.set(normalizePypiKey(pkgName), {
                name: pkgName,
                version: pkgVersion,
                isDevOnly,
                isRootEditableOrVirtual,
                integrity,
                runtimeDepNames,
            });
        }
    }

    return packagesByName;
}

// =====================================================================================================================
// parses uv.lock into a normalizedName -> package record map for transitive runtime graph traversal
function parseUvLockGraph(uvLockText) {
    const blocks = uvLockText.split(/^\[\[package\]\]\s*$/m).slice(1);
    const packagesByName = new Map();

    for (const block of blocks) {
        const lines = block.split(/\r?\n/);
        let pkgName = "";
        let pkgVersion = "";
        let isRootEditableOrVirtual = false;
        let integrity = "";
        let activeSubTable = "";
        let inDependenciesArray = false;
        const runtimeDepNames = [];

        for (const rawLine of lines) {
            const trimmed = rawLine.trim();

            if (trimmed === "" || trimmed.startsWith("#")) {
                continue;
            }

            if (trimmed.startsWith("[")) {
                activeSubTable = trimmed;
                inDependenciesArray = false;
                continue;
            }

            if (activeSubTable !== "") {
                continue;
            }

            if (inDependenciesArray) {
                if (trimmed.startsWith("]")) {
                    inDependenciesArray = false;
                }
                else {
                    const depMatch = /name\s*=\s*"([^"]+)"/.exec(trimmed);

                    if (depMatch !== null) {
                        runtimeDepNames.push(depMatch[1]);
                    }
                }
                continue;
            }

            const nameMatch = /^name\s*=\s*"([^"]+)"/.exec(trimmed);

            if (nameMatch !== null) {
                pkgName = nameMatch[1];
                continue;
            }

            const versionMatch = /^version\s*=\s*"([^"]+)"/.exec(trimmed);

            if (versionMatch !== null) {
                pkgVersion = versionMatch[1];
                continue;
            }

            if (trimmed.startsWith("source =") && /\b(?:editable|virtual)\s*=/.test(trimmed)) {
                isRootEditableOrVirtual = true;
                continue;
            }

            if (integrity === "") {
                const hashMatch = /\bhash\s*=\s*"([^"]+)"/.exec(trimmed);

                if (hashMatch !== null) {
                    integrity = hashMatch[1];
                }
            }

            if (trimmed.startsWith("dependencies = [")) {
                if (trimmed.endsWith("]")) {
                    for (const depMatch of trimmed.matchAll(/name\s*=\s*"([^"]+)"/g)) {
                        runtimeDepNames.push(depMatch[1]);
                    }
                }
                else {
                    inDependenciesArray = true;
                }
            }
        }

        if (pkgName !== "") {
            packagesByName.set(normalizePypiKey(pkgName), {
                name: pkgName,
                version: pkgVersion,
                isRootEditableOrVirtual,
                integrity,
                runtimeDepNames,
            });
        }
    }

    return packagesByName;
}

// =====================================================================================================================
// merges Python lockfile package graphs across packageDir and repoRoot (preferring package-local lockfiles first)
function loadWorkspacePythonLockGraph(repoRoot, absPackageDir) {
    const merged = new Map();
    const candidateFiles = [
        ...findPoetryLockFiles(repoRoot),
        ...(fs.existsSync(path.join(repoRoot, "uv.lock")) ? [path.join(repoRoot, "uv.lock")] : []),
        ...(fs.existsSync(path.join(absPackageDir, "uv.lock")) ? [path.join(absPackageDir, "uv.lock")] : []),
        ...(fs.existsSync(path.join(absPackageDir, "poetry.lock")) ? [path.join(absPackageDir, "poetry.lock")] : []),
    ];

    for (const lockPath of candidateFiles) {
        const text = fs.readFileSync(lockPath, "utf8");
        const graph = lockPath.endsWith("uv.lock") ? parseUvLockGraph(text) : parsePoetryLockGraph(text);

        for (const [key, record] of graph.entries()) {
            merged.set(key, record);
        }
    }

    return merged;
}

// =====================================================================================================================
// locates a sibling package directory inside repoRoot whose pyproject.toml matches normalizedName
function findSiblingPackageDirByName(repoRoot, normalizedName) {
    const entries = fs.readdirSync(repoRoot, { withFileTypes: true });

    for (const entry of entries) {
        if (entry.isDirectory() && !IGNORED_DIRECTORY_NAMES.has(entry.name)) {
            const candidatePyproject = path.join(repoRoot, entry.name, "pyproject.toml");

            if (fs.existsSync(candidatePyproject)) {
                try {
                    const meta = parsePyprojectMetadata(fs.readFileSync(candidatePyproject, "utf8"));

                    if (meta.normalizedName === normalizedName) {
                        return path.join(repoRoot, entry.name);
                    }
                }
                catch {
                    // ignore non-package pyproject.toml files
                }
            }
        }
    }

    return null;
}

// =====================================================================================================================
// discovers poetry.lock files at repoRoot or immediate workspace child package directories
function findPoetryLockFiles(repoRoot) {
    const found = [];
    const rootLock = path.join(repoRoot, "poetry.lock");

    if (fs.existsSync(rootLock)) {
        found.push(rootLock);
    }

    const entries = fs.readdirSync(repoRoot, { withFileTypes: true });

    for (const entry of entries) {
        if (entry.isDirectory() && !IGNORED_DIRECTORY_NAMES.has(entry.name)) {
            const childLock = path.join(repoRoot, entry.name, "poetry.lock");

            if (fs.existsSync(childLock)) {
                found.push(childLock);
            }
        }
    }

    return found;
}

// =====================================================================================================================
// parses pnpm-lock.yaml (both v9 importers+packages+snapshots and v6 importers+packages) into structured maps
export function parsePnpmLockfile(yamlText) {
    const importers = new Map();
    const packages = new Map();
    const snapshots = new Map();
    const lines = yamlText.split(/\r?\n/);

    let topSection = "";
    let currentEntryKey = "";
    let currentSubSection = "";
    let currentImporterDepName = "";

    for (const rawLine of lines) {
        if (rawLine.trim() === "" || rawLine.trimStart().startsWith("#")) {
            continue;
        }

        const indent = rawLine.length - rawLine.trimStart().length;
        const trimmed = rawLine.trim();

        if (indent === 0) {
            currentEntryKey = "";
            currentSubSection = "";
            currentImporterDepName = "";

            if (trimmed === "importers:") {
                topSection = "importers";
            }
            else if (trimmed === "packages:") {
                topSection = "packages";
            }
            else if (trimmed === "snapshots:") {
                topSection = "snapshots";
            }
            else if (trimmed === "dependencies:" || trimmed === "optionalDependencies:") {
                // single-package pnpm v6 lockfile without importers: block
                topSection = "root_importer";
                currentEntryKey = ".";
                currentSubSection = trimmed.slice(0, -1);
                ensureImporter(importers, ".");
            }
            else {
                topSection = "";
            }
            continue;
        }

        if (topSection === "root_importer") {
            parseImporterInnerLine({
                importers,
                importerKey: ".",
                subSection: currentSubSection,
                indent: indent + 2,
                trimmed,
                getCurrentDep: () => currentImporterDepName,
                setCurrentDep: (name) => {
                    currentImporterDepName = name;
                },
            });
            continue;
        }

        if (topSection === "importers") {
            if (indent === 2) {
                const parsed = splitYamlKeyValue(trimmed);
                currentEntryKey = unquoteYamlScalar(parsed.key);
                currentSubSection = "";
                currentImporterDepName = "";
                ensureImporter(importers, currentEntryKey);
            }
            else if (indent === 4 && currentEntryKey !== "") {
                const parsed = splitYamlKeyValue(trimmed);
                currentSubSection = unquoteYamlScalar(parsed.key);
                currentImporterDepName = "";
            }
            else if (indent >= 6 && currentEntryKey !== "") {
                parseImporterInnerLine({
                    importers,
                    importerKey: currentEntryKey,
                    subSection: currentSubSection,
                    indent,
                    trimmed,
                    getCurrentDep: () => currentImporterDepName,
                    setCurrentDep: (name) => {
                        currentImporterDepName = name;
                    },
                });
            }
            continue;
        }

        if (topSection === "packages") {
            if (indent === 2) {
                const parsed = splitYamlKeyValue(trimmed);
                currentEntryKey = normalizePnpmPackageKey(unquoteYamlScalar(parsed.key));
                currentSubSection = "";
                ensurePackageRecord(packages, currentEntryKey);
            }
            else if (indent === 4 && currentEntryKey !== "") {
                const record = ensurePackageRecord(packages, currentEntryKey);
                const parsed = splitYamlKeyValue(trimmed);
                const fieldKey = unquoteYamlScalar(parsed.key);
                currentSubSection = fieldKey;

                if (fieldKey === "resolution" && parsed.value !== "") {
                    const integrityMatch = /integrity:\s*([^,}]+)/.exec(parsed.value);

                    if (integrityMatch !== null) {
                        record.integrity = unquoteYamlScalar(integrityMatch[1].trim());
                    }
                }
                else if (fieldKey === "optional" && parsed.value === "true") {
                    record.optional = true;
                }
            }
            else if (indent === 6 && currentEntryKey !== "") {
                const record = ensurePackageRecord(packages, currentEntryKey);
                const parsed = splitYamlKeyValue(trimmed);
                const fieldKey = unquoteYamlScalar(parsed.key);
                const fieldValue = unquoteYamlScalar(parsed.value);

                if (currentSubSection === "resolution" && fieldKey === "integrity" && fieldValue !== "") {
                    record.integrity = fieldValue;
                }
                else if (currentSubSection === "dependencies" && fieldValue !== "") {
                    record.dependencies.set(fieldKey, fieldValue);
                }
            }
            continue;
        }

        if (topSection === "snapshots") {
            if (indent === 2) {
                const parsed = splitYamlKeyValue(trimmed);
                currentEntryKey = normalizePnpmPackageKey(unquoteYamlScalar(parsed.key));
                currentSubSection = "";
                ensureSnapshotRecord(snapshots, currentEntryKey);
            }
            else if (indent === 4 && currentEntryKey !== "") {
                const parsed = splitYamlKeyValue(trimmed);
                currentSubSection = unquoteYamlScalar(parsed.key);
            }
            else if (indent === 6 && currentEntryKey !== "" && currentSubSection === "dependencies") {
                const snapshot = ensureSnapshotRecord(snapshots, currentEntryKey);
                const parsed = splitYamlKeyValue(trimmed);
                const depName = unquoteYamlScalar(parsed.key);
                const depRef = unquoteYamlScalar(parsed.value);

                if (depName !== "" && depRef !== "") {
                    snapshot.dependencies.set(depName, depRef);
                }
            }
        }
    }

    return {
        importers,
        packages,
        snapshots,
    };
}

// =====================================================================================================================
// parses uv.lock TOML content and extracts direct and transitive runtime Python package dependencies
export function parseUvLockDependencies(uvLockText) {
    const blocks = uvLockText.split(/^\[\[package\]\]\s*$/m).slice(1);
    const packagesByName = new Map();

    for (const block of blocks) {
        const lines = block.split(/\r?\n/);
        let pkgName = "";
        let pkgVersion = "";
        let isRootEditableOrVirtual = false;
        let integrity = "";
        let activeSubTable = "";
        let inDependenciesArray = false;
        const runtimeDepNames = [];

        for (const rawLine of lines) {
            const trimmed = rawLine.trim();

            if (trimmed === "" || trimmed.startsWith("#")) {
                continue;
            }

            if (trimmed.startsWith("[")) {
                activeSubTable = trimmed;
                inDependenciesArray = false;
                continue;
            }

            if (activeSubTable !== "") {
                // Skip [package.dev-dependencies], [package.optional-dependencies], [package.metadata]
                continue;
            }

            if (inDependenciesArray) {
                if (trimmed.startsWith("]")) {
                    inDependenciesArray = false;
                }
                else {
                    const depMatch = /name\s*=\s*"([^"]+)"/.exec(trimmed);

                    if (depMatch !== null) {
                        runtimeDepNames.push(depMatch[1]);
                    }
                }
                continue;
            }

            const nameMatch = /^name\s*=\s*"([^"]+)"/.exec(trimmed);

            if (nameMatch !== null) {
                pkgName = nameMatch[1];
                continue;
            }

            const versionMatch = /^version\s*=\s*"([^"]+)"/.exec(trimmed);

            if (versionMatch !== null) {
                pkgVersion = versionMatch[1];
                continue;
            }

            if (trimmed.startsWith("source =")) {
                if (/\b(?:editable|virtual)\s*=/.test(trimmed)) {
                    isRootEditableOrVirtual = true;
                }
                continue;
            }

            if (integrity === "") {
                const hashMatch = /\bhash\s*=\s*"([^"]+)"/.exec(trimmed);

                if (hashMatch !== null) {
                    integrity = hashMatch[1];
                }
            }

            if (trimmed.startsWith("dependencies = [")) {
                if (trimmed.endsWith("]")) {
                    for (const depMatch of trimmed.matchAll(/name\s*=\s*"([^"]+)"/g)) {
                        runtimeDepNames.push(depMatch[1]);
                    }
                }
                else {
                    inDependenciesArray = true;
                }
            }
        }

        if (pkgName !== "") {
            packagesByName.set(normalizePypiKey(pkgName), {
                name: pkgName,
                version: pkgVersion,
                isRootEditableOrVirtual,
                integrity,
                runtimeDepNames,
            });
        }
    }

    const roots = [...packagesByName.values()].filter((pkg) => pkg.isRootEditableOrVirtual);
    const collected = [];

    if (roots.length > 0) {
        const queue = [];
        const visited = new Set();

        for (const rootPkg of roots) {
            for (const directName of rootPkg.runtimeDepNames) {
                queue.push({ key: normalizePypiKey(directName), isDirect: true });
            }
        }

        while (queue.length > 0) {
            const current = queue.shift();
            const target = packagesByName.get(current.key);

            if (!target || target.isRootEditableOrVirtual || target.version === "") {
                continue;
            }

            collected.push({
                ecosystem: "pypi",
                name: target.name,
                version: target.version,
                isDirect: current.isDirect,
                ...(target.integrity !== "" ? { integrity: target.integrity } : {}),
            });

            if (!visited.has(current.key)) {
                visited.add(current.key);

                for (const childName of target.runtimeDepNames) {
                    queue.push({ key: normalizePypiKey(childName), isDirect: false });
                }
            }
        }
    }
    else {
        for (const pkg of packagesByName.values()) {
            if (pkg.version !== "") {
                collected.push({
                    ecosystem: "pypi",
                    name: pkg.name,
                    version: pkg.version,
                    isDirect: true,
                    ...(pkg.integrity !== "" ? { integrity: pkg.integrity } : {}),
                });
            }
        }
    }

    return deduplicateAndSortDependencies(collected);
}


// =====================================================================================================================
// parses a .NET NuGet packages.lock.json object into direct and transitive NuGet runtime dependencies
export function parseNugetPackagesLockJson(lockJson) {
    const collected = [];
    const frameworks = lockJson !== null && typeof lockJson === "object" ? lockJson.dependencies : null;

    if (frameworks !== null && typeof frameworks === "object") {
        for (const tfmEntries of Object.values(frameworks)) {
            if (tfmEntries === null || typeof tfmEntries !== "object") {
                continue;
            }

            for (const [packageName, info] of Object.entries(tfmEntries)) {
                if (info === null || typeof info !== "object") {
                    continue;
                }

                const depType = String(info.type ?? "");

                if (depType === "Project") {
                    continue;
                }

                const resolvedVersion = String(info.resolved ?? "").trim();

                if (resolvedVersion === "") {
                    continue;
                }

                const contentHash = String(info.contentHash ?? "").trim();
                const integrity = contentHash !== "" ? `sha512-${contentHash}` : "";
                collected.push({
                    ecosystem: "nuget",
                    name: packageName,
                    version: resolvedVersion,
                    isDirect: depType === "Direct",
                    ...(integrity !== "" ? { integrity } : {}),
                });
            }
        }
    }

    return deduplicateAndSortDependencies(collected);
}


// =====================================================================================================================
// traverses runtime dependency edges starting from one or more pnpm workspace importers
function resolvePnpmImporterClosure({
    repoRoot,
    parsedLock,
    rootImporterKeys,
    stampedVersionByDir,
    includeWorkspaceLinks,
}) {
    const collected = [];
    const visitedSnapshots = new Set();
    const visitedImporters = new Set();
    const snapshotQueue = [];
    const importerQueue = [];

    for (const rootKey of rootImporterKeys) {
        importerQueue.push({ importerKey: rootKey, isDirectRoot: true });
    }

    while (importerQueue.length > 0) {
        const { importerKey, isDirectRoot } = importerQueue.shift();

        if (visitedImporters.has(importerKey)) {
            continue;
        }
        visitedImporters.add(importerKey);

        const importer = parsedLock.importers.get(importerKey);

        if (!importer) {
            continue;
        }

        for (const [depName, depRef] of importer.dependencies.entries()) {
            if (depRef.startsWith("link:")) {
                const relTarget = depRef.slice("link:".length);
                const targetImporter = normalizeImporterKey(path.posix.join(importerKey, relTarget));

                if (includeWorkspaceLinks) {
                    const siblingVersion = resolveWorkspaceDirectoryVersion(
                        repoRoot,
                        targetImporter,
                        stampedVersionByDir,
                    );

                    if (siblingVersion !== "") {
                        collected.push({
                            ecosystem: "npm",
                            name: depName,
                            version: siblingVersion,
                            isDirect: isDirectRoot,
                        });
                    }
                }

                importerQueue.push({ importerKey: targetImporter, isDirectRoot: false });
            }
            else {
                snapshotQueue.push({
                    depName,
                    depRef,
                    isDirect: isDirectRoot,
                });
            }
        }
    }

    while (snapshotQueue.length > 0) {
        const current = snapshotQueue.shift();
        const resolved = parsePnpmDependencyReference(current.depName, current.depRef);

        if (resolved === null) {
            continue;
        }

        const packageLookupKey = `${resolved.realName}@${resolved.cleanVersion}`;
        const snapshotLookupKey = `${resolved.realName}@${resolved.snapshotVersionRef}`;
        const packageRecord = parsedLock.packages.get(packageLookupKey)
            ?? parsedLock.packages.get(snapshotLookupKey)
            ?? null;
        const integrity = packageRecord?.integrity ?? "";

        collected.push({
            ecosystem: "npm",
            name: resolved.realName,
            version: resolved.cleanVersion,
            isDirect: current.isDirect,
            ...(integrity !== "" ? { integrity } : {}),
        });

        if (!visitedSnapshots.has(snapshotLookupKey)) {
            visitedSnapshots.add(snapshotLookupKey);
            const snapshotRecord = parsedLock.snapshots.get(snapshotLookupKey) ?? packageRecord;

            if (snapshotRecord) {
                for (const [childName, childRef] of snapshotRecord.dependencies.entries()) {
                    snapshotQueue.push({
                        depName: childName,
                        depRef: childRef,
                        isDirect: false,
                    });
                }
            }
        }
    }

    return deduplicateAndSortDependencies(collected);
}


// =====================================================================================================================
// parses npm package-lock.json v2/v3 runtime dependencies
function extractNpmPackageLockDependencies({ repoRoot, packageDir }) {
    const npmLockPath = path.join(repoRoot, "package-lock.json");
    const lockJson = JSON.parse(fs.readFileSync(npmLockPath, "utf8"));
    const packagesObj = lockJson !== null && typeof lockJson === "object" ? lockJson.packages : null;
    const collected = [];

    if (packagesObj !== null && typeof packagesObj === "object") {
        const normalizedDir = normalizeImporterKey(packageDir);
        const importerKey = normalizedDir === "." ? "" : normalizedDir;
        const rootManifest = packagesObj[importerKey] ?? packagesObj[""] ?? {};
        const directNames = new Set(Object.keys(rootManifest.dependencies ?? {}));

        for (const [pkgPath, entry] of Object.entries(packagesObj)) {
            if (pkgPath === "" || !pkgPath.includes("node_modules/") || entry === null || typeof entry !== "object") {
                continue;
            }

            if (entry.dev === true) {
                continue;
            }

            const lastNodeModulesIndex = pkgPath.lastIndexOf("node_modules/");
            const inferredName = pkgPath.slice(lastNodeModulesIndex + "node_modules/".length);
            const name = String(entry.name ?? inferredName).trim();
            const version = String(entry.version ?? "").trim();

            if (name === "" || version === "") {
                continue;
            }

            const integrity = String(entry.integrity ?? "").trim();
            const isTopLevelNodeModule = lastNodeModulesIndex === 0
                || pkgPath === `${importerKey}/node_modules/${inferredName}`;

            collected.push({
                ecosystem: "npm",
                name,
                version,
                isDirect: isTopLevelNodeModule && directNames.has(name),
                ...(integrity !== "" ? { integrity } : {}),
            });
        }
    }

    return deduplicateAndSortDependencies(collected);
}


// =====================================================================================================================
// parses a single line inside an importers.<importer>.<section> block in pnpm-lock.yaml
function parseImporterInnerLine({
    importers,
    importerKey,
    subSection,
    indent,
    trimmed,
    getCurrentDep,
    setCurrentDep,
}) {
    if (subSection !== "dependencies" && subSection !== "optionalDependencies") {
        return;
    }

    const importer = ensureImporter(importers, importerKey);

    if (indent === 6) {
        const parsed = splitYamlKeyValue(trimmed);
        const depName = unquoteYamlScalar(parsed.key);
        const inlineValue = unquoteYamlScalar(parsed.value);
        setCurrentDep(depName);

        if (inlineValue !== "" && inlineValue !== "{}") {
            importer.dependencies.set(depName, inlineValue);
        }
    }
    else if (indent === 8 && getCurrentDep() !== "") {
        const parsed = splitYamlKeyValue(trimmed);
        const fieldKey = unquoteYamlScalar(parsed.key);
        const fieldValue = unquoteYamlScalar(parsed.value);

        if (fieldKey === "version" && fieldValue !== "") {
            importer.dependencies.set(getCurrentDep(), fieldValue);
        }
    }
}

// =====================================================================================================================
// parses a pnpm dependency version reference (including peer suffixes and npm: aliases)
function parsePnpmDependencyReference(declaredName, rawRef) {
    let realName = declaredName;
    let snapshotVersionRef = rawRef.trim();

    if (snapshotVersionRef === "" || snapshotVersionRef.startsWith("link:") || snapshotVersionRef.startsWith("file:")) {
        return null;
    }

    if (snapshotVersionRef.startsWith("npm:")) {
        const withoutPrefix = snapshotVersionRef.slice("npm:".length);
        const atIndex = withoutPrefix.lastIndexOf("@");

        if (atIndex > 0) {
            realName = withoutPrefix.slice(0, atIndex);
            snapshotVersionRef = withoutPrefix.slice(atIndex + 1);
        }
    }
    else if (snapshotVersionRef.startsWith("/")) {
        // pnpm v6 leading slash reference like /@scope/pkg@1.2.3(...)
        const normalized = snapshotVersionRef.slice(1);
        const splitAt = findPackageNameVersionAt(normalized);

        if (splitAt > 0) {
            realName = normalized.slice(0, splitAt);
            snapshotVersionRef = normalized.slice(splitAt + 1);
        }
    }

    const parenIndex = snapshotVersionRef.indexOf("(");
    const cleanVersion = (parenIndex >= 0 ? snapshotVersionRef.slice(0, parenIndex) : snapshotVersionRef).trim();

    if (cleanVersion === "") {
        return null;
    }

    return {
        realName,
        cleanVersion,
        snapshotVersionRef,
    };
}

// =====================================================================================================================
// reads the stamped or on-disk version of a linked workspace sibling directory
function resolveWorkspaceDirectoryVersion(repoRoot, importerKey, stampedVersionByDir) {
    if (stampedVersionByDir.has(importerKey)) {
        return stampedVersionByDir.get(importerKey);
    }

    const manifestPath = path.join(repoRoot, importerKey, "package.json");
    let version = "";

    if (fs.existsSync(manifestPath)) {
        try {
            const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
            version = String(manifest.version ?? "").trim();
        }
        catch {
            version = "";
        }
    }

    return version;
}

// =====================================================================================================================
// recursively discovers packages.lock.json files excluding build outputs and test projects
function findNugetLockFiles(rootDir) {
    const found = [];

    function walk(currentDir) {
        const entries = fs.readdirSync(currentDir, { withFileTypes: true });

        for (const entry of entries) {
            if (entry.isDirectory()) {
                if (
                    !IGNORED_DIRECTORY_NAMES.has(entry.name)
                    && !/\.tests?$/i.test(entry.name)
                    && entry.name.toLowerCase() !== "tests"
                ) {
                    walk(path.join(currentDir, entry.name));
                }
            }
            else if (entry.isFile() && entry.name === "packages.lock.json") {
                found.push(path.join(currentDir, entry.name));
            }
        }
    }

    walk(rootDir);

    return found;
}

// =====================================================================================================================
// deduplicates dependency items by (ecosystem, name, version), upgrading isDirect=true and keeping integrity hashes
function deduplicateAndSortDependencies(items) {
    const byKey = new Map();

    for (const item of items) {
        const key = `${item.ecosystem}\0${item.name}\0${item.version}`;
        const existing = byKey.get(key);

        if (!existing) {
            byKey.set(key, { ...item });
        }
        else {
            if (item.isDirect) {
                existing.isDirect = true;
            }
            if (!existing.integrity && item.integrity) {
                existing.integrity = item.integrity;
            }
            if (!existing.scope && item.scope) {
                existing.scope = item.scope;
            }
        }
    }

    return [...byKey.values()].sort((left, right) => {
        if (left.isDirect !== right.isDirect) {
            return left.isDirect ? -1 : 1;
        }
        const ecoCmp = left.ecosystem.localeCompare(right.ecosystem);
        if (ecoCmp !== 0) {
            return ecoCmp;
        }
        const nameCmp = left.name.localeCompare(right.name);
        if (nameCmp !== 0) {
            return nameCmp;
        }
        return left.version.localeCompare(right.version);
    });
}

// =====================================================================================================================
// splits a YAML "key: value" line while respecting single- or double-quoted keys containing colons
function splitYamlKeyValue(trimmedLine) {
    let colonIndex = -1;

    if (trimmedLine.startsWith("'")) {
        const endQuote = trimmedLine.indexOf("':", 1);

        if (endQuote >= 0) {
            colonIndex = endQuote + 1;
        }
    }
    else if (trimmedLine.startsWith('"')) {
        const endQuote = trimmedLine.indexOf('":', 1);

        if (endQuote >= 0) {
            colonIndex = endQuote + 1;
        }
    }
    else {
        colonIndex = trimmedLine.indexOf(":");
    }

    if (colonIndex < 0) {
        return { key: trimmedLine, value: "" };
    }

    return {
        key: trimmedLine.slice(0, colonIndex).trim(),
        value: trimmedLine.slice(colonIndex + 1).trim(),
    };
}

// =====================================================================================================================
// strips surrounding single or double YAML quotes
function unquoteYamlScalar(raw) {
    let text = String(raw ?? "").trim();

    if ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"'))) {
        text = text.slice(1, -1);
    }

    return text;
}

// =====================================================================================================================
// normalizes a pnpm package/snapshot key by stripping any v6 leading slash
function normalizePnpmPackageKey(rawKey) {
    return rawKey.startsWith("/") ? rawKey.slice(1) : rawKey;
}

// =====================================================================================================================
// finds the @ separator between an npm package name (which may start with @scope/) and its version
function findPackageNameVersionAt(text) {
    return text.startsWith("@") ? text.indexOf("@", 1) : text.indexOf("@");
}

// =====================================================================================================================
// normalizes a relative workspace directory to pnpm's forward-slash importer key ("." for root)
function normalizeImporterKey(rawDir) {
    const posixPath = String(rawDir ?? ".").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const normalized = path.posix.normalize(posixPath === "" ? "." : posixPath);
    return normalized === "" ? "." : normalized;
}

// =====================================================================================================================
// normalizes a Python package name per PEP 503
function normalizePypiKey(name) {
    return String(name ?? "").trim().toLowerCase().replace(/[-_.]+/g, "-");
}

// =====================================================================================================================
// gets or creates an importer entry
function ensureImporter(importers, key) {
    let entry = importers.get(key);

    if (!entry) {
        entry = { dependencies: new Map() };
        importers.set(key, entry);
    }

    return entry;
}

// =====================================================================================================================
// gets or creates a package resolution entry
function ensurePackageRecord(packages, key) {
    let entry = packages.get(key);

    if (!entry) {
        entry = { integrity: "", optional: false, dependencies: new Map() };
        packages.set(key, entry);
    }

    return entry;
}

// =====================================================================================================================
// gets or creates a snapshot entry
function ensureSnapshotRecord(snapshots, key) {
    let entry = snapshots.get(key);

    if (!entry) {
        entry = { dependencies: new Map() };
        snapshots.set(key, entry);
    }

    return entry;
}
