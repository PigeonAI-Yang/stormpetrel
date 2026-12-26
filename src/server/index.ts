import { serveStatic } from "@hono/bun";
import { createApp } from "./app";

const port = Number.parseInt(process.env.STORMPETREL_PORT ?? "8787", 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("STORMPETREL_PORT must be an integer from 1 to 65535");
}

const app = createApp();

app.use("/assets/*", serveStatic({ root: "./dist/web" }));

app.get("*", async (context) => {
  const file = Bun.file("dist/web/index.html");
  if (!(await file.exists())) {
    return context.text("Stormpetrel web build is missing. Run bun run build first.", 503);
  }
  return context.html(await file.text());
});

Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch: app.fetch
});

console.info(`stormpetrel listening at http://127.0.0.1:${port}`);
