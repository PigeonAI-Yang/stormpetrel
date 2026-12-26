import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const requiredLabel = "gate-change-approved";
const protectedPathPattern = /^(?:\.githooks\/|\.github\/workflows\/|scripts\/guard\.ts$|scripts\/check-gate-tamper\.ts$|eslint\.config\.js$|tsconfig\.json$|tests\/guard\.test\.ts$)/;

interface PullRequestPayload {
  readonly pull_request?: {
    readonly base?: {
      readonly ref?: unknown;
    };
    readonly labels?: unknown;
  };
}

function git(args: readonly string[]): string {
  const result = spawnSync("git", [...args], {
    encoding: "utf8",
    shell: false,
    timeout: 30000
  });
  if (result.error !== undefined) {
    throw new Error(`unable to run git ${args.join(" ")}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.status ?? "unknown"}`}`);
  }
  return result.stdout;
}

function readPullRequestPayload(eventPath: string): PullRequestPayload {
  return JSON.parse(readFileSync(eventPath, "utf8")) as PullRequestPayload;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function labelNames(labels: unknown): Set<string> {
  if (!isUnknownArray(labels)) {
    return new Set();
  }
  return new Set(labels.flatMap((label): string[] => {
    if (!isRecord(label)) {
      return [];
    }
    const name = label.name;
    return typeof name === "string" ? [name] : [];
  }));
}

export function findProtectedGateChanges(diffNameOnlyOutput: string): string[] {
  return diffNameOnlyOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && protectedPathPattern.test(line));
}

export function checkGateTamper(eventName = process.env.GITHUB_EVENT_NAME, eventPath = process.env.GITHUB_EVENT_PATH): number {
  if (eventName !== "pull_request") {
    console.info("gate-tamper check: skipped outside pull_request events");
    return 0;
  }
  if (eventPath === undefined || eventPath === "") {
    console.error("gate-tamper check: GITHUB_EVENT_PATH is required for pull_request events");
    return 1;
  }

  const payload = readPullRequestPayload(eventPath);
  const baseRef = payload.pull_request?.base?.ref;
  if (typeof baseRef !== "string" || baseRef === "") {
    console.error("gate-tamper check: pull request base ref is missing; failing closed");
    return 1;
  }

  try {
    git(["fetch", "--no-tags", "origin", `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`]);
    const diff = git(["diff", "--name-only", `origin/${baseRef}...HEAD`]);
    const protectedChanges = findProtectedGateChanges(diff);
    if (protectedChanges.length === 0) {
      console.info("gate-tamper check: no protected engineering gate files changed");
      return 0;
    }

    const changedList = protectedChanges.map((file) => `- ${file}`).join("\n");
    console.warn(`gate-tamper check: protected engineering gate files changed:\n${changedList}`);
    if (labelNames(payload.pull_request?.labels).has(requiredLabel)) {
      console.info(`gate-tamper check: ${requiredLabel} label is present`);
      return 0;
    }

    console.error([
      "gate-tamper check: protected engineering gate files changed without owner review labeling.",
      "Add the gate-change-approved label only after the CODEOWNER has reviewed the gate change.",
      "Changed files:",
      changedList
    ].join("\n"));
    return 1;
  } catch (error) {
    console.error(`gate-tamper check: unable to evaluate protected files; failing closed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = checkGateTamper();
}
