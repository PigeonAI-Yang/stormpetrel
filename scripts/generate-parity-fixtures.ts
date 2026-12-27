import { readFile, writeFile } from "node:fs/promises";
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

async function writeGolden(filePath: string, content: string): Promise<void> {
  const crlf = String.fromCharCode(13, 10);
  const lf = String.fromCharCode(10);
  const normalized = process.platform === "win32" ? content.replaceAll(crlf, lf).replaceAll(lf, crlf) : content;
  await writeFile(filePath, normalized, "utf8");
}

for (const fixture of compileFixtures) {
  const input = compileInput(JSON.parse(await readFile(path.join(root, `${fixture}.input.json`), "utf8")));
  const compiled = compilePilotConfig(input.config, { ...(input.tun === undefined ? {} : { tun: input.tun }) });
  await writeGolden(path.join(root, `${fixture}.expected.yaml`), compiled.yaml);
  await writeGolden(path.join(root, `${fixture}.expected.json`), `${JSON.stringify(stabilize({ diagnostics: compiled.diagnostics }), null, 2)}\n`);
}

const importYaml = await readFile(path.join(root, "clash-import.input.yaml"), "utf8");
const imported = importClashProfile(importYaml);
await writeGolden(path.join(root, "clash-import.expected.json"), `${JSON.stringify(stabilize(imported), null, 2)}\n`);

const redactionYaml = await readFile(path.join(root, "redaction.input.yaml"), "utf8");
await writeGolden(path.join(root, "redaction.expected.yaml"), redactYamlSecrets(redactionYaml));
