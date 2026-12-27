import { describe, expect, test } from "bun:test";
import { exitIpProbeGroupName } from "../src/core/compiler";
import {
  createMixedPortExitIpFetcher,
  probeNodes,
  type DelayProbeClient,
  type ExitIpProbeController
} from "../src/server/probe";

function fixedNow(): Date {
  return new Date("2026-12-27T03:00:00Z");
}

describe("node probe service", () => {
  test("maps successful delay and exit IP data into the shared probe contract", async () => {
    const calls: [string, string, number][] = [];
    const client: DelayProbeClient = {
      testDelay: async (name, testUrl, timeoutMs) => {
        await Promise.resolve();
        calls.push([name, testUrl, timeoutMs]);
        return 73;
      }
    };

    const results = await probeNodes(client, ["Node A"], {
      testUrl: "https://example.com/generate_204",
      timeoutMs: 1200,
      now: fixedNow,
      exitIpFetcher: async (name) => {
        await Promise.resolve();
        expect(name).toBe("Node A");
        return { ip: "203.0.113.8", country: "JP" };
      }
    });

    expect(calls).toEqual([["Node A", "https://example.com/generate_204", 1200]]);
    expect(results).toEqual([{
      name: "Node A",
      alive: true,
      delayMs: 73,
      exitIp: "203.0.113.8",
      exitCountry: "JP",
      checkedAt: "2026-12-27T03:00:00.000Z",
      error: null
    }]);
  });

  test("marks delay failures dead and does not attempt exit IP resolution", async () => {
    let exitAttempts = 0;
    const client: DelayProbeClient = {
      testDelay: async () => {
        await Promise.resolve();
        throw new Error("upstream timeout");
      }
    };

    const results = await probeNodes(client, ["Node Dead"], {
      now: fixedNow,
      exitIpFetcher: async () => {
        exitAttempts += 1;
        await Promise.resolve();
        return { ip: "198.51.100.2", country: "US" };
      }
    });

    expect(exitAttempts).toBe(0);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      name: "Node Dead",
      alive: false,
      delayMs: null,
      exitIp: null,
      exitCountry: null,
      error: "upstream timeout"
    });
  });

  test("turns exit IP lookup failures into null fields without changing liveness", async () => {
    const client: DelayProbeClient = {
      testDelay: async () => {
        await Promise.resolve();
        return 44;
      }
    };

    const results = await probeNodes(client, ["Node A"], {
      now: fixedNow,
      exitIpFetcher: async () => {
        await Promise.resolve();
        throw new Error("geoip unavailable");
      }
    });

    expect(results[0]).toMatchObject({
      alive: true,
      delayMs: 44,
      exitIp: null,
      exitCountry: null,
      error: null
    });
  });

  test("deduplicates names, preserves result order, and caps concurrency", async () => {
    const resolvers = new Map<string, (delay: number) => void>();
    let started = 0;
    let completed = 0;
    let maxInFlight = 0;
    const client: DelayProbeClient = {
      testDelay: (name) => new Promise<number>((resolve) => {
        started += 1;
        maxInFlight = Math.max(maxInFlight, started - completed);
        resolvers.set(name, (delay) => {
          completed += 1;
          resolve(delay);
        });
      })
    };

    const probing = probeNodes(client, ["A", "B", "A", "C"], {
      concurrency: 2,
      now: fixedNow,
      exitIpFetcher: async () => {
        await Promise.resolve();
        return null;
      }
    });

    expect([...resolvers.keys()]).toEqual(["A", "B"]);
    resolvers.get("A")?.(10);
    resolvers.get("B")?.(20);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect([...resolvers.keys()]).toEqual(["A", "B", "C"]);
    resolvers.get("C")?.(30);

    const results = await probing;
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(results.map((result) => [result.name, result.delayMs])).toEqual([
      ["A", 10],
      ["B", 20],
      ["C", 30]
    ]);
  });

  test("mixed-port exit probe selects the internal probe group, uses the managed port, and restores selection", async () => {
    const selections: [string, string][] = [];
    const controller: ExitIpProbeController = {
      configs: async () => {
        await Promise.resolve();
        return { "mixed-port": 17897 };
      },
      proxies: async () => {
        await Promise.resolve();
        return [{ name: exitIpProbeGroupName, now: "Node A" }];
      },
      selectProxy: async (groupName, proxyName) => {
        await Promise.resolve();
        selections.push([groupName, proxyName]);
      }
    };
    const queries: { host?: string; port?: number }[] = [];
    const fetcher = createMixedPortExitIpFetcher(controller, {
      query: async (options) => {
        await Promise.resolve();
        queries.push({ host: options.proxyHost, port: options.proxyPort });
        return { ip: "203.0.113.8", country: "JP" };
      }
    });

    const exitInfo = await fetcher("Node B");
    expect(exitInfo).toEqual({ ip: "203.0.113.8", country: "JP" });
    expect(queries).toEqual([{ host: "127.0.0.1", port: 17897 }]);
    expect(selections).toEqual([
      [exitIpProbeGroupName, "Node B"],
      [exitIpProbeGroupName, "Node A"]
    ]);
  });

  test("mixed-port exit probe serializes concurrent node queries and returns null without a mixed port", async () => {
    let activeQueries = 0;
    let maxActiveQueries = 0;
    const selections: string[] = [];
    const controller: ExitIpProbeController = {
      configs: async () => {
        await Promise.resolve();
        return { "mixed-port": 17897 };
      },
      proxies: async () => {
        await Promise.resolve();
        return [{ name: exitIpProbeGroupName, now: "Node A" }];
      },
      selectProxy: async (_groupName, proxyName) => {
        await Promise.resolve();
        selections.push(proxyName);
      }
    };
    const fetcher = createMixedPortExitIpFetcher(controller, {
      query: async () => {
        activeQueries += 1;
        maxActiveQueries = Math.max(maxActiveQueries, activeQueries);
        await new Promise((resolve) => setTimeout(resolve, 2));
        activeQueries -= 1;
        return { ip: "198.51.100.2", country: "US" };
      }
    });

    await Promise.all([fetcher("Node B"), fetcher("Node C")]);
    expect(maxActiveQueries).toBe(1);
    expect(selections).toEqual(["Node B", "Node A", "Node C", "Node A"]);

    const offlineController: ExitIpProbeController = {
      ...controller,
      configs: async () => {
        await Promise.resolve();
        return { "mixed-port": null };
      }
    };
    selections.length = 0;
    const offlineExitInfo = await createMixedPortExitIpFetcher(offlineController)("Node B");
    expect(offlineExitInfo).toBeNull();
    expect(selections).toEqual([]);
  });
});
