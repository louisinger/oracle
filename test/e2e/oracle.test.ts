// End-to-end, on executor's `make regtest-up` stack; the `arkd` container's wallet is the faucet.

import { execSync } from "node:child_process";
import {
  EsploraProvider,
  InMemoryContractRepository,
  InMemoryWalletRepository,
  RestIndexerProvider,
  RestOperatorProvider,
  SingleKey,
  Wallet,
  arkade,
} from "@arkade-os/sdk";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { beforeAll, describe, expect, it } from "vitest";
import gateArtifact from "../../artifacts/price_gate.json";
import { DIA_KEY, diaRpc, localFeed, trustedUpdate } from "../../src/dia";
import { deploy, migrate } from "../../src/admin";
import { DiaOracle, type DiaParams, RENEW_TEMPLATE } from "../../src/dia-oracle";
import { type Connection, connect, spend } from "../../src/oracle";

const ARK_URL = "http://localhost:7070";
const EMULATOR_URL = "http://localhost:7073";
const EXPLORER_URL = "http://localhost:3000";
const EXECUTOR_URL = "http://localhost:7080";
const EXECUTOR_ADMIN_URL = "http://localhost:7081";

const sh = (cmd: string) => execSync(cmd, { encoding: "utf8", timeout: 90_000, stdio: "pipe" }).trim();
const pay = (address: string, sats: number) =>
  sh(`docker exec arkd ark send --to ${address} --amount ${sats} --password secret`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function eventually<T>(action: () => Promise<T>, seconds = 30): Promise<T> {
  for (let left = seconds; ; left--) {
    try {
      return await action();
    } catch (e) {
      if (left <= 0) throw e;
      await sleep(1000);
    }
  }
}

let conn: Connection;
let wallet: Wallet;
const adminSecret = schnorr.utils.randomSecretKey();
const admin = hex.encode(schnorr.getPublicKey(adminSecret));

let gatesOpened = 0n;

async function gate(oracle: DiaOracle, minPrice: bigint, sats = 5_000) {
  gatesOpened += 1n;
  const contract = conn.client.contract(
    arkade.programFromArtifact(gateArtifact as arkade.ContractArtifact),
    { ...oracle.argument(), minPrice: minPrice - gatesOpened },
  );
  pay(contract.address, sats);
  const coin = await eventually(async () => {
    const { vtxos } = await conn.indexer.getVtxos({ scripts: [hex.encode(contract.pkScript)] });
    const unspent = vtxos.find((v) => !v.isSpent);
    if (!unspent) throw new Error("the gate is not funded yet");
    return { txid: unspent.txid, vout: unspent.vout, value: unspent.value, script: unspent.script };
  });
  return { contract, coin };
}

async function open(oracle: DiaOracle, g: Awaited<ReturnType<typeof gate>>, to: Uint8Array) {
  const { txid, quotes } = await spend(
    [oracle],
    () => conn.client.transaction().from(g.coin, g.contract.unlock.open()),
    (tx) => tx.to(to, BigInt(g.coin.value)),
  );
  return { txid, update: quotes[0] };
}

beforeAll(async () => {
  sh("docker exec arkd ark init --password secret --server-url localhost:7070 --explorer http://chopsticks:3000 || true");
  const note = sh("docker exec arkd arkd note --amount 1000000").split("\n").pop() as string;
  sh(`docker exec arkd ark redeem-notes -n ${note} --password secret`);
  conn = await connect({ arkUrl: ARK_URL, emulatorUrl: EMULATOR_URL });
  wallet = await Wallet.create({
    identity: SingleKey.fromRandomBytes(),
    operatorProvider: new RestOperatorProvider(ARK_URL),
    indexerProvider: new RestIndexerProvider(ARK_URL),
    onchainProvider: new EsploraProvider(EXPLORER_URL),
    storage: {
      walletRepository: new InMemoryWalletRepository(),
      contractRepository: new InMemoryContractRepository(),
    },
    settlement: false,
  });
  pay(await wallet.getAddress(), 200_000);
  await eventually(async () => {
    const balance = await wallet.getBalance();
    if (balance.available < 200_000) throw new Error("the deployer is not funded yet");
  });
}, 180_000);

describe("an oracle output", () => {
  const signer = secp256k1.utils.randomSecretKey();
  const price = { cents: 6_000_000 };
  const feed = localFeed(signer, () => price.cents);
  const sink = () => Uint8Array.of(0x51, 0x20, ...schnorr.getPublicKey(schnorr.utils.randomSecretKey()));
  let params: DiaParams;
  let oracle: DiaOracle;

  it("is created with one output per lane, each holding one identity unit", async () => {
    oracle = await deploy(
      wallet,
      (assetId) => new DiaOracle(conn, { assetId, oraclePk: hex.encode(feed.key), adminPk: admin }, feed),
      { lanes: 2 },
    );
    params = oracle.params;
    const outputs = await eventually(async () => {
      const live = await oracle.outputs();
      expect(live).toHaveLength(2);
      return live;
    });
    expect(outputs.every((o) => o.script === oracle.script && o.value === 10_000)).toBe(true);
    const details = await conn.indexer.getAssetDetails(params.assetId);
    expect(details.supply).toBe(2n);
    expect(details.controlAssetId).toBeUndefined();
    await oracle.audit();
  }, 120_000);

  it("fails its audit when a unit of its asset is anywhere but in its outputs", async () => {
    const elsewhere = new DiaOracle(
      conn,
      { ...params, adminPk: hex.encode(schnorr.getPublicKey(schnorr.utils.randomSecretKey())) },
      feed,
    );
    await expect(elsewhere.audit()).rejects.toThrow("2 units and 0 are in its outputs");
    const { assetId: control } = await wallet.assetManager.issue({ amount: 1n });
    const { assetId: mintable } = await wallet.assetManager.issue({ amount: 1n, controlAssetId: control });
    const loose = new DiaOracle(conn, { ...params, assetId: mintable }, feed);
    await eventually(() => expect(loose.audit()).rejects.toThrow("control asset"));
  }, 120_000);

  it("gives its price to a consumer and continues at the same address", async () => {
    const g = await gate(oracle, 5_000_000n);
    const before = await oracle.outputs();
    const { update, txid } = await open(oracle, g, sink());
    expect(update.price).toBe(6_000_000);
    await eventually(async () => {
      const live = await oracle.outputs();
      expect(live).toHaveLength(2);
      expect(live.filter((o) => before.some((b) => b.txid === o.txid))).toHaveLength(1);
      expect(live.some((o) => o.txid === txid && o.vout === 0)).toBe(true);
      expect(live.every((o) => o.value === 10_000)).toBe(true);
    });
  }, 120_000);

  it("is refused to a consumer whose condition the price does not meet", async () => {
    const g = await gate(oracle, 7_000_000n);
    await expect(open(oracle, g, sink())).rejects.toThrow("failed to execute arkade script");
    price.cents = 7_000_000;
    await open(oracle, g, sink());
    price.cents = 6_000_000;
  }, 120_000);

  it("refuses a price signed by a key it does not trust", async () => {
    const forged = localFeed(secp256k1.utils.randomSecretKey(), () => 9_000_000);
    expect(() => new DiaOracle(conn, params, forged)).toThrow("not signed by the key");
    const lying = new DiaOracle(conn, params, { key: feed.key, latest: () => forged.latest() });
    const g = await gate(lying, 5_000_000n);
    await expect(open(lying, g, sink())).rejects.toThrow("failed to execute arkade script");
  }, 120_000);

  it("serves several consumers at the same moment, moving to another output when one is taken", async () => {
    const gates = [await gate(oracle, 5_000_000n), await gate(oracle, 5_000_000n), await gate(oracle, 5_000_000n)];
    const done = await Promise.allSettled(gates.map((g) => open(oracle, g, sink())));
    expect(done.filter((d) => d.status === "fulfilled").length).toBeGreaterThanOrEqual(2);
    for (const [i, d] of done.entries()) {
      if (d.status === "rejected") await eventually(() => open(oracle, gates[i], sink()));
    }
    await eventually(async () => expect(await oracle.outputs()).toHaveLength(2));
  }, 180_000);

  it("is moved by its admin to another signer and admin key, and consumers read it as before", async () => {
    const nextSigner = secp256k1.utils.randomSecretKey();
    const nextFeed = localFeed(nextSigner, () => price.cents + 100);
    const nextAdmin = schnorr.utils.randomSecretKey();
    await eventually(async () => expect(await oracle.outputs()).toHaveLength(2));

    const next = new DiaOracle(
      conn,
      { ...params, oraclePk: hex.encode(nextFeed.key), adminPk: hex.encode(schnorr.getPublicKey(nextAdmin)) },
      nextFeed,
    );
    await expect(migrate(oracle, next, schnorr.utils.randomSecretKey())).rejects.toThrow("not the one this oracle names");
    expect(await migrate(oracle, next, adminSecret)).toHaveLength(2);
    await eventually(async () => {
      expect(await oracle.outputs()).toHaveLength(0);
      expect(await next.outputs()).toHaveLength(2);
      await next.audit();
    });
    const g = await gate(next, 5_000_000n);
    const { update } = await open(next, g, sink());
    expect(update.price).toBe(price.cents + 100);

    await expect(migrate(next, oracle, adminSecret)).rejects.toThrow("not the one");
    oracle = next;
    params = next.params;
  }, 240_000);

  // Needs executord on :7080 with EXECUTOR_PUBLIC_REGISTRY=true.
  it("is renewed by an executor before it expires, and still serves consumers", async ({ skip }) => {
    const reachable = await fetch(`${EXECUTOR_URL}/v1/info`).then(
      (r) => r.ok,
      () => false,
    );
    if (!reachable) return skip();
    const single = await deploy(
      wallet,
      (assetId) => new DiaOracle(conn, { assetId, oraclePk: hex.encode(feed.key), adminPk: admin }, feed),
      { lanes: 1 },
    );
    const [before] = await eventually(async () => {
      const live = await single.outputs();
      expect(live).toHaveLength(1);
      return live;
    });

    await single.renewWith(EXECUTOR_URL);
    expect((await fetch(`${EXECUTOR_URL}/v1/template/${RENEW_TEMPLATE}`)).ok).toBe(true);
    await single.renewWith(EXECUTOR_URL);
    const res = await fetch(`${EXECUTOR_URL}/v1/delegation?address=${single.address}`);
    expect(res.ok).toBe(true);
    const { delegation } = (await res.json()) as { delegation: { id: string } };
    try {
      const [after] = await eventually(async () => {
        const live = await single.outputs();
        expect(live).toHaveLength(1);
        expect(live[0].txid).not.toBe(before.txid);
        return live;
      }, 600);
      expect(after.expiresAt).toBeGreaterThan(before.expiresAt);
      expect(before.value - after.value).toBeGreaterThanOrEqual(0);
      expect(before.value - after.value).toBeLessThanOrEqual(1_000);
    } finally {
      // A regtest coin is always within the renewal window: the executor would renew forever.
      await fetch(`${EXECUTOR_ADMIN_URL}/v1/admin/delegation/${delegation.id}/cancel`, { method: "POST" });
    }
    const g = await gate(single, 5_000_000n);
    await eventually(() => open(single, g, sink()), 120);
  }, 900_000);

  it("finds the trusted signer's update in DIA's events when the registry's latest is not its own", async () => {
    let latest = true;
    const registry = diaRpc();
    const rpc = async (method: string, params: unknown[]) => {
      const result = await registry(method, params);
      if (!latest || method !== "eth_call") return result;
      latest = false;
      const words = String(result).slice(2).match(/.{64}/g) as string[];
      words[7] = (BigInt(`0x${words[7]}`) + 1n).toString(16).padStart(64, "0");
      return `0x${words.join("")}`;
    };
    const update = await trustedUpdate(rpc);
    expect(latest).toBe(false);
    expect(Math.floor(Date.now() / 1000) - update.time).toBeLessThan(90);
    expect(update.price).toBeGreaterThan(1_000_000);
  }, 60_000);

  it("verifies DIA's live signature when bound to DIA's signer", async () => {
    const real = await deploy(wallet, (assetId) => new DiaOracle(conn, { assetId, oraclePk: DIA_KEY, adminPk: admin }), {
      lanes: 1,
    });
    await eventually(async () => expect(await real.outputs()).toHaveLength(1));
    const g = await gate(real, 1_000_000n);
    const { update } = await eventually(() => open(real, g, sink()), 60);
    expect(Math.floor(Date.now() / 1000) - update.time).toBeLessThan(120);
    expect(update.price).toBeGreaterThan(1_000_000);
  }, 180_000);
});
