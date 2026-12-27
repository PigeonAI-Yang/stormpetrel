import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { compilePilotConfig } from "../src/core/compiler";
import { importClashProfile } from "../src/core/import-clash";
import { redactYamlSecrets } from "../src/server/redaction";
import { pilotConfigSchema } from "../src/shared/pilot";

const root = path.resolve("tests/parity-fixtures");
const compileFixtures = [
  "basic-chain",
  "ai-lock-match",
  "ai-lock-drift",
  "ai-lock-offline-failclosed",
  "daily-failover"
];

function stabilize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stabilize);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stabilize(item)]));
  }
  return value;
}

describe("shared Rust parity golden fixtures", () => {
  for (const fixture of compileFixtures) {
    test(`${fixture} TypeScript compiler output matches the committed golden`, async () => {
      const input = pilotConfigSchema.parse(JSON.parse(await readFile(path.join(root, `${fixture}.input.json`), "utf8")));
      const compiled = compilePilotConfig(input);
      expect(compiled.yaml).toBe(await readFile(path.join(root, `${fixture}.expected.yaml`), "utf8"));
      expect(JSON.parse(JSON.stringify(stabilize({ diagnostics: compiled.diagnostics })))).toEqual(
        JSON.parse(await readFile(path.join(root, `${fixture}.expected.json`), "utf8"))
      );
    });
  }

  test("Clash import TypeScript output matches the committed canonical golden", async () => {
    const imported = importClashProfile(await readFile(path.join(root, "clash-import.input.yaml"), "utf8"));
    expect(JSON.parse(JSON.stringify(stabilize(imported)))).toEqual(
      JSON.parse(await readFile(path.join(root, "clash-import.expected.json"), "utf8"))
    );
  });

  test("redaction TypeScript output matches the committed golden", async () => {
    const redacted = redactYamlSecrets(await readFile(path.join(root, "redaction.input.yaml"), "utf8"));
    expect(redacted).toBe(await readFile(path.join(root, "redaction.expected.yaml"), "utf8"));
  });
});
