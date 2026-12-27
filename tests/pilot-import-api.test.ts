import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pilotClientHeaderName, pilotClientHeaderValue } from "../src/shared/control-plane";
import {
  checkPilotNodesResponseSchema,
  importClashResponseSchema,
  pilotModelResponseSchema
} from "../src/shared/pilot";
import { createApp } from "../src/server/app";
import type { FetchLike } from "../src/server/mihomo";

const temporaryDirectories: string[] = [];

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stormpetrel-import-api-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const clashFixture = `
mixed-port: 7897
secret: fixture-controller-secret
proxies:
  - name: 直连机器
    type: ss
    server: direct.example.test
    port: 1443
    cipher: aes-128-gcm
    password: fixture-node-password
  - name: 中转机器
    type: socks5
    server: relay.example.test
    port: 1080
    username: fixture-relay-user
    password: fixture-relay-password
  - name: 落地机器
    type: vless
    server: landing.example.test
    port: 443
    uuid: fixture-node-uuid
    dialer-proxy: 中转机器
  - name: 坏机器
    type: ss
    port: 443
`;

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function createHarness(storePath: string) {
  const upstreamCalls: string[] = [];
  const resolverCalls: (string | null)[] = [];
  const fetcher: FetchLike = async (input, init) => {
    await Promise.resolve();
    const rawUrl = input instanceof URL ? input.toString() : input instanceof Request ? input.url : input;
    const url = new URL(rawUrl);
    upstreamCalls.push(`${init?.method ?? "GET"} ${decodeURIComponent(url.pathname)}`);
    if (url.pathname.endsWith("/delay")) {
      if (decodeURIComponent(url.pathname).includes("直连机器")) {
        return json({ message: "timeout" }, 500);
      }
      return json({ delay: 54 });
    }
    return json({ message: "not found" }, 404);
  };
  const app = createApp({
    fetcher,
    pilotStorePath: storePath,
    now: () => new Date("2026-12-27T05:00:00Z"),
    clashProfileResolver: async (requestedPath) => {
      await Promise.resolve();
      resolverCalls.push(requestedPath ?? null);
      return { path: "fixture-profile.yaml", yaml: clashFixture };
    },
    probeExitIpFetcher: async (name) => {
      await Promise.resolve();
      return name === "落地机器" ? { ip: "203.0.113.10", country: "NL" } : null;
    }
  });

  async function api(pathname: string, options: { method?: string; body?: unknown } = {}): Promise<Response> {
    const headers = new Headers();
    headers.set(pilotClientHeaderName, pilotClientHeaderValue);
    const init: RequestInit = { method: options.method ?? "GET", headers };
    if (options.body !== undefined) {
      headers.set("content-type", "application/json");
      init.body = JSON.stringify(options.body);
    }
    return app.fetch(new Request(`http://127.0.0.1:8787${pathname}`, init));
  }

  return { api, upstreamCalls, resolverCalls };
}

describe("pilot import, public model, and node status API", () => {
  test("returns a null public model before anything has been imported", async () => {
    const directory = await createTempDirectory();
    const harness = createHarness(path.join(directory, "pilot-model.json"));

    const response = await harness.api("/api/pilot/model");

    expect(response.status).toBe(200);
    expect(pilotModelResponseSchema.parse(await response.json())).toEqual({ model: null });
  });

  test("imports a read-only profile, persists the full server-side model, and redacts credentials from the browser payload", async () => {
    const directory = await createTempDirectory();
    const storePath = path.join(directory, "pilot-model.json");
    const harness = createHarness(storePath);

    const response = await harness.api("/api/pilot/import", { method: "POST", body: {} });
    const responseText = await response.text();

    expect(response.status).toBe(200);
    for (const credential of ["fixture-controller-secret", "fixture-node-password", "fixture-relay-password", "fixture-node-uuid"]) {
      expect(responseText).not.toContain(credential);
    }
    const payload = importClashResponseSchema.parse(JSON.parse(responseText));
    expect(payload).toMatchObject({ importedNodeCount: 3, importedChainCount: 1, unsupportedCount: 1 });
    expect(payload.unsupported[0]).toMatchObject({ name: "坏机器" });
    expect(payload.model.config.nodes[0]).not.toHaveProperty("rawConfig");
    expect(payload.model.config).not.toHaveProperty("baseConfig");
    expect(payload.model.config.chains[0]?.name).toBe("落地机器（原链路）");

    const persisted = await readFile(storePath, "utf8");
    for (const credential of ["fixture-controller-secret", "fixture-node-password", "fixture-relay-password", "fixture-node-uuid"]) {
      expect(persisted).not.toContain(credential);
    }
    expect(persisted).toContain("stormpetrel-enc:v1");
    expect(harness.resolverCalls).toEqual([null]);

    const modelResponse = await harness.api("/api/pilot/model");
    const modelText = await modelResponse.text();
    expect(modelResponse.status).toBe(200);
    for (const credential of ["fixture-controller-secret", "fixture-node-password", "fixture-relay-password", "fixture-node-uuid"]) {
      expect(modelText).not.toContain(credential);
    }
    expect(pilotModelResponseSchema.parse(JSON.parse(modelText)).model?.config.nodes).toHaveLength(3);
  });

  test("passes an explicit profile path to the read-only resolver", async () => {
    const directory = await createTempDirectory();
    const harness = createHarness(path.join(directory, "pilot-model.json"));

    const response = await harness.api("/api/pilot/import", { method: "POST", body: { path: "J:/fixture/profile.yaml" } });

    expect(response.status).toBe(200);
    expect(harness.resolverCalls).toEqual(["J:/fixture/profile.yaml"]);
  });

  test("checks one machine by id, stores its result, and keeps exact per-node exit IP data", async () => {
    const directory = await createTempDirectory();
    const harness = createHarness(path.join(directory, "pilot-model.json"));
    const imported = importClashResponseSchema.parse(await (await harness.api("/api/pilot/import", { method: "POST", body: {} })).json());
    const landing = imported.model.config.nodes.find((node) => node.name === "落地机器");
    expect(landing).toBeDefined();
    if (landing === undefined) {
      throw new Error("fixture must contain the landing node");
    }

    const response = await harness.api("/api/pilot/status/check", {
      method: "POST",
      body: { nodeIds: [landing.id], timeoutMs: 1500 }
    });

    expect(response.status).toBe(200);
    const payload = checkPilotNodesResponseSchema.parse(await response.json());
    expect(payload.results).toHaveLength(1);
    expect(payload.results[0]).toMatchObject({
      name: "落地机器",
      alive: true,
      delayMs: 54,
      exitIp: "203.0.113.10",
      exitCountry: "NL",
      checkedAt: "2026-12-27T05:00:00.000Z"
    });
    expect(payload.model.statuses[landing.id]).toMatchObject({ alive: true, exitIp: "203.0.113.10" });
    expect(harness.upstreamCalls).toEqual(["GET /proxies/落地机器/delay"]);

    const persistedModel = pilotModelResponseSchema.parse(await (await harness.api("/api/pilot/model")).json());
    expect(persistedModel.model?.statuses[landing.id]?.delayMs).toBe(54);
  });

  test("dead machines stay unknown for exit IP and never inherit another route's address", async () => {
    const directory = await createTempDirectory();
    const harness = createHarness(path.join(directory, "pilot-model.json"));
    const imported = importClashResponseSchema.parse(await (await harness.api("/api/pilot/import", { method: "POST", body: {} })).json());
    const direct = imported.model.config.nodes.find((node) => node.name === "直连机器");
    expect(direct).toBeDefined();
    if (direct === undefined) {
      throw new Error("fixture must contain the direct node");
    }

    const response = await harness.api("/api/pilot/status/check", {
      method: "POST",
      body: { nodeIds: [direct.id] }
    });

    expect(response.status).toBe(200);
    const payload = checkPilotNodesResponseSchema.parse(await response.json());
    expect(payload.results[0]).toMatchObject({
      name: "直连机器",
      alive: false,
      delayMs: null,
      exitIp: null,
      exitCountry: null
    });
    expect(JSON.stringify(payload)).not.toContain("203.0.113.10");
  });

  test("rejects a status check for an unknown machine before touching the controller", async () => {
    const directory = await createTempDirectory();
    const harness = createHarness(path.join(directory, "pilot-model.json"));
    await harness.api("/api/pilot/import", { method: "POST", body: {} });
    const before = harness.upstreamCalls.length;

    const response = await harness.api("/api/pilot/status/check", {
      method: "POST",
      body: { nodeIds: ["node-missing"] }
    });

    expect(response.status).toBe(400);
    expect(harness.upstreamCalls).toHaveLength(before);
  });
});
