import { Transaction } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import { arkadeSighash, tapLeafHash } from "../../src/sighash";
import vectors from "./testdata/sighash.json";

const opts = { allowUnknownOutputs: true, allowUnknown: true };
const decode = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt), opts);

function withByte(tx: Transaction, find: string, offset = 0) {
  const copy = Transaction.fromPSBT(tx.toPSBT(), opts);
  const script = (tx.getOutput(1).script as Uint8Array).slice();
  const at = hex.encode(script).indexOf(find) / 2 + offset;
  script[at] ^= 1;
  copy.updateOutput(1, { script });
  return hex.encode(arkadeSighash(copy, 0));
}

describe("arkadeSighash", () => {
  const tx = decode(vectors.masked.psbt);

  it("is the digest the emulator's checkSig verifies", () => {
    expect(hex.encode(arkadeSighash(tx, 0))).toBe(vectors.masked.digest);
  });

  it("leaves the emulator packet's witnesses out, and nothing else", () => {
    const witness = "99".repeat(64);
    const emulatorScript = "51b3c4";
    const assetPacket = "ab".repeat(32);
    expect(withByte(tx, witness)).toBe(vectors.masked.digest);
    expect(withByte(tx, emulatorScript, 1)).not.toBe(vectors.masked.digest);
    expect(withByte(tx, assetPacket)).not.toBe(vectors.masked.digest);
  });

  it("hashes a witness the emulator cannot read as it is, as the emulator does", () => {
    expect(hex.encode(arkadeSighash(decode(vectors.malformedWitness.psbt), 0))).toBe(vectors.malformedWitness.digest);
  });

  it("needs the leaf the input spends", () => {
    expect(() => arkadeSighash(tx, 1)).toThrow("names no tapscript leaf");
  });
});

describe("tapLeafHash", () => {
  it("is BIP341's leaf hash of OP_TRUE", () => {
    expect(hex.encode(tapLeafHash(Uint8Array.of(0x51)))).toBe(
      "a85b2107f791b26a84e7586c28cec7cb61202ed3d01944d832500f363782d675",
    );
  });
});
