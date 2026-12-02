// Generate OWNER_KEY, API_KEY and STORAGE_KEY (replaces upstream `dots-bridge init`).
// Usage: node scripts/gen-secrets.mjs            -> print the values
//        node scripts/gen-secrets.mjs --dev-vars  -> also write .dev.vars for `wrangler dev`
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";

const token = (n) => randomBytes(n).toString("base64url");
const values = {
  OWNER_KEY: token(32),
  API_KEY: token(32),
  STORAGE_KEY: randomBytes(32).toString("base64"),
};

for (const [k, v] of Object.entries(values)) console.log(`${k}=${v}`);

console.log("\nStore them as Worker secrets (keep STORAGE_KEY for as long as you keep the data):");
for (const k of Object.keys(values)) console.log(`  npx wrangler secret put ${k}`);

if (process.argv.includes("--dev-vars")) {
  if (existsSync(".dev.vars")) {
    console.error("\n.dev.vars already exists; not overwriting.");
    process.exit(1);
  }
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v}`);
  lines.push("REDIRECT_URI=http://127.0.0.1:9999/callback", "DEV_ALLOW_INSECURE_CALLBACKS=true");
  writeFileSync(".dev.vars", lines.join("\n") + "\n", { mode: 0o600 });
  console.log("\nWrote .dev.vars for local development.");
}
