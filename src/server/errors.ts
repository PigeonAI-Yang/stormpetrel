export class HttpInputError extends Error {
  public readonly status = 400;

  public constructor(message: string) {
    super(message);
    this.name = "HttpInputError";
  }
}

export class UpstreamError extends Error {
  public readonly upstreamStatus: number | undefined;

  public constructor(message: string, upstreamStatus?: number) {
    super(message);
    this.name = "UpstreamError";
    this.upstreamStatus = upstreamStatus;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}
