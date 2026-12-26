function spawnProcess(args: readonly string[]): Bun.Subprocess {
  return Bun.spawn([...args], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    env: process.env
  });
}

const server = spawnProcess([process.execPath, "run", "src/server/index.ts"]);
const web = spawnProcess([process.execPath, "x", "vite", "--host", "127.0.0.1"]);

let stopping = false;
function stop(): void {
  if (stopping) {
    return;
  }
  stopping = true;
  server.kill();
  web.kill();
}

process.once("SIGINT", stop);
process.once("SIGTERM", stop);

console.info("mihomo-pilot dev servers: api http://127.0.0.1:8787, web http://127.0.0.1:5173");

const exitCode = await Promise.race([server.exited, web.exited]);
stop();
process.exitCode = exitCode;

export {};
