// An operator's actions on any oracle: create it, and move it to other rules with its admin key.

import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { type Oracle, isAlreadySpent } from "./oracle.js";
import { arkadeSighash } from "./sighash.js";

/** What `deploy` needs of a wallet; an `@arkade-os/sdk` Wallet has it. */
export interface Deployer {
  assetManager: { issue(params: { amount: bigint }): Promise<{ assetId: string }> };
  send(params: { address: string; amount: number; assets: { assetId: string; amount: bigint }[] }): Promise<string>;
}

/**
 * Issues `lanes` units of an asset with no control asset and locks each in an output of
 * `oracleFor(assetId)` holding `sats`, which pay its renewals. Each lane serves one transaction at a
 * time. A failure after the issuance names the asset, whose units are left in the wallet.
 */
export async function deploy<O extends Oracle>(
  wallet: Deployer,
  oracleFor: (assetId: string) => O,
  { lanes = 3, sats = 10_000 }: { lanes?: number; sats?: number } = {},
): Promise<O> {
  const { assetId } = await wallet.assetManager.issue({ amount: BigInt(lanes) });
  const oracle = oracleFor(assetId);
  try {
    for (let lane = 0; lane < lanes; lane++) {
      await wallet.send({ address: oracle.address, amount: sats, assets: [{ assetId, amount: 1n }] });
    }
  } catch (e) {
    throw new Error(`issued ${assetId} but could not lock it: ${e instanceof Error ? e.message : e}`, { cause: e });
  }
  return oracle;
}

/**
 * Moves every output of `from` to `to`, an oracle of the same asset, through `from`'s `fn(adminSig)`
 * function. Outputs keep their sats and identity unit, so consumers are unaffected. Consumers may spend
 * an output meanwhile, which puts it back at the old address: it is moved on the next of up to
 * `rounds` passes.
 */
export async function migrate(
  from: Oracle,
  to: Oracle,
  adminSecret: Uint8Array,
  { fn = "migrate", rounds = 10 }: { fn?: string; rounds?: number } = {},
): Promise<string[]> {
  if (from.adminPk !== undefined && hex.encode(schnorr.getPublicKey(adminSecret)) !== from.adminPk) {
    throw new Error("the admin key is not the one this oracle names");
  }
  if (from.assetId !== to.assetId) throw new Error("an oracle moves to an oracle of the same asset");
  if (from.address === to.address) throw new Error("the oracle already has these rules");
  const unlock = from.contract.unlock[fn];
  if (!unlock) throw new Error(`the oracle's contract has no ${fn} function`);

  const txids: string[] = [];
  for (let round = 0; round <= rounds; round++) {
    const outputs = await from.outputs();
    if (!outputs.length) return txids;
    if (round === rounds) break;
    for (const { txid, vout, value, script } of outputs) {
      const move = (adminSig: Uint8Array) =>
        from.conn.client
          .transaction()
          .from({ txid, vout, value, script }, unlock({ arkadeScript: [adminSig] }))
          .to(to.contract.pkScript, BigInt(value))
          .withAsset({ assetId: from.assetId, inputs: [{ vin: 0, amount: 1 }], outputs: [{ vout: 0, amount: 1 }] });
      try {
        const { arkTx } = await move(new Uint8Array(64)).build();
        const sent = await move(schnorr.sign(arkadeSighash(arkTx, 0), adminSecret)).send();
        txids.push(sent.txid);
      } catch (e) {
        if (!isAlreadySpent(e)) throw e;
      }
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  throw new Error(`outputs are still at ${from.address} after ${rounds} passes: run it again`);
}
