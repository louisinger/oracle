// Oracles of any kind: outputs holding one unit of an identity asset each, spent with a quote.

import {
  type ExtensionPacket,
  RestEmulatorProvider,
  RestIndexerProvider,
  RestOperatorProvider,
  arkade,
  asset,
  networks,
} from "@arkade-os/sdk";
import { hex } from "@scure/base";

const MAX_SPEND_ATTEMPTS = 10;

export interface Connection {
  client: arkade.Arkade;
  indexer: RestIndexerProvider;
  network: string;
  dust: number;
  /** The operator's unilateral exit delay as BIP68 encodes it. */
  exitDelay: bigint;
}

export interface OracleOutput {
  txid: string;
  vout: number;
  value: number;
  script: string;
  /** Unix seconds, 0 when unknown. */
  expiresAt: number;
}

export class NoOracleOutputError extends Error {
  constructor() {
    super("the oracle has no live output at its address");
  }
}

/** Connects to an operator and its emulator, refusing an emulator whose key the SDK does not pin for the network. */
export async function connect({ arkUrl, emulatorUrl }: { arkUrl: string; emulatorUrl: string }): Promise<Connection> {
  const operator = new RestOperatorProvider(arkUrl);
  const emulator = new RestEmulatorProvider(emulatorUrl);
  const indexer = new RestIndexerProvider(arkUrl);
  const [info, emulatorInfo] = await Promise.all([operator.getInfo(), emulator.getInfo()]);
  const local = info.network === "regtest";
  const client = await arkade.Arkade.connect({
    arkade: operator,
    emulator,
    indexer,
    network: networks[info.network as keyof typeof networks] ?? networks.regtest,
    ...(local ? { emulatorPubkey: emulatorInfo.signerPubkey } : {}),
  });
  const xonly = (k: Uint8Array) => hex.encode(k.length === 33 ? k.slice(1) : k);
  if (!local && (!client.emulatorKey || xonly(client.emulatorKey) !== emulatorInfo.signerPubkey.slice(-64))) {
    throw new Error("the emulator's key is not the one the SDK trusts for this network");
  }
  const delay = Number(info.unilateralExitDelay);
  return {
    client,
    indexer,
    network: info.network,
    dust: Number(info.dust),
    exitDelay: BigInt(delay >= 512 ? (1 << 22) | Math.floor(delay / 512) : delay),
  };
}

/** An asset id as a contract's `AssetId <name>` argument: the issuance txid reversed, and the group index. */
export function assetArgument(assetId: string, name = "oracleId"): Record<string, Uint8Array | bigint> {
  const id = asset.AssetId.fromString(assetId);
  return { [`${name}.txid`]: Uint8Array.from(id.txid).reverse(), [`${name}.gidx`]: BigInt(id.groupIndex) };
}

/** Whether arkd refused a transaction because an input, `txid` if given, was already spent. */
export function isAlreadySpent(e: unknown, txid = ""): boolean {
  const message = e instanceof Error ? e.message : String(e);
  return message.includes("ALREADY_SPENT") && message.includes(txid);
}

/**
 * An oracle whose outputs each hold one unit of `assetId` and are spent through `verify(quote)`, which
 * recreates the output. A subclass says how to get a quote and how its contract takes one.
 */
export abstract class Oracle<Q = unknown> {
  constructor(
    readonly conn: Connection,
    readonly assetId: string,
    readonly contract: arkade.ArkadeContract,
  ) {}

  /** The latest quote the oracle's contract accepts. */
  abstract quote(): Promise<Q>;
  /** The function, with its arguments, that spends an output with `quote`. */
  abstract verify(quote: Q): arkade.ArkadeUnlocker;
  /** The packets a transaction spending an output with `quote` carries. */
  abstract packets(quote: Q): ExtensionPacket[];

  /** The x-only key that can move the outputs, hex, when the contract has one. */
  get adminPk(): string | undefined {
    return undefined;
  }

  get address(): string {
    return this.contract.address;
  }

  get script(): string {
    return hex.encode(this.contract.pkScript);
  }

  /** The oracle's identity as a consumer contract's `AssetId <name>` argument. */
  argument(name = "oracleId"): Record<string, Uint8Array | bigint> {
    return assetArgument(this.assetId, name);
  }

  /** The unspent outputs at the oracle's address that hold one identity unit. */
  async outputs(): Promise<OracleOutput[]> {
    const { vtxos } = await this.conn.indexer.getVtxos({ scripts: [this.script] });
    return vtxos
      .filter((v) => !v.isSpent && v.assets?.some((a) => a.assetId === this.assetId && a.amount === 1n))
      .map((v) => ({
        txid: v.txid,
        vout: v.vout,
        value: v.value,
        script: v.script,
        expiresAt: v.expiresAt ? Math.floor(v.expiresAt.getTime() / 1000) : 0,
      }));
  }

  /**
   * Throws unless the identity asset has no control asset and every unit is in one of the oracle's
   * outputs: a unit elsewhere passes for the oracle with any quote.
   */
  async audit(): Promise<void> {
    const [details, live] = await Promise.all([this.conn.indexer.getAssetDetails(this.assetId), this.outputs()]);
    if (details.controlAssetId !== undefined) {
      throw new Error("the oracle's asset has a control asset: more units can be minted");
    }
    if (details.supply !== BigInt(live.length)) {
      throw new Error(`the oracle's asset has ${details.supply} units and ${live.length} are in its outputs`);
    }
  }

  /**
   * Adds a random output of the oracle as input `vin` and its continuation as output `vout`, with the
   * identity unit and the quote's packets. Inputs and outputs are numbered in the order they are added.
   */
  async attach(
    tx: arkade.ArkadeTransactionBuilder,
    { vin = 1, vout = 0, skip = () => false }: { vin?: number; vout?: number; skip?: (outpoint: string) => boolean } = {},
  ): Promise<{ quote: Q; output: OracleOutput }> {
    const [quote, live] = await Promise.all([this.quote(), this.outputs()]);
    const usable = live.filter((o) => !skip(`${o.txid}:${o.vout}`));
    if (!usable.length) throw new NoOracleOutputError();
    const output = usable[Math.floor(Math.random() * usable.length)];
    tx.from({ txid: output.txid, vout: output.vout, value: output.value, script: output.script }, this.verify(quote))
      .to(this.contract.pkScript, BigInt(output.value))
      .withAsset({ assetId: this.assetId, inputs: [{ vin, amount: 1 }], outputs: [{ vout, amount: 1 }] });
    for (const packet of this.packets(quote)) tx.withPacket(packet);
    return { quote, output };
  }
}

type QuotesOf<T extends readonly Oracle[]> = { -readonly [K in keyof T]: T[K] extends Oracle<infer Q> ? Q : never };

/**
 * Sends a consumer's transaction with a quote of each oracle: oracle k at input k + 1 and output k.
 * `start` returns a builder holding the consumer's single `.from()`; `finish` adds its outputs once
 * the quotes are known. Retries, up to 10 times, while an output picked was taken by someone else.
 */
export async function spend<const T extends readonly Oracle[]>(
  oracles: T,
  start: () => arkade.ArkadeTransactionBuilder,
  finish: (tx: arkade.ArkadeTransactionBuilder, quotes: QuotesOf<T>) => arkade.ArkadeTransactionBuilder,
): Promise<{ txid: string; quotes: QuotesOf<T> }> {
  const taken = oracles.map(() => new Set<string>());
  for (let attempt = 1; ; attempt++) {
    const tx = start();
    const picked: { quote: unknown; output: OracleOutput }[] = [];
    for (const [k, oracle] of oracles.entries()) {
      picked.push(await oracle.attach(tx, { vin: k + 1, vout: k, skip: (o) => taken[k].has(o) }));
    }
    const quotes = picked.map((p) => p.quote) as QuotesOf<T>;
    try {
      const { txid } = await finish(tx, quotes).send();
      return { txid, quotes };
    } catch (e) {
      const k = picked.findIndex((p) => isAlreadySpent(e, p.output.txid));
      if (k < 0 || attempt === MAX_SPEND_ATTEMPTS) throw e;
      taken[k].add(`${picked[k].output.txid}:${picked[k].output.vout}`);
    }
  }
}
