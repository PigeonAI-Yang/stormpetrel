import { describe, expect, test } from "bun:test";
import { importClashProfile } from "../src/core/import-clash";

const chainedFixture = `
mixed-port: 7897
secret: fixture-controller-secret
dns:
  enable: true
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
proxy-groups:
  - name: 选择
    type: select
    proxies: [直连机器]
rules:
  - MATCH,选择
`;

describe("Clash profile import mapping", () => {
  test("maps ordinary proxies into pilot nodes without dropping server-side fields", () => {
    const result = importClashProfile(chainedFixture);

    expect(result.config.nodes).toHaveLength(3);
    const direct = result.config.nodes.find((node) => node.name === "直连机器");
    expect(direct).toMatchObject({
      type: "ss",
      server: "direct.example.test",
      port: 1443,
      role: "direct",
      enabled: true
    });
    expect(direct?.rawConfig).toMatchObject({
      cipher: "aes-128-gcm",
      password: "fixture-node-password"
    });
    expect(direct?.rawConfig).not.toHaveProperty("server");
    expect(result.config.baseConfig).toMatchObject({
      "mixed-port": 7897,
      secret: "fixture-controller-secret",
      dns: { enable: true }
    });
    expect(result.config.baseConfig).not.toHaveProperty("proxies");
    expect(result.config.baseConfig).not.toHaveProperty("proxy-groups");
    expect(result.config.baseConfig).not.toHaveProperty("rules");
    expect(result.config.aiLock).toMatchObject({ enabled: false, targetId: direct?.id });
    expect(result.unsupported).toEqual([]);
  });

  test("maps existing dialer-proxy topology into a pilot chain with relay and landing roles", () => {
    const result = importClashProfile(chainedFixture);

    const relay = result.config.nodes.find((node) => node.name === "中转机器");
    const landing = result.config.nodes.find((node) => node.name === "落地机器");
    expect(relay?.role).toBe("relay");
    expect(landing?.role).toBe("landing");
    expect(landing?.rawConfig).not.toHaveProperty("dialer-proxy");
    expect(result.config.chains).toHaveLength(1);
    expect(result.config.chains[0]).toMatchObject({
      name: "落地机器（原链路）",
      relayNodeId: relay?.id,
      landingNodeId: landing?.id,
      enabled: true
    });
    expect(result.config.chains[0]?.id).toMatch(/^chain-[0-9a-f]{8}/);
  });

  test("reports malformed, duplicate, non-machine, broken-chain, and provider entries instead of dropping them silently", () => {
    const result = importClashProfile(`
proxies:
  - name: 可用机器
    type: ss
    server: valid.example.test
    port: 443
    password: fixture-valid-password
  - name: 缺服务器
    type: ss
    port: 443
  - name: 可用机器
    type: ss
    server: duplicate.example.test
    port: 443
  - name: 断链机器
    type: ss
    server: broken.example.test
    port: 443
    dialer-proxy: 不存在的中转
  - name: 内置目标
    type: direct
    server: builtin.example.test
    port: 1
  - 不是对象
proxy-providers:
  fixture-provider:
    type: http
`);

    expect(result.config.nodes.map((node) => node.name)).toEqual(["可用机器", "断链机器"]);
    expect(result.config.chains).toEqual([]);
    expect(result.unsupported).toHaveLength(6);
    expect(result.unsupported.map((entry) => entry.reason).join("\n")).toContain("服务器");
    expect(result.unsupported.map((entry) => entry.reason).join("\n")).toContain("名称重复");
    expect(result.unsupported.map((entry) => entry.reason).join("\n")).toContain("中转机器不存在");
    expect(result.unsupported.map((entry) => entry.reason).join("\n")).toContain("不是可导入的机器");
    expect(result.unsupported.map((entry) => entry.reason).join("\n")).toContain("订阅形式");
    expect(JSON.stringify(result.unsupported)).not.toContain("fixture-valid-password");
  });

  test("keeps the representable two-hop leg and explicitly reports the leg the model cannot represent", () => {
    const result = importClashProfile(`
proxies:
  - name: 最外落地
    type: ss
    server: outer.example.test
    port: 443
    dialer-proxy: 中间机器
  - name: 中间机器
    type: ss
    server: middle.example.test
    port: 443
    dialer-proxy: 最里中转
  - name: 最里中转
    type: ss
    server: inner.example.test
    port: 443
`);

    expect(result.config.chains).toHaveLength(1);
    expect(result.config.chains[0]?.name).toBe("中间机器（原链路）");
    expect(result.config.nodes.find((node) => node.name === "中间机器")?.role).toBe("landing");
    expect(result.config.nodes.find((node) => node.name === "最里中转")?.role).toBe("relay");
    expect(result.unsupported).toHaveLength(1);
    expect(result.unsupported[0]?.reason).toContain("超过两跳");
  });
});
