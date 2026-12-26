import { describe, expect, test } from "bun:test";
import { MihomoClient, type FetchLike } from "../src/server/mihomo";
import { parseControllerTarget } from "../src/server/target";

describe("mihomo config reload client", () => {
  test("puts the config path to /configs with force=true by default", async () => {
    const calls: { url: URL; method: string; body: string | null }[] = [];
    const fetcher: FetchLike = async (input, init) => {
      await Promise.resolve();
      const rawUrl = input instanceof URL ? input.toString() : input instanceof Request ? input.url : input;
      calls.push({
        url: new URL(rawUrl),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : null
      });
      return new Response(null, { status: 204 });
    };
    const client = new MihomoClient(parseControllerTarget({ baseUrl: "http://127.0.0.1:9090" }), { fetcher });

    await client.reloadConfig("C:\\mihomo\\config.yaml");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.pathname).toBe("/configs");
    expect(calls[0]?.url.searchParams.get("force")).toBe("true");
    expect(calls[0]?.method).toBe("PUT");
    expect(calls[0]?.body).toBe(JSON.stringify({ path: "C:\\mihomo\\config.yaml" }));
  });

  test("serializes force=false explicitly when requested", async () => {
    const seen: string[] = [];
    const fetcher: FetchLike = async (input) => {
      await Promise.resolve();
      const rawUrl = input instanceof URL ? input.toString() : input instanceof Request ? input.url : input;
      seen.push(new URL(rawUrl).searchParams.get("force") ?? "");
      return new Response(null, { status: 204 });
    };
    const client = new MihomoClient(parseControllerTarget({ baseUrl: "http://127.0.0.1:9090" }), { fetcher });

    await client.reloadConfig("/tmp/config.yaml", false);

    expect(seen).toEqual(["false"]);
  });
});
