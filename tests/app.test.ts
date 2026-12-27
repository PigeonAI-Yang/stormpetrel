import { describe, expect, test } from "bun:test";
import {
  apiProblemSchema,
  delayResponseSchema,
  desktopPingResponseSchema,
  healthResponseSchema,
  overviewResponseSchema,
  pilotClientHeaderName,
  pilotClientHeaderValue,
  proxiesResponseSchema
} from "../src/shared/control-plane";
import { createApp } from "../src/server/app";
import type { FetchLike } from "../src/server/mihomo";

interface UpstreamCall {
  readonly url: string;
  readonly pathname: string;
  readonly method: string;
  readonly authorization: string | null;
  readonly body: string | null;
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function createHarness(fetchOverride?: FetchLike) {
  const calls: UpstreamCall[] = [];
  const defaultFetcher: FetchLike = async (input, init) => {
    await Promise.resolve();
    const rawUrl = input instanceof URL ? input.toString() : input instanceof Request ? input.url : input;
    const url = new URL(rawUrl);
    const headers = new Headers(init?.headers);
    const method = init?.method ?? "GET";
    calls.push({
      url: rawUrl,
      pathname: url.pathname,
      method,
      authorization: headers.get("authorization"),
      body: typeof init?.body === "string" ? init.body : null
    });

    if (url.pathname === "/version") {
      return json({ meta: true, version: "1.19.0" });
    }
    if (url.pathname === "/configs" && method === "GET") {
      return json({ mode: "rule", "log-level": "info", "mixed-port": 7890, "allow-lan": false });
    }
    if (url.pathname === "/configs" && method === "PATCH") {
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/proxies") {
      return json({
        proxies: {
          GLOBAL: {
            name: "GLOBAL",
            type: "Selector",
            udp: true,
            alive: true,
            history: [],
            now: "Node B",
            all: ["Node A", "Node B"]
          },
          "Node A": {
            name: "Node A",
            type: "Shadowsocks",
            udp: true,
            alive: true,
            history: [{ time: "2026-12-27T00:00:00Z", delay: 91 }],
            "provider-name": "provider-one"
          },
          "Node B": {
            name: "Node B",
            type: "VLESS",
            udp: false,
            alive: true,
            history: [{ time: "2026-12-27T00:00:00Z", delay: 43 }]
          }
        }
      });
    }
    if (url.pathname.endsWith("/delay")) {
      return json({ delay: 87 });
    }
    if (url.pathname.startsWith("/proxies/") && method === "PUT") {
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/rules" && method === "GET") {
      return json({
        rules: [
          { index: 0, type: "DOMAIN", payload: "example.com", proxy: "GLOBAL", size: -1, extra: { disabled: false, hitCount: 3 } }
        ]
      });
    }
    if (url.pathname === "/rules/disable" && method === "PATCH") {
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/connections" && method === "GET") {
      return json({
        downloadTotal: 2048,
        uploadTotal: 1024,
        memory: 4096,
        connections: [
          {
            id: "conn/1",
            metadata: { network: "tcp", type: "HTTP", sourceIP: "127.0.0.1", sourcePort: "5001", host: "example.com", destinationPort: "443", process: "browser.exe" },
            upload: 100,
            download: 900,
            start: "2026-12-27T01:00:00Z",
            chains: ["Node B", "GLOBAL"],
            providerChains: [],
            rule: "DOMAIN",
            rulePayload: "example.com"
          }
        ]
      });
    }
    if ((url.pathname === "/connections" || url.pathname.startsWith("/connections/")) && method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    return json({ message: "not found" }, 404);
  };

  const instrumentedFetcher: FetchLike = async (input, init) => {
    if (fetchOverride !== undefined) {
      return fetchOverride(input, init);
    }
    return defaultFetcher(input, init);
  };

  const app = createApp({
    fetcher: instrumentedFetcher,
    defaultSecret: "test-secret",
    controlToken: "0123456789abcdef0123456789abcdef",
    now: () => new Date("2026-12-27T02:00:00Z")
  });
  return { app, calls };
}

type Harness = ReturnType<typeof createHarness>;

async function api(
  harness: Harness,
  path: string,
  options: { method?: string; body?: unknown; trusted?: boolean; controlToken?: string | false; headers?: Record<string, string> } = {}
): Promise<Response> {
  const headers = new Headers(options.headers ?? {});
  if (options.trusted !== false) {
    headers.set(pilotClientHeaderName, pilotClientHeaderValue);
  }
  if (options.controlToken !== false) {
    headers.set("x-stormpetrel-token", options.controlToken ?? "0123456789abcdef0123456789abcdef");
  }
  const init: RequestInit = { method: options.method ?? "GET", headers };
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    init.body = JSON.stringify(options.body);
  }
  return harness.app.fetch(new Request(`http://127.0.0.1:8787${path}`, init));
}

describe("control API", () => {
  test("rejects browsers that do not present the pilot client header", async () => {
    const harness = createHarness();
    const response = await api(harness, "/api/health", { trusted: false });

    expect(response.status).toBe(403);
    expect(apiProblemSchema.parse(await response.json()).detail).toContain("Stormpetrel web shell");
    expect(harness.calls).toHaveLength(0);
  });

  test("identifies the desktop control plane without probing the mihomo controller", async () => {
    const harness = createHarness();
    const response = await api(harness, "/api/desktop/ping");

    expect(response.status).toBe(200);
    expect(desktopPingResponseSchema.parse(await response.json())).toEqual({
      application: "stormpetrel",
      protocol: 1
    });
    expect(harness.calls).toHaveLength(0);
  });

  test("rejects desktop control-plane probes without the loopback token", async () => {
    const harness = createHarness();
    const response = await api(harness, "/api/desktop/ping", { controlToken: false });

    expect(response.status).toBe(403);
    expect(apiProblemSchema.parse(await response.json()).detail).toContain("本机控制令牌");
    expect(harness.calls).toHaveLength(0);
  });

  test("rejects desktop control-plane probes with the wrong loopback token", async () => {
    const harness = createHarness();
    const response = await api(harness, "/api/desktop/ping", { controlToken: "wrong-token" });

    expect(response.status).toBe(403);
    expect(harness.calls).toHaveLength(0);
  });

  test("reports controller health through the typed contract", async () => {
    const harness = createHarness();
    const response = await api(harness, "/api/health");

    expect(response.status).toBe(200);
    const payload = healthResponseSchema.parse(await response.json());
    expect(payload).toEqual({
      serverTime: "2026-12-27T02:00:00.000Z",
      controller: { connected: true, version: "1.19.0", meta: true, mode: "rule" }
    });
    expect(harness.calls.map((call) => call.pathname).sort()).toEqual(["/configs", "/version"]);
    expect(harness.calls[0]?.authorization).toBe("Bearer test-secret");
  });

  test("aggregates overview data from version, config, and connections", async () => {
    const harness = createHarness();
    const response = await api(harness, "/api/overview");

    expect(response.status).toBe(200);
    expect(overviewResponseSchema.parse(await response.json())).toEqual({
      version: "1.19.0",
      meta: true,
      mode: "rule",
      logLevel: "info",
      mixedPort: 7890,
      allowLan: false,
      activeConnections: 1,
      uploadTotal: 1024,
      downloadTotal: 2048,
      memory: 4096
    });
  });

  test("transforms upstream proxy records into the shared proxy contract", async () => {
    const harness = createHarness();
    const response = await api(harness, "/api/proxies");

    expect(response.status).toBe(200);
    const payload = proxiesResponseSchema.parse(await response.json());
    expect(payload.proxies[0]?.name).toBe("GLOBAL");
    expect(payload.proxies.find((proxy) => proxy.name === "Node A")?.providerName).toBe("provider-one");
  });

  test("selects proxies through the upstream endpoint with path encoding", async () => {
    const harness = createHarness();
    const groupName = "选择/核心";
    const response = await api(harness, `/api/proxies/${encodeURIComponent(groupName)}/select`, {
      method: "PUT",
      body: { name: "Node A" }
    });

    expect(response.status).toBe(204);
    const upstream = harness.calls.find((call) => call.method === "PUT");
    expect(upstream?.pathname).toBe(`/proxies/${encodeURIComponent(groupName)}`);
    expect(upstream?.body).toBe(JSON.stringify({ name: "Node A" }));
    expect(upstream?.authorization).toBe("Bearer test-secret");
  });

  test("rejects an invalid mode before touching the upstream controller", async () => {
    const harness = createHarness();
    const response = await api(harness, "/api/config/mode", { method: "PATCH", body: { mode: "proxy" } });

    expect(response.status).toBe(400);
    expect(harness.calls).toHaveLength(0);
  });

  test("returns delay measurements through the typed contract", async () => {
    const harness = createHarness();
    const response = await api(harness, "/api/proxies/Node%20A/delay");

    expect(response.status).toBe(200);
    expect(delayResponseSchema.parse(await response.json())).toEqual({
      name: "Node A",
      delay: 87,
      url: "http://www.gstatic.com/generate_204",
      timeoutMs: 5000
    });
  });

  test("maps rule state changes to mihomo's indexed disable payload", async () => {
    const harness = createHarness();
    const response = await api(harness, "/api/rules", { method: "PATCH", body: { index: 0, disabled: true } });

    expect(response.status).toBe(204);
    expect(harness.calls[0]?.pathname).toBe("/rules/disable");
    expect(harness.calls[0]?.body).toBe(JSON.stringify({ "0": true }));
  });

  test("closes one encoded connection without closing all connections", async () => {
    const harness = createHarness();
    const response = await api(harness, `/api/connections/${encodeURIComponent("conn/1")}`, { method: "DELETE" });

    expect(response.status).toBe(204);
    expect(harness.calls[0]?.pathname).toBe(`/connections/${encodeURIComponent("conn/1")}`);
  });
});
