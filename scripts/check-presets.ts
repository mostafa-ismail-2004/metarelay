/**
 * Checks every catalog preset against the real vendor servers without signing in:
 *   OAuth presets: discovery, dynamic client registration with MetaRelay's real redirect
 *                  URL, then loads the sign-in page to confirm the client is accepted.
 *   Token presets: connects with an invalid token and confirms the server responds the way
 *                  the preset says (rejects at connect, or lists tools and checks on use).
 *                  Set METARELAY_CHECK_TOKEN_<ID>=... to connect with a real token instead.
 *
 * Usage: npm run check:presets -- [--only id,id] [--discovery-only] [--no-docs] [--json]
 */
import path from "node:path";
import { parseArgs } from "node:util";
import { resolveConfig } from "../mcp/config.js";
import { formatPresetCheckTable, runPresetChecks } from "../mcp/preset-check.js";
import { KNOWN_MCP_PRESETS } from "../mcp/presets.js";

const { values } = parseArgs({
  options: {
    only: { type: "string" },
    "discovery-only": { type: "boolean", default: false },
    "no-docs": { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    concurrency: { type: "string", default: "6" },
    timeout: { type: "string", default: "20000" },
  },
});

const only = values.only?.split(",").map((s) => s.trim()).filter(Boolean);
const unknown = only?.filter((id) => !KNOWN_MCP_PRESETS.some((p) => p.id === id)) ?? [];
if (unknown.length > 0) {
  console.error(`Unknown preset id(s): ${unknown.join(", ")}`);
  process.exit(2);
}
const presets = only ? KNOWN_MCP_PRESETS.filter((p) => only.includes(p.id)) : KNOWN_MCP_PRESETS;

const tokens: Record<string, string> = {};
for (const preset of presets) {
  const value = process.env[`METARELAY_CHECK_TOKEN_${preset.id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`];
  if (value) tokens[preset.id] = value;
}

const config = resolveConfig();
const redirect = new URL(config.baseUrl);
const oauthDir = path.join(config.stateDir, "preset-checks", `${redirect.hostname}_${redirect.port}`);

if (!values.json) {
  console.error(
    `Checking ${presets.length} presets (redirect ${config.baseUrl}, registrations cached in ${oauthDir})...`,
  );
}
let done = 0;
const results = await runPresetChecks(presets, {
  redirectBaseUrl: config.baseUrl,
  oauthDir,
  discoveryOnly: values["discovery-only"],
  checkDocs: !values["no-docs"],
  tokens,
  concurrency: Number(values.concurrency),
  timeoutMs: Number(values.timeout),
  fetch,
  onResult: (r) => {
    done += 1;
    if (!values.json) process.stderr.write(`  [${done}/${presets.length}] ${r.id}: ${r.status}\n`);
  },
});

console.log(values.json ? JSON.stringify({ results }, null, 2) : `\n${formatPresetCheckTable(results)}`);
process.exitCode = results.some((r) => r.status === "fail") ? 1 : 0;
