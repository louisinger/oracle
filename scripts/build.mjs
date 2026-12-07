// Writes artifacts/ from contracts/: `pnpm build:contracts`.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compile } from "@arkade-os/compiler";
import { forTwoKeyOperator } from "../src/adapt.ts";
import { ARTIFACTS_DIR, ENTRIES, sources } from "./contracts.ts";

const files = sources();
mkdirSync(ARTIFACTS_DIR, { recursive: true });
for (const [entry, artifact] of ENTRIES) {
  const { artifact: compiled, diagnostics } = await compile({ entry, files });
  if (!compiled) throw new Error(diagnostics.map((d) => `${d.file}:${d.start?.line} ${d.message}`).join("\n"));
  writeFileSync(join(ARTIFACTS_DIR, artifact), `${JSON.stringify(forTwoKeyOperator(compiled), null, 2)}\n`);
  console.log("wrote", artifact);
}
