import { z } from "zod";
import { HttpInputError } from "./errors";

declare const loopbackUrlBrand: unique symbol;
declare const mihomoSecretBrand: unique symbol;

export type LoopbackUrl = string & { readonly [loopbackUrlBrand]: "LoopbackUrl" };
export type MihomoSecret = string & { readonly [mihomoSecretBrand]: "MihomoSecret" };

export interface ControllerTarget {
  readonly baseUrl: LoopbackUrl;
  readonly secret?: MihomoSecret;
}

const targetInputSchema = z.object({
  baseUrl: z.string().trim().min(1).max(2048),
  secret: z.string().max(512).optional()
});

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.startsWith("127.") ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export function parseControllerTarget(input: unknown): ControllerTarget {
  const parsedInput = targetInputSchema.safeParse(input);
  if (!parsedInput.success) {
    throw new HttpInputError("controller target must include a baseUrl and may include a secret");
  }

  let url: URL;
  try {
    url = new URL(parsedInput.data.baseUrl);
  } catch {
    throw new HttpInputError("controller baseUrl must be a valid URL");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new HttpInputError("controller baseUrl must use http or https");
  }
  if (!isLoopbackHostname(url.hostname)) {
    throw new HttpInputError("controller baseUrl must resolve to a loopback host");
  }
  if (url.username !== "" || url.password !== "") {
    throw new HttpInputError("controller baseUrl must not contain credentials");
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new HttpInputError("controller baseUrl must be the controller root URL");
  }

  const baseUrl = url.origin as LoopbackUrl;
  const secretValue = parsedInput.data.secret;
  if (secretValue !== undefined && /[\r\n]/.test(secretValue)) {
    throw new HttpInputError("controller secret must not contain line breaks");
  }

  if (secretValue === undefined || secretValue === "") {
    return { baseUrl };
  }
  return { baseUrl, secret: secretValue as MihomoSecret };
}

export interface TargetHeaders {
  get(name: string): string | null;
}

export function targetFromHeaders(headers: TargetHeaders, defaults: { baseUrl: string; secret?: string }): ControllerTarget {
  const input: { baseUrl: string; secret?: string } = {
    baseUrl: headers.get("x-mihomo-url") ?? defaults.baseUrl
  };
  const secret = headers.get("x-mihomo-secret") ?? defaults.secret;
  if (secret !== undefined && secret !== "") {
    input.secret = secret;
  }
  return parseControllerTarget(input);
}
