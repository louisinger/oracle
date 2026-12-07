// The DIA BTC/USD oracle: outputs locked by DiaBtcUsdOracle, spent with a DIA-signed price.

import { Extension, type Transaction, UnknownPacket, arkade, asset } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import artifact from "../artifacts/dia_btc_usd_oracle.json";
import templateIds from "../templates/ids.json";
import renewTemplate from "../templates/renew_oracle.json";
import { scriptNum } from "./adapt.js";
import { type PriceFeed, type PriceUpdate, dia } from "./dia.js";
import { type Delegation, registerRenewal, renewalStatus } from "./executor.js";
import { type Connection, Oracle, assetArgument } from "./oracle.js";

/** The packet a verified price is written in. */
export const QUOTE_PACKET = 34;
/** Seconds before expiry from which an output may be renewed. */
export const RENEWAL_WINDOW = 86_400n;
/** Sats a renewal may take from an output as fee. */
export const MAX_FEE = 1_000n;
/** The executor's id of the template that renews a DIA oracle's outputs. */
export const RENEW_TEMPLATE: string = templateIds.renew_oracle;

/** What a DIA oracle's operator publishes. */
export interface DiaParams {
  /** The identity asset consumers bind. It never changes. */
  assetId: string;
  /** The trusted price signer: 0x10 then its compressed key, hex. */
  oraclePk: string;
  /** The x-only key that can move the outputs, hex. */
  adminPk: string;
  renewalWindow?: bigint;
  maxFee?: bigint;
}

export interface PriceQuote {
  /** USD cents. */
  price: number;
  /** Unix seconds. */
  time: number;
}

/** A DIA oracle, reading prices from `feed`, which must be signed by `params.oraclePk`. */
export class DiaOracle extends Oracle<PriceUpdate> {
  constructor(
    conn: Connection,
    readonly params: DiaParams,
    readonly feed: PriceFeed = dia({ key: params.oraclePk }),
  ) {
    super(conn, params.assetId, diaContract(conn, params));
    if (hex.encode(feed.key) !== params.oraclePk) {
      throw new Error("the price feed is not signed by the key this oracle trusts");
    }
  }

  override get adminPk(): string {
    return this.params.adminPk;
  }

  quote(): Promise<PriceUpdate> {
    return this.feed.latest();
  }

  verify(u: PriceUpdate): arkade.ArkadeUnlocker {
    return this.contract.unlock.verify({
      arkadeScript: [u.rawPrice, BigInt(u.time), u.nonce, u.expiry, u.signature],
    });
  }

  packets(u: PriceUpdate): UnknownPacket[] {
    return [quotePacket(u)];
  }

  /** The delegation that has an executor renew every output of this oracle. */
  renewal(): Delegation {
    const num = (n: bigint) => hex.encode(scriptNum(n));
    const id = asset.AssetId.fromString(this.assetId);
    return {
      templateId: RENEW_TEMPLATE,
      variables: {
        oracle_txid: hex.encode(Uint8Array.from(id.txid).reverse()),
        oracle_gidx: num(BigInt(id.groupIndex)),
        oracle_pk: this.params.oraclePk,
        admin_pk: `02${this.params.adminPk}`,
        renewal_window: num(this.params.renewalWindow ?? RENEWAL_WINDOW),
        max_fee: num(this.params.maxFee ?? MAX_FEE),
        exit_delay: num(this.conn.exitDelay),
      },
    };
  }

  renewWith(executorUrl: string): Promise<void> {
    return registerRenewal(executorUrl, { artifact, template: renewTemplate, delegation: this.renewal() });
  }

  renewalStatus(executorUrl: string): Promise<string | undefined> {
    return renewalStatus(executorUrl, this.address);
  }
}

function diaContract(conn: Connection, params: DiaParams): arkade.ArkadeContract {
  return conn.client.contract(arkade.programFromArtifact(artifact as arkade.ContractArtifact), {
    ...assetArgument(params.assetId),
    oraclePk: hex.decode(params.oraclePk),
    adminPk: hex.decode(params.adminPk),
    renewalWindow: params.renewalWindow ?? RENEWAL_WINDOW,
    maxFee: params.maxFee ?? MAX_FEE,
    operatorExitDelay: conn.exitDelay,
  });
}

/** 0x01, then price and time as 8-byte little-endian integers. */
export function quotePacket({ price, time }: PriceQuote): UnknownPacket {
  const body = new Uint8Array(17);
  body[0] = 1;
  const view = new DataView(body.buffer);
  view.setBigUint64(1, BigInt(price), true);
  view.setBigUint64(9, BigInt(time), true);
  return new UnknownPacket(QUOTE_PACKET, body);
}

export function decodeQuotePacket(body: Uint8Array): PriceQuote | undefined {
  if (body.length !== 17 || body[0] !== 1) return undefined;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  return { price: Number(view.getBigUint64(1, true)), time: Number(view.getBigUint64(9, true)) };
}

/** The DIA price a transaction carries. Which oracle it came from is for the consumer contract to check. */
export function readQuote(tx: Transaction): PriceQuote | undefined {
  try {
    const packet = Extension.fromTx(tx).getPacketByType(QUOTE_PACKET);
    return packet ? decodeQuotePacket(packet.serialize()) : undefined;
  } catch {
    return undefined;
  }
}
