// Adapts arkadec 0.1.0 output to the two-key operator and to executord; import-free so build.mjs runs it.

interface Witness {
  name: string;
  type: string;
  encoding?: string;
  injected?: boolean;
}

/** A compiled contract, as arkadec writes it and `arkade.programFromArtifact` reads it. */
export interface Artifact {
  contractName: string;
  constructorInputs: { name: string; type: string }[];
  functions: {
    name: string;
    arkade?: { asm: string[] };
    leaves: { name: string; asm: string[]; witness?: Witness[] }[];
  }[];
  [field: string]: unknown;
}

/** A non-negative integer as a minimal script number. */
export function scriptNum(n: bigint): Uint8Array {
  const out: number[] = [];
  for (let v = n; v > 0n; v >>= 8n) out.push(Number(v & 0xffn));
  if (out.length && out[out.length - 1] & 0x80) out.push(0);
  return Uint8Array.from(out);
}

// executord reads decimal literals only up to 2^53 - 1.
function push(token: string): string {
  if (!/^\d+$/.test(token) || BigInt(token) <= BigInt(Number.MAX_SAFE_INTEGER)) return token;
  return `0x${Array.from(scriptNum(BigInt(token)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const injected = (name: string): Witness => ({ name, type: "signature", encoding: "schnorr-64", injected: true });

/** A copy of `artifact` for the two-key operator, with nothing executord refuses. */
export function forTwoKeyOperator<A extends Artifact>(artifact: A): A {
  const out = structuredClone(artifact);
  delete out.updatedAt;
  delete out.codeHash;
  let exits = false;
  for (const fn of out.functions) {
    if (fn.arkade) fn.arkade.asm = fn.arkade.asm.map(push);
    for (const leaf of fn.leaves) {
      const key = leaf.asm.length === 2 && leaf.asm[1] === "OP_CHECKSIG" && /^<OPERATOR_KEY:(.+)>$/.exec(leaf.asm[0]);
      if (key) {
        leaf.asm = ["<SERVER_KEY>", "OP_CHECKSIGVERIFY", `<EMULATOR_KEY:${key[1]}>`, "OP_CHECKSIG"];
        leaf.witness = [injected("serverSig"), injected("emulatorSig")];
      }
      if (leaf.asm.some((t) => t.includes("OPERATOR_KEY"))) {
        throw new Error(`leaf ${leaf.name}: an operator key in a place this adapter does not know`);
      }
      exits ||= leaf.asm.includes("<OPERATOR_EXIT_DELAY>");
      leaf.asm = leaf.asm.map((t) => (t === "<OPERATOR_EXIT_DELAY>" ? "<operatorExitDelay>" : t));
    }
  }
  if (exits) out.constructorInputs.push({ name: "operatorExitDelay", type: "int" });
  return out;
}
