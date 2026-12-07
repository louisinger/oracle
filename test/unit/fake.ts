import { arkade } from "@arkade-os/sdk";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import type { DiaParams } from "../../src/dia-oracle";
import type { Connection } from "../../src/oracle";

const key = (b: number) => schnorr.getPublicKey(new Uint8Array(32).fill(b));

export const ADMIN_SECRET = new Uint8Array(32).fill(5);

export const signerKey = (b: number) => `10${hex.encode(secp256k1.getPublicKey(new Uint8Array(32).fill(b), true))}`;

export const PARAMS: DiaParams = {
  assetId: `${"11".repeat(32)}0000`,
  oraclePk: signerKey(4),
  adminPk: hex.encode(schnorr.getPublicKey(ADMIN_SECRET)),
};

/** An operator and emulator that exist only as keys, with an indexer that lists nothing. */
export const conn = {
  client: {
    contract: (program: ReturnType<typeof arkade.programFromArtifact>, args: Record<string, unknown>) => {
      const script = new arkade.ArkadeProgramScript(program, { ...args, server: key(1) } as never, {
        serverKey: key(1),
        emulatorKey: key(2),
      });
      const unlock = Object.fromEntries(Object.keys(program.functions).map((name) => [name, () => ({})]));
      return { pkScript: script.pkScript, address: `tark1${hex.encode(script.pkScript).slice(4, 24)}`, unlock };
    },
  },
  indexer: { getVtxos: async () => ({ vtxos: [] }) },
  exitDelay: 4194308n,
} as unknown as Connection;
