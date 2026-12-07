// The digest an Arkade script's checkSig verifies: BIP342's with emulator witnesses masked (emulator, pkg/arkade/sigvalidate.go).

import { EmulatorPacket, Extension } from "@arkade-os/sdk";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";

/** The parts of a `@scure/btc-signer` Transaction the digest reads. */
export interface SighashTx {
  readonly version: number;
  readonly lockTime: number;
  readonly inputsLength: number;
  readonly outputsLength: number;
  getInput(i: number): {
    txid?: Uint8Array;
    index?: number;
    sequence?: number;
    witnessUtxo?: { script: Uint8Array; amount: bigint };
    tapLeafScript?: [unknown, Uint8Array][];
  };
  getOutput(i: number): { script?: Uint8Array; amount?: bigint };
}

const FINAL = 0xffffffff;

const u32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
};
const u64 = (n: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
};
const compactSize = (n: number) =>
  n < 0xfd ? Uint8Array.of(n) : n <= 0xffff ? Uint8Array.of(0xfd, n & 0xff, n >> 8) : concatBytes(Uint8Array.of(0xfe), u32(n));
const varBytes = (b: Uint8Array) => concatBytes(compactSize(b.length), b);

function taggedHash(tag: string, ...parts: Uint8Array[]): Uint8Array {
  const t = sha256(new TextEncoder().encode(tag));
  return sha256(concatBytes(t, t, ...parts));
}

export function tapLeafHash(script: Uint8Array, version = 0xc0): Uint8Array {
  return taggedHash("TapLeaf", Uint8Array.of(version), varBytes(script));
}

function isWitnessStack(b: Uint8Array): boolean {
  let at = 0;
  const varint = () => {
    const first = b[at++];
    if (first === undefined || first < 0xfd) return first;
    const size = first === 0xfd ? 2 : first === 0xfe ? 4 : 8;
    let n = 0;
    for (let i = size - 1; i >= 0; i--) n = n * 256 + (b[at + i] ?? NaN);
    at += size;
    return Number.isNaN(n) ? undefined : n;
  };
  if (b.length === 0) return true;
  const count = varint();
  for (let i = 0; count !== undefined && i < count; i++) {
    const len = varint();
    if (len === undefined) return false;
    at += len;
  }
  return count !== undefined && at === b.length;
}

// The emulator hashes an extension it cannot parse unmasked, and so does this.
function masked(script: Uint8Array): Uint8Array {
  if (!Extension.isExtension(script)) return script;
  let ext: Extension;
  try {
    ext = Extension.fromBytes(script);
  } catch {
    return script;
  }
  const entries = ext.getEmulatorPacket()?.entries;
  if (!entries?.every((e) => isWitnessStack(e.witness ?? new Uint8Array(0)))) return script;
  const blank = EmulatorPacket.create(entries.map(({ vin, script }) => ({ vin, script, witness: new Uint8Array(0) })));
  return Extension.create(ext.getPackets().map((p) => (p.type() === EmulatorPacket.PACKET_TYPE ? blank : p))).serialize();
}

/** The SIGHASH_DEFAULT digest `checkSig` verifies in the Arkade script of input `index`. Sign it with BIP340. */
export function arkadeSighash(tx: SighashTx, index: number): Uint8Array {
  const inputs = Array.from({ length: tx.inputsLength }, (_, i) => {
    const { txid, index: vout, sequence = FINAL, witnessUtxo, tapLeafScript } = tx.getInput(i);
    if (!txid || vout === undefined || !witnessUtxo) throw new Error(`input ${i} lacks its outpoint or prevout`);
    return { txid, vout, sequence, ...witnessUtxo, leaf: tapLeafScript?.[0]?.[1] };
  });
  const outputs = Array.from({ length: tx.outputsLength }, (_, i) => {
    const { script, amount } = tx.getOutput(i);
    if (!script || amount === undefined) throw new Error(`output ${i} is incomplete`);
    return concatBytes(u64(amount), varBytes(masked(script)));
  });
  const leaf = inputs[index]?.leaf;
  if (!leaf) throw new Error(`input ${index} names no tapscript leaf`);

  return taggedHash(
    "ArkadeTapSighash",
    Uint8Array.of(0x00, 0x00),
    u32(tx.version),
    u32(tx.lockTime),
    sha256(concatBytes(...inputs.map((i) => concatBytes(i.txid.slice().reverse(), u32(i.vout))))),
    sha256(concatBytes(...inputs.map((i) => u64(i.amount)))),
    sha256(concatBytes(...inputs.map((i) => varBytes(i.script)))),
    sha256(concatBytes(...inputs.map((i) => u32(i.sequence)))),
    sha256(concatBytes(...outputs)),
    Uint8Array.of(0x02),
    u32(index),
    tapLeafHash(leaf.subarray(0, -1), leaf[leaf.length - 1]),
    Uint8Array.of(0x00),
    u32(FINAL),
  );
}
