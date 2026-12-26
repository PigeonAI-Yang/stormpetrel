import { describe, expect, test } from "bun:test";
import { parseControllerTarget } from "../src/server/target";
import { HttpInputError } from "../src/server/errors";

describe("controller target boundary", () => {
  test("accepts a loopback controller root and preserves the secret only as a branded value", () => {
    const target = parseControllerTarget({ baseUrl: "http://127.0.0.1:9090/", secret: "local-secret" });

    expect(String(target.baseUrl)).toBe("http://127.0.0.1:9090");
    expect(String(target.secret)).toBe("local-secret");
  });

  test.each([
    { baseUrl: "http://192.168.1.10:9090" },
    { baseUrl: "http://example.com:9090" },
    { baseUrl: "http://user:pass@127.0.0.1:9090" },
    { baseUrl: "http://127.0.0.1:9090/nested" },
    { baseUrl: "ftp://127.0.0.1:9090" },
    { baseUrl: "http://127.0.0.1:9090", secret: "bad\nsecret" }
  ])("rejects unsafe controller target %#", (input) => {
    expect(() => parseControllerTarget(input)).toThrow(HttpInputError);
  });
});
