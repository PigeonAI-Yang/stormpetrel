import { describe, expect, test } from "bun:test";
import { probeNodes, type DelayProbeClient } from "../src/server/probe";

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
});
