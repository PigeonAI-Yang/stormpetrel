import { compilePilotConfig } from "../core/compiler";
import {
  pilotPreviewResponseSchema,
  pilotYamlDiffSchema,
  type PilotConfig,
  type PilotPreviewResponse,
  type PilotYamlDiff,
  type PilotTunSettingsInput,
  type ValidateResponse
} from "../shared/pilot";
import { redactSensitiveText, redactYamlSecrets, sensitiveValuesFromYaml } from "./redaction";
import { validateConfigYaml, type CoreTestRunner } from "./reload";

export interface PilotPreviewDependencies {
  readonly testRunner?: CoreTestRunner;
  readonly baselineYaml?: string;
  readonly tun?: PilotTunSettingsInput;
}


function targetName(config: PilotConfig, targetId: string): string {
  const node = config.nodes.find((candidate) => candidate.id === targetId);
  if (node !== undefined) {
    return node.name;
  }
  const chain = config.chains.find((candidate) => candidate.id === targetId);
  if (chain !== undefined) {
    return chain.name;
  }
  return targetId;
}

function summarize(config: PilotConfig, validation: ValidateResponse) {
  return {
    activeChains: config.chains.filter((chain) => chain.enabled).map((chain) => {
      const relay = chain.relayNodeId === undefined
        ? undefined
        : config.nodes.find((node) => node.id === chain.relayNodeId);
      const landing = config.nodes.find((node) => node.id === chain.landingNodeId);
      return {
        id: chain.id,
        name: chain.name,
        relayNodeId: chain.relayNodeId ?? null,
        relayName: relay?.name ?? null,
        landingNodeId: chain.landingNodeId,
        landingName: landing?.name ?? chain.landingNodeId
      };
    }),
    pinnedAiDomains: [...config.aiLock.domains],
    fallbackOrder: [
      { targetId: config.dailyFailover.primaryId, targetName: targetName(config, config.dailyFailover.primaryId), primary: true },
      ...config.dailyFailover.backupIds.map((targetId) => ({
        targetId,
        targetName: targetName(config, targetId),
        primary: false
      }))
    ],
    aiLock: {
      enabled: config.aiLock.enabled,
      targetId: config.aiLock.targetId,
      targetName: targetName(config, config.aiLock.targetId),
      circuitBreaker: "REJECT" as const
    },
    validationOk: validation.valid,
    validationErrors: validation.valid
      ? []
      : validation.diagnostics.length === 0
        ? ["mihomo 配置预检失败"]
        : validation.diagnostics.map((diagnostic) => diagnostic.message).slice(0, 20)
  };
}

function linePreview(yaml: string, maxLines: number): string {
  const lines = yaml.split(/\r?\n/);
  if (lines.length <= maxLines) {
    return yaml;
  }
  return `${lines.slice(0, maxLines).join("\n")}\n# … 预览已截断；完整内容已通过脱敏 YAML 字段返回\n`;
}

export function diffYaml(beforeYaml: string, afterYaml: string): PilotYamlDiff {
  if (beforeYaml === afterYaml) {
    return pilotYamlDiffSchema.parse({ changed: false, addedLines: [], removedLines: [], unified: "" });
  }

  const beforeLines = beforeYaml === "" ? [] : beforeYaml.split(/\r?\n/);
  const afterLines = afterYaml === "" ? [] : afterYaml.split(/\r?\n/);
  let prefix = 0;
  while (prefix < beforeLines.length && prefix < afterLines.length && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix
    && suffix < afterLines.length - prefix
    && beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const beforeEnd = beforeLines.length - suffix;
  const afterEnd = afterLines.length - suffix;
  const removedLines = beforeLines.slice(prefix, beforeEnd);
  const addedLines = afterLines.slice(prefix, afterEnd);
  const context = 3;
  const contextStart = Math.max(0, prefix - context);
  const beforeContext = beforeLines.slice(contextStart, prefix);
  const afterContext = afterLines.slice(afterEnd, Math.min(afterLines.length, afterEnd + context));
  const unifiedLines = [
    "--- 当前运行配置（已脱敏）",
    "+++ 候选配置（已脱敏）",
    ...beforeContext.map((line) => ` ${line}`),
    ...removedLines.map((line) => `-${line}`),
    ...addedLines.map((line) => `+${line}`),
    ...afterContext.map((line) => ` ${line}`)
  ];
  let unified = `${unifiedLines.join("\n")}\n`;
  if (unified.length > 20000) {
    unified = `${unified.slice(0, 20000)}\n# … diff 已截断\n`;
  }

  return pilotYamlDiffSchema.parse({
    changed: true,
    addedLines: addedLines.slice(0, 400),
    removedLines: removedLines.slice(0, 400),
    unified
  });
}

function redactedValidation(validation: ValidateResponse, sensitiveValues: readonly string[]): ValidateResponse {
  return {
    ...validation,
    stdout: redactSensitiveText(validation.stdout, sensitiveValues),
    stderr: redactSensitiveText(validation.stderr, sensitiveValues),
    diagnostics: validation.diagnostics.map((diagnostic) => ({
      ...diagnostic,
      message: redactSensitiveText(diagnostic.message, sensitiveValues)
    }))
  };
}

export async function createPilotPreview(
  config: PilotConfig,
  dependencies: PilotPreviewDependencies = {}
): Promise<PilotPreviewResponse> {
  const compiled = compilePilotConfig(config, { ...(dependencies.tun === undefined ? {} : { tun: dependencies.tun }) });
  const rawValidation = await validateConfigYaml(compiled.yaml, {
    ...(dependencies.testRunner === undefined ? {} : { testRunner: dependencies.testRunner })
  });
  const sensitiveValues = sensitiveValuesFromYaml(compiled.yaml);
  const validation = redactedValidation(rawValidation, sensitiveValues);
  const redactedYaml = redactYamlSecrets(compiled.yaml);
  const baselineYaml = dependencies.baselineYaml ?? "";
  const redactedBaseline = baselineYaml === "" ? "" : redactYamlSecrets(baselineYaml);
  const summary = summarize(config, validation);
  return pilotPreviewResponseSchema.parse({
    summary,
    validation,
    redactedYaml,
    redactedYamlPreview: linePreview(redactedYaml, 160),
    yamlDiff: diffYaml(redactedBaseline, redactedYaml)
  });
}

