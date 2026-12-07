// The Arkade sources of contracts/, and the artifact each entry compiles to.

import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const CONTRACTS_DIR = fileURLToPath(new URL("../contracts", import.meta.url));
export const ARTIFACTS_DIR = fileURLToPath(new URL("../artifacts", import.meta.url));

export const ENTRIES: [entry: string, artifact: string][] = [
  ["dia_btc_usd_oracle.ark", "dia_btc_usd_oracle.json"],
  ["test/price_gate.ark", "price_gate.json"],
];

export function sources(dir = CONTRACTS_DIR): Record<string, string> {
  const files: Record<string, string> = {};
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) Object.assign(files, sources(path));
    else if (e.name.endsWith(".ark")) files[relative(CONTRACTS_DIR, path)] = readFileSync(path, "utf8");
  }
  return files;
}
