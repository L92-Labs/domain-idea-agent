import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// Deploys the Next.js app to a Cloudflare Worker. Build step (M2+):
//   pnpm --filter @domain-idea-agent/web run deploy
export default defineCloudflareConfig();
