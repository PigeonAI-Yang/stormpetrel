const state = {
  mode: "rule",
  selected: "Node B",
  ruleDisabled: false
};

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function proxyNode(name: string, type: string, delay: number) {
  return {
    name,
    type,
    udp: true,
    alive: true,
    history: [{ time: "2026-12-27T00:00:00Z", delay }]
  };
}

async function route(request: Request): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/version") {
    return json({ meta: true, version: "1.19.0-mock" });
  }
  if (url.pathname === "/configs" && request.method === "GET") {
    return json({ mode: state.mode, "log-level": "info", "mixed-port": 7890, "allow-lan": false });
  }
  if (url.pathname === "/configs" && request.method === "PATCH") {
    const body = await request.json() as { mode?: string };
    if (body.mode !== undefined) {
      state.mode = body.mode;
    }
    return new Response(null, { status: 204 });
  }
  if (url.pathname === "/proxies" && request.method === "GET") {
    return json({
      proxies: {
        GLOBAL: {
          name: "GLOBAL",
          type: "Selector",
          udp: true,
          alive: true,
          history: [],
          now: state.selected,
          all: ["Node A", "Node B", "Node C"]
        },
        "Node A": { ...proxyNode("Node A", "Shadowsocks", 91), "provider-name": "provider-one" },
        "Node B": proxyNode("Node B", "VLESS", 43),
        "Node C": proxyNode("Node C", "Trojan", 128)
      }
    });
  }
  if (url.pathname.startsWith("/proxies/") && url.pathname.endsWith("/delay")) {
    return json({ delay: 87 });
  }
  if (url.pathname.startsWith("/proxies/") && request.method === "PUT") {
    const body = await request.json() as { name?: string };
    if (body.name !== undefined) {
      state.selected = body.name;
    }
    return new Response(null, { status: 204 });
  }
  if (url.pathname === "/rules" && request.method === "GET") {
    return json({
      rules: [
        { index: 0, type: "DOMAIN", payload: "example.com", proxy: "GLOBAL", size: -1, extra: { disabled: state.ruleDisabled, hitCount: 3 } },
        { index: 1, type: "GEOIP", payload: "CN", proxy: "DIRECT", size: 12000, extra: { disabled: false, hitCount: 19 } },
        { index: 2, type: "MATCH", payload: "", proxy: "GLOBAL", size: -1, extra: { disabled: false, hitCount: 44 } }
      ]
    });
  }
  if (url.pathname === "/rules/disable" && request.method === "PATCH") {
    const body = await request.json() as Record<string, boolean>;
    state.ruleDisabled = body["0"] === true;
    return new Response(null, { status: 204 });
  }
  if (url.pathname === "/connections" && request.method === "GET") {
    return json({
      downloadTotal: 204800,
      uploadTotal: 102400,
      memory: 409600,
      connections: [
        {
          id: "conn-1",
          metadata: { network: "tcp", type: "HTTP", sourceIP: "127.0.0.1", sourcePort: "5001", host: "example.com", destinationPort: "443", process: "browser.exe" },
          upload: 1000,
          download: 9000,
          start: "2026-12-27T01:00:00Z",
          chains: [state.selected, "GLOBAL"],
          providerChains: [],
          rule: "DOMAIN",
          rulePayload: "example.com"
        },
        {
          id: "conn-2",
          metadata: { network: "udp", type: "QUIC", sourceIP: "127.0.0.1", sourcePort: "5002", destinationIP: "203.0.113.1", destinationPort: "443", process: "sync.exe" },
          upload: 2000,
          download: 3000,
          start: "2026-12-27T01:01:00Z",
          chains: ["Node C", "GLOBAL"],
          providerChains: [],
          rule: "MATCH",
          rulePayload: ""
        }
      ]
    });
  }
  if ((url.pathname === "/connections" || url.pathname.startsWith("/connections/")) && request.method === "DELETE") {
    return new Response(null, { status: 204 });
  }
  return json({ message: "not found" }, 404);
}

const mockPort = Number.parseInt(process.env.MIHOMO_MOCK_PORT ?? "19090", 10);

Bun.serve({
  hostname: "127.0.0.1",
  port: mockPort,
  fetch: route
});

console.info(`mock mihomo listening at http://127.0.0.1:${mockPort}`);
