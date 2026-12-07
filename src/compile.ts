// `@louisinger/dia-oracle/compile`: compiles a contract that reads the oracle. Needs @arkade-os/compiler 0.1.0.

import { compile } from "@arkade-os/compiler";
import type { arkade } from "@arkade-os/sdk";
import library from "../contracts/dia_btc_usd_cents.ark?raw";
import { type Artifact, forTwoKeyOperator } from "./adapt.js";

/** The library a contract imports to read DIA's price: `import "dia_btc_usd_cents.ark";`. */
export const DIA_LIBRARY: Readonly<Record<string, string>> = { "dia_btc_usd_cents.ark": library };

export class CompileError extends Error {}

/** Compiles `files[entry]` for the operator as it runs today. `DIA_LIBRARY` is importable; add other oracles' libraries to `files`. */
export async function compileContract({ entry, files }: { entry: string; files: Record<string, string> }): Promise<arkade.ContractArtifact> {
  const { artifact, diagnostics } = await compile({ entry, files: { ...DIA_LIBRARY, ...files } });
  if (!artifact) {
    const errors = diagnostics.filter((d) => d.severity === "error");
    throw new CompileError(errors.map((d) => `${d.file}:${d.start?.line} ${d.message}`).join("\n"));
  }
  return forTwoKeyOperator(artifact as unknown as Artifact) as unknown as arkade.ContractArtifact;
}
