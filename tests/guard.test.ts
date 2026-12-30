import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkAgentEntryContract,
  checkApiClientGuard,
  checkCorePurity,
  checkFrontendDesignGates,
  checkImportBoundaries,
  checkNoAlwaysOnAgentProse,
  checkReactComponentSize,
  checkRequiredScripts,
  checkServerEntry
} from "../scripts/guard";

describe("executable architecture guard", () => {
  test("fails when the server binds to every interface", () => {
    const failures = checkServerEntry('Bun.serve({ hostname: "0.0.0.0", port, fetch: app.fetch })');

    expect(failures.map((failure) => failure.rule)).toContain("loopback-bind");
  });

  test("passes the real loopback server entry shape", () => {
    expect(checkServerEntry('Bun.serve({ hostname: "127.0.0.1", port, fetch: app.fetch })')).toEqual([]);
  });

  test("fails when API routes omit the same-origin client guard", () => {
    const failures = checkApiClientGuard("export function createApp() { return null; }");

    expect(failures.map((failure) => failure.rule)).toEqual(["same-origin-client-guard"]);
  });

  test("passes API routes that enforce the shared client header", () => {
    expect(checkApiClientGuard("pilotClientHeaderName; pilotClientHeaderValue;")).toEqual([]);
  });

  test("fails when frontend code imports server modules or bypasses the API boundary", () => {
    const failures = checkImportBoundaries([
      {
        file: "src/web/App.tsx",
        source: 'import { createApp } from "../server/app";\nfetch("/api/health");\nwindow.localStorage.getItem("x");\nconst props = { dangerouslySetInnerHTML: { __html: "x" } };'
      }
    ]);

    expect(failures.map((failure) => failure.rule)).toEqual([
      "frontend-backend-boundary",
      "single-api-boundary",
      "single-storage-boundary",
      "no-html-injection"
    ]);
  });

  test("passes a frontend module that uses shared contracts only", () => {
    expect(checkImportBoundaries([
      {
        file: "src/web/components/Overview.tsx",
        source: 'import type { OverviewResponse } from "../../shared/control-plane";\nexport function Overview() { return null; }'
      }
    ])).toEqual([]);
  });

  test("fails when server code imports React or frontend modules", () => {
    const failures = checkImportBoundaries([
      {
        file: "src/server/app.ts",
        source: 'import React from "react";\nimport App from "../web/App";\nexport const value = [React, App];'
      }
    ]);

    expect(failures.map((failure) => failure.rule)).toEqual([
      "backend-frontend-boundary",
      "backend-frontend-boundary"
    ]);
  });

  test("fails core modules that import filesystem, process, network, server, or UI boundaries", () => {
    const failures = checkCorePurity([
      {
        file: "src/core/compiler.ts",
        source: [
          'import fs from "node:fs";',
          'import { spawn } from "node:child_process";',
          'import net from "node:net";',
          'import http from "node:http";',
          'import https from "node:https";',
          'import { Hono } from "hono";',
          'import React from "react";',
          'import { createApp } from "../server/app";',
          'import App from "../web/App";',
          'const dynamicFs = await import("node:fs/promises");',
          'fetch("http://127.0.0.1");',
          "export const value = [fs, spawn, net, http, https, Hono, React, createApp, App, dynamicFs];"
        ].join("\n")
      }
    ]);

    expect(failures.length).toBeGreaterThanOrEqual(10);
    expect(failures.every((failure) => failure.rule === "core-purity")).toBe(true);
  });

  test("passes a pure core module that imports only shared contracts and data libraries", () => {
    expect(checkCorePurity([
      {
        file: "src/core/compiler.ts",
        source: 'import { stringify } from "yaml";\nimport { pilotConfigSchema } from "../shared/pilot";\nexport const compile = () => stringify({ ok: pilotConfigSchema !== null });'
      },
      {
        file: "src/server/reload.ts",
        source: 'import fs from "node:fs";\nfetch("http://127.0.0.1");'
      }
    ])).toEqual([]);
  });

  test("fails React components over 200 lines", () => {
    const source = Array.from({ length: 201 }, () => "const value = 1;").join("\n");
    const failures = checkReactComponentSize([{ file: "src/web/components/Oversized.tsx", source }]);

    expect(failures.map((failure) => failure.rule)).toEqual(["react-component-size"]);
    expect(failures[0]?.message).toContain("201");
  });

  test("passes React components at the 200 line boundary", () => {
    const source = Array.from({ length: 200 }, () => "const value = 1;").join("\n");

    expect(checkReactComponentSize([
      { file: "src/web/components/Boundary.tsx", source },
      { file: "src/web/helper.ts", source: `${source}\nconst ignored = true;` }
    ])).toEqual([]);
  });

  test("fails frontend CSS that violates color, gradient-text, or radius gates", () => {
    const failures = checkFrontendDesignGates(":root { --bg: #111111; --primary: oklch(0.62 0.09 200); } .x { background-clip: text; border-radius: 32px; }");

    expect(failures.map((failure) => failure.rule)).toEqual([
      "oklch-color-tokens",
      "design-tokens",
      "no-gradient-text",
      "radius-discipline"
    ]);
  });

  test("fails package manifests that omit executable gates", () => {
    const failures = checkRequiredScripts(JSON.stringify({ scripts: { test: "bun test" } }));

    expect(failures.length).toBeGreaterThan(0);
    expect(failures.every((failure) => failure.rule === "hard-gate-scripts")).toBe(true);
  });

  test("fails nonstandard always-on agent prose files in the repository root", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "stormpetrel-guard-prose-test-"));
    try {
      for (const file of ["AGENTS.md", "CLAUDE.md", ".cursorrules"]) {
        writeFileSync(path.join(root, file), "always-on prose\n", "utf8");
      }

      const failures = checkNoAlwaysOnAgentProse(root);

      expect(failures).toHaveLength(2);
      expect(failures.every((failure) => failure.rule === "no-prose-agent-rules")).toBe(true);
      expect(failures.map((failure) => failure.file)).not.toContain("AGENTS.md");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("requires a complete machine-checked AGENTS entry", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "stormpetrel-guard-agents-test-"));
    try {
      expect(checkAgentEntryContract(root).map((failure) => failure.rule)).toEqual(["agents-entry-required"]);

      writeFileSync(path.join(root, "AGENTS.md"), "## 强制门禁\n", "utf8");
      const failures = checkAgentEntryContract(root);

      expect(failures.length).toBeGreaterThan(0);
      expect(failures.every((failure) => failure.rule === "agents-entry-contract")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("passes a compact valid AGENTS entry and rejects machine paths in its default section", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "stormpetrel-guard-agents-valid-test-"));
    const validEntry = [
      "# AGENTS.md",
      "## 强制门禁",
      "门禁不全绿不提交",
      "## 门禁覆盖",
      "## 架构合同",
      "## 门禁文件改动授权",
      "## 默认开发方式（pstack / 土豆姐）",
      "修 bug 先复现再修根因"
    ].join("\n");
    try {
      writeFileSync(path.join(root, "AGENTS.md"), validEntry, "utf8");
      expect(checkAgentEntryContract(root)).toEqual([]);

      writeFileSync(path.join(root, "AGENTS.md"), `${validEntry}\nZ:\\machine\\example`, "utf8");
      expect(checkAgentEntryContract(root).map((failure) => failure.rule)).toContain("agents-entry-contract");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
