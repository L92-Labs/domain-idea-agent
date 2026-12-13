import { spawn } from "node:child_process";
import process from "node:process";
import console from "node:console";

// Local D1/KV/DO state; pin the canonical account for Workers AI only.
const env = {
  ...process.env,
  CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID ?? "5d31bf258cf5c8d334f684feb7797e97",
};
const children = ["dev:api", "dev:web"].map((script) =>
  spawn("pnpm", ["run", script], { stdio: "inherit", env }),
);
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill("SIGTERM");
}
process.once("SIGINT", () => stop(0));
process.once("SIGTERM", () => stop(0));
for (const child of children) {
  child.once("error", (error) => {
    console.error(error.message);
    stop(1);
  });
  child.once("exit", (code) => stop(code ?? 1));
}
