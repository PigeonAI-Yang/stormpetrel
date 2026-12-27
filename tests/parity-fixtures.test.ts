import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { compilePilotConfig } from "../src/core/compiler";
import { importClashProfile } from "../src/core/import-clash";
import { redactYamlSecrets } from "../src/server/redaction";
import { pilotConfigSchema, pilotTunSettingsSchema, type PilotTunSettings } from "../src/shared/pilot";

const root = path.resolve("tests/parity-fixtures");
const compileFixtures = [
  "basic-chain",
  "ai-lock-match",
  "ai-lock-drift",
  "ai-lock-offline-failclosed",
  "daily-failover",
  "tun-enabled"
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

function compileInput(payload: unknown): { config: ReturnType<typeof pilotConfigSchema.parse>; tun?: PilotTunSettings } {
  if (typeof payload === "object" && payload !== null && !Array.isArray(payload) && "config" in payload) {
    const wrapped = payload as { config: unknown; tun?: unknown };
    return {
      config: pilotConfigSchema.parse(wrapped.config),
      ...(wrapped.tun === undefined ? {} : { tun: pilotTunSettingsSchema.parse(wrapped.tun) })
    };
  }
  return { config: pilotConfigSchema.parse(payload) };
}

async function readGoldenText(name: string): Promise<string> {
  const crlf = String.fromCharCode(13, 10);
  const lf = String.fromCharCode(10);
  return (await readFile(path.join(root, name), "utf8")).replaceAll(crlf, lf);
}

describe("shared Rust parity golden fixtures", () => {
  for (const fixture of compileFixtures) {
    test(`${fixture} TypeScript compiler output matches the committed golden`, async () => {
      const input = compileInput(JSON.parse(await readFile(path.join(root, `${fixture}.input.json`), "utf8")));
      const compiled = compilePilotConfig(input.config, { ...(input.tun === undefined ? {} : { tun: input.tun }) });
      expect(compiled.yaml).toBe(await readGoldenText(`${fixture}.expected.yaml`));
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
    expect(redacted).toBe(await readGoldenText("redaction.expected.yaml"));
  });
});
