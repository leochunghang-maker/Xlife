// Starts a production preview for the existing e2e suites, then stops it.
// Does not read a developer .env or inject cloud/AI secrets.
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const port = 4173;
const url = `http://127.0.0.1:${port}/`;
const env = { ...process.env, VITE_ENABLE_CLOUD: "false", VITE_ENABLE_AI_NUTRITION: "false" };
const server = spawn(process.execPath, [
  "node_modules/vite/bin/vite.js",
  "preview",
  "--host",
  "127.0.0.1",
  "--port",
  String(port),
  "--strictPort",
], { env, stdio: ["ignore", "pipe", "pipe"] });
let output = "";
server.stdout.on("data", (chunk) => { output += chunk; });
server.stderr.on("data", (chunk) => { output += chunk; });
const exited = new Promise((resolve) => server.on("exit", resolve));

try {
  let ready = false;
  for (let i = 0; i < 100; i += 1) {
    if (server.exitCode !== null) throw new Error(`Preview server exited: ${output}`);
    try { ready = (await fetch(url)).ok; } catch { /* starting */ }
    if (ready) break;
    await delay(100);
  }
  if (!ready) throw new Error(`Preview server did not become ready: ${output}`);
  const child = spawn("npm", ["run", "test:e2e"], { env, stdio: "inherit" });
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", resolve);
  });
  if (code !== 0) throw new Error(`test:e2e exited ${code}`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  server.kill("SIGTERM");
  await exited;
}
