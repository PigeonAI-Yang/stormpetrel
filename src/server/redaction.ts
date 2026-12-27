import { parse, stringify } from "yaml";

const sensitiveKeyPattern = /(?:password|passwd|uuid|psk|token|secret|private[-_]?key|api[-_]?key|authorization|auth-password)/i;
const redactedValue = "<redacted>";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redactValue(value: unknown, keyName?: string): unknown {
  if (keyName !== undefined && sensitiveKeyPattern.test(keyName)) {
    return redactedValue;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry));
  }
  if (isRecord(value)) {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      output[key] = redactValue(entry, key);
    }
    return output;
  }
  return value;
}

function collectValues(value: unknown, output: Set<string>, keyName?: string): void {
  if (keyName !== undefined && sensitiveKeyPattern.test(keyName)) {
    if (typeof value === "string" && value.length >= 4) {
      output.add(value);
    }
    if (typeof value === "number" || typeof value === "boolean") {
      const text = String(value);
      if (text.length >= 4) {
        output.add(text);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectValues(entry, output);
    }
    return;
  }
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      collectValues(entry, output, key);
    }
  }
}

export function sensitiveValuesFromYaml(yamlText: string): string[] {
  try {
    const output = new Set<string>();
    collectValues(parse(yamlText), output);
    return [...output].sort((left, right) => right.length - left.length);
  } catch {
    return [];
  }
}

export function redactSensitiveText(text: string, sensitiveValues: readonly string[]): string {
  let output = text;
  for (const value of sensitiveValues) {
    output = output.replaceAll(value, redactedValue);
  }
  return output;
}

export function redactYamlSecrets(yamlText: string): string {
  try {
    return stringify(redactValue(parse(yamlText)), { indent: 2, lineWidth: 0 });
  } catch {
    return yamlText
      .split(/\r?\n/)
      .map((line) => {
        const match = /^(\s*[-\s]?)([A-Za-z0-9_-]*(password|passwd|uuid|psk|token|secret|private[-_]?key|api[-_]?key|authorization|auth-password)[A-Za-z0-9_-]*)(\s*:\s*)(.*)$/i.exec(line);
        return match === null ? line : `${match[1] ?? ""}${match[2] ?? ""}${match[4] ?? ": "}${redactedValue}`;
      })
      .join("\n");
  }
}
