import { serveStatic } from "@hono/bun";
import path from "node:path";
import { createApp } from "./app";
import { defaultControlPlaneTokenPath, loadOrCreateControlToken } from "./control-plane-token";
import { defaultPilotStorePath } from "./pilot-store";
import { PilotRuntimeService } from "./runtime";

const port = Number.parseInt(process.env.STORMPETREL_PORT ?? "8787", 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("STORMPETREL_PORT must be an integer from 1 to 65535");
}

const pilotStorePath = process.env.STORMPETREL_PILOT_STORE ?? defaultPilotStorePath();
const pilotConfigPath = process.env.STORMPETREL_PILOT_CONFIG;
const runtimeService = new PilotRuntimeService({ pilotStorePath });
const controlToken = loadOrCreateControlToken(defaultControlPlaneTokenPath(pilotStorePath));
const app = createApp({
  runtimeService,
  pilotStorePath,
  controlToken,
  ...(pilotConfigPath === undefined ? {} : { pilotConfigPath })
});
const webRoot = process.env.STORMPETREL_WEB_ROOT ?? "dist/web";

app.use("/assets/*", serveStatic({ root: webRoot }));

app.get("*", async (context) => {
  const file = Bun.file(path.join(webRoot, "index.html"));
  if (!(await file.exists())) {
    return context.text("Stormpetrel web build is missing. Run bun run build first.", 503);
  }
  return context.html(await file.text());
});

try {
  await runtimeService.restoreManagedMode();
} catch (error) {
  console.error("managed kernel startup failed", error);
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch: app.fetch
});

let shutdownStarted = false;
async function shutdown(signal: string): Promise<void> {
  if (shutdownStarted) {
    return;
  }
  shutdownStarted = true;
  console.info(`stormpetrel shutting down after ${signal}`);
  try {
    await runtimeService.shutdown();
  } catch (error) {
    console.error("managed runtime cleanup failed", error);
  }
  await server.stop(true);
  process.exit(0);
}

process.once("SIGINT", () => {
  void shutdown("SIGINT");
});
process.once("SIGTERM", () => {
  void shutdown("SIGTERM");
});

console.info(`stormpetrel listening at http://127.0.0.1:${port}`);
