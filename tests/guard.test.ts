import { describe, expect, test } from "bun:test";
import {
  checkFrontendDesignGates,
  checkImportBoundaries,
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

  test("fails when frontend code imports server modules or bypasses the API boundary", () => {
    const failures = checkImportBoundaries([
      {
        file: "src/web/App.tsx",
        source: 'import { createApp } from "../server/app";\nfetch("/api/health");\nwindow.localStorage.getItem("x");'
      }
    ]);

    expect(failures.map((failure) => failure.rule)).toEqual([
      "frontend-backend-boundary",
      "single-api-boundary",
      "single-storage-boundary"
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

  test("fails frontend CSS that uses hex colors or banned gradient text", () => {
    const failures = checkFrontendDesignGates(":root { --bg: #111111; --primary: oklch(0.62 0.09 200); } .x { background-clip: text; }");

    expect(failures.map((failure) => failure.rule)).toEqual(["oklch-color-tokens", "design-tokens", "no-gradient-text"]);
  });

  test("fails package manifests that omit executable gates", () => {
    const failures = checkRequiredScripts(JSON.stringify({ scripts: { test: "bun test" } }));

    expect(failures.length).toBeGreaterThan(0);
    expect(failures.every((failure) => failure.rule === "hard-gate-scripts")).toBe(true);
  });
});
