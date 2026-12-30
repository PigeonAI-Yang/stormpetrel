import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export interface SourceFile {
  readonly file: string;
  readonly source: string;
}

export interface GuardViolation {
  readonly rule: string;
  readonly file: string;
  readonly message: string;
}

function violation(rule: string, file: string, message: string): GuardViolation {
  return { rule, file, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function checkRequiredScripts(packageJsonSource: string, file = "package.json"): GuardViolation[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJsonSource);
  } catch {
    return [violation("hard-gate-scripts", file, "package.json must be valid JSON so the hard gates are inspectable")];
  }
  if (!isRecord(parsed)) {
    return [violation("hard-gate-scripts", file, "package.json must contain executable scripts for typecheck, lint, test, guard, core:install, build, verify, check, and prepare")];
  }
  const scripts = parsed.scripts;
  if (!isRecord(scripts)) {
    return [violation("hard-gate-scripts", file, "package.json must contain executable scripts for typecheck, lint, test, guard, core:install, build, verify, check, and prepare")];
  }

  const required = ["dev", "build", "start", "typecheck", "lint", "test", "guard", "core:install", "verify", "check", "prepare"] as const;
  return required.flatMap((name) => {
    const command = scripts[name];
    return typeof command === "string" && command.length > 0
      ? []
      : [violation("hard-gate-scripts", file, `missing executable ${name} gate; add it to package.json scripts`)];
  });
}

export function checkServerEntry(source: string, file = "src/server/index.ts"): GuardViolation[] {
  const failures: GuardViolation[] = [];
  if (!source.includes('hostname: "127.0.0.1"')) {
    failures.push(violation("loopback-bind", file, 'the control server must bind with hostname: "127.0.0.1"'));
  }
  if (/0\.0\.0\.0|::\/0/.test(source)) {
    failures.push(violation("loopback-bind", file, "the control server must not bind to every network interface"));
  }
  return failures;
}

export function checkApiClientGuard(source: string, file = "src/server/app.ts"): GuardViolation[] {
  return source.includes("pilotClientHeaderName") && source.includes("pilotClientHeaderValue")
    ? []
    : [violation("same-origin-client-guard", file, "API routes must require the shared Stormpetrel client header")];
}

function importSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const patterns = [
    /import\s+(?:type\s+)?[^"']*?from\s+["']([^"']+)["']/g,
    /import\s*["']([^"']+)["']/g,
    /export\s+[^"']*?from\s+["']([^"']+)["']/g,
    /import\s*\(\s*["']([^"']+)["']\s*\)/g,
    /require\s*\(\s*["']([^"']+)["']\s*\)/g
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier !== undefined) {
        specifiers.push(specifier);
      }
    }
  }
  return specifiers;
}

export function checkImportBoundaries(files: readonly SourceFile[]): GuardViolation[] {
  const failures: GuardViolation[] = [];
  for (const { file, source } of files) {
    const normalized = file.replaceAll("\\", "/");
    const specifiers = importSpecifiers(source);

    if (normalized.startsWith("src/web/")) {
      for (const specifier of specifiers) {
        if (specifier.includes("../server") || specifier.includes("/server/") || specifier.startsWith("src/server")) {
          failures.push(violation("frontend-backend-boundary", normalized, "frontend code must use shared contracts and src/web/api.ts, never server modules"));
        }
        if (specifier === "hono" || specifier.startsWith("@hono/")) {
          failures.push(violation("frontend-backend-boundary", normalized, "frontend code must not import server framework packages"));
        }
      }
      if (!normalized.endsWith("src/web/api.ts") && /\bfetch\s*\(/.test(source)) {
        failures.push(violation("single-api-boundary", normalized, "frontend network calls belong in src/web/api.ts"));
      }
      if (!normalized.endsWith("src/web/api.ts") && /\blocalStorage\b/.test(source)) {
        failures.push(violation("single-storage-boundary", normalized, "browser storage access belongs in src/web/api.ts"));
      }
      if (/\bdangerouslySetInnerHTML\b/.test(source)) {
        failures.push(violation("no-html-injection", normalized, "render text with React; do not inject HTML"));
      }
    }

    if (normalized.startsWith("src/server/")) {
      for (const specifier of specifiers) {
        if (specifier === "react" || specifier === "react-dom" || specifier.includes("../web") || specifier.includes("/web/")) {
          failures.push(violation("backend-frontend-boundary", normalized, "server code must not import frontend modules or React"));
        }
      }
    }
  }
  return failures;
}

export function checkCorePurity(files: readonly SourceFile[]): GuardViolation[] {
  const failures: GuardViolation[] = [];
  const forbiddenNodeImports = ["node:fs", "node:child_process", "node:net", "node:http", "node:https"] as const;

  for (const { file, source } of files) {
    const normalized = file.replaceAll("\\", "/");
    if (!normalized.startsWith("src/core/")) {
      continue;
    }

    for (const specifier of importSpecifiers(source)) {
      const forbiddenNodeImport = forbiddenNodeImports.some((forbidden) => specifier === forbidden || specifier.startsWith(`${forbidden}/`));
      if (forbiddenNodeImport) {
        failures.push(violation("core-purity", normalized, `src/core must stay pure; forbidden import ${specifier}`));
      }
      if (specifier === "hono" || specifier.startsWith("hono/") || specifier === "react" || specifier === "react-dom" || specifier.startsWith("react/")) {
        failures.push(violation("core-purity", normalized, `src/core must not import server or UI framework module ${specifier}`));
      }
      if (specifier.includes("../server") || specifier.includes("/server/") || specifier.includes("../web") || specifier.includes("/web/")) {
        failures.push(violation("core-purity", normalized, `src/core must not import server or web module ${specifier}`));
      }
    }

    if (/\bfetch\s*\(/.test(source)) {
      failures.push(violation("core-purity", normalized, "src/core must not call fetch; network access belongs outside the pure compiler"));
    }
  }
  return failures;
}

export function checkReactComponentSize(files: readonly SourceFile[], maxLines = 200): GuardViolation[] {
  const failures: GuardViolation[] = [];
  for (const { file, source } of files) {
    const normalized = file.replaceAll("\\", "/");
    if (!normalized.startsWith("src/web/") || !normalized.endsWith(".tsx")) {
      continue;
    }
    const lineCount = source.length === 0 ? 0 : source.split(/\r?\n/).length;
    if (lineCount > maxLines) {
      failures.push(violation(
        "react-component-size",
        normalized,
        `React components under src/web must stay at or below ${maxLines} lines; this file has ${lineCount}`
      ));
    }
  }
  return failures;
}

export function checkFrontendDesignGates(source: string, file = "src/web/styles.css"): GuardViolation[] {
  const failures: GuardViolation[] = [];
  if (/#[0-9a-fA-F]{3,8}\b/.test(source)) {
    failures.push(violation("oklch-color-tokens", file, "use OKLCH color tokens instead of hexadecimal colors"));
  }
  if (!source.includes("--bg: oklch(") || !source.includes("--primary: oklch(")) {
    failures.push(violation("design-tokens", file, "styles.css must define --bg and --primary as OKLCH design tokens"));
  }
  if (/background-clip\s*:\s*text/.test(source)) {
    failures.push(violation("no-gradient-text", file, "use solid typography colors; gradient text is banned"));
  }
  if (/border-radius\s*:\s*(?:3[2-9]|[4-9]\d|\d{3,})px/.test(source)) {
    failures.push(violation("radius-discipline", file, "cards and controls must stay below 32px border radius; use 8-16px or pills"));
  }
  return failures;
}

export function checkNoAlwaysOnAgentProse(root: string): GuardViolation[] {
  const forbidden = ["CLAUDE.md", ".cursorrules"] as const;
  return forbidden.flatMap((file) => existsSync(path.join(root, file))
    ? [violation("no-prose-agent-rules", file, "encode enforceable rules in scripts/guard.ts, package scripts, types, or tests instead of always-on agent prose")]
    : []);
}

const requiredAgentsEntryContent = [
  "## 强制门禁",
  "## 门禁覆盖",
  "## 架构合同",
  "## 门禁文件改动授权",
  "## 默认开发方式（pstack / 土豆姐）",
  "门禁不全绿不提交",
  "修 bug 先复现再修根因"
] as const;

export function checkAgentEntryContract(root: string): GuardViolation[] {
  const file = "AGENTS.md";
  const agentsPath = path.join(root, file);
  if (!existsSync(agentsPath)) {
    return [violation("agents-entry-required", file, "the standard machine-checked AGENTS.md repository entry is required")];
  }

  const source = readFileSync(agentsPath, "utf8");
  const failures: GuardViolation[] = [];
  const lineCount = source.length === 0 ? 0 : source.split(/\r?\n/).length;
  if (lineCount > 120) {
    failures.push(violation("agents-entry-contract", file, `AGENTS.md must stay at or below 120 lines; this file has ${lineCount}`));
  }
  for (const required of requiredAgentsEntryContent) {
    if (!source.includes(required)) {
      failures.push(violation("agents-entry-contract", file, `AGENTS.md is missing required content: ${required}`));
    }
  }

  const defaultSectionIndex = source.indexOf("## 默认开发方式（pstack / 土豆姐）");
  const defaultSection = defaultSectionIndex >= 0 ? source.slice(defaultSectionIndex) : "";
  if (/[A-Za-z]:\\|yangda01/i.test(defaultSection)) {
    failures.push(violation("agents-entry-contract", file, "the default development section must not contain personal identifiers or machine paths"));
  }
  return failures;
}

function collectSourceFiles(root: string, relativeDirectory: string): SourceFile[] {
  const directory = path.join(root, relativeDirectory);
  if (!existsSync(directory)) {
    return [];
  }
  const files: SourceFile[] = [];
  for (const entry of readdirSync(directory)) {
    const absolute = path.join(directory, entry);
    const relative = path.join(relativeDirectory, entry).replaceAll("\\", "/");
    if (statSync(absolute).isDirectory()) {
      files.push(...collectSourceFiles(root, relative));
    } else if (/\.(?:ts|tsx|css)$/.test(entry)) {
      files.push({ file: relative, source: readFileSync(absolute, "utf8") });
    }
  }
  return files;
}

function readRequiredFile(root: string, file: string): string {
  return readFileSync(path.join(root, file), "utf8");
}

export function runGuard(root = process.cwd()): GuardViolation[] {
  const sourceFiles = [...collectSourceFiles(root, "src"), ...collectSourceFiles(root, "scripts")];
  return [
    ...checkRequiredScripts(readRequiredFile(root, "package.json")),
    ...checkServerEntry(readRequiredFile(root, "src/server/index.ts")),
    ...checkApiClientGuard(readRequiredFile(root, "src/server/app.ts")),
    ...checkImportBoundaries(sourceFiles),
    ...checkCorePurity(sourceFiles),
    ...checkReactComponentSize(sourceFiles),
    ...checkFrontendDesignGates(readRequiredFile(root, "src/web/styles.css")),
    ...checkNoAlwaysOnAgentProse(root),
    ...checkAgentEntryContract(root)
  ];
}

if (import.meta.main) {
  const failures = runGuard();
  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`${failure.rule}: ${failure.file}: ${failure.message}`);
    }
    process.exitCode = 1;
  } else {
    console.info("guard: all executable architecture, security, and no-prose gates passed");
  }
}
