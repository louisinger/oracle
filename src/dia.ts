// DIA's signed BTC/USD prices: EIP-712 `OracleUpdate`s of DIA's registry on Lasernet. https://www.diadata.org/docs

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { hex } from "@scure/base";

const DIA_RPC = "https://rpc.diadata.org/";
const DIA_REGISTRY = "5612599cf48032d7428399d5fcb99edcc75c06a7";
const DIA_CHAIN = 1050n;

/** DIA's Lasernet signer 0x10e34723aA722C7A9860f5eC6446f22252dB168a, as an oracle takes a key: 0x10 then the compressed key. */
export const DIA_KEY = "100211ee120bca9f272034d98b1b026bb4ab735ebeb5da8be6a69bf7ee0ea24cfd48";
/** DIA's other signer on the same registry, 0x6f8b0911b1c77de54e113e326ed4bac69da5c51c. */
export const DIA_SECOND_KEY = "1002b79a8537202478fb5285c4b580d32160471c2671ad8cc0711f9dd8c88f962277";
export const DIA_EXPLORER = `https://explorer.diadata.org/address/0x${DIA_REGISTRY}`;

// Lasernet makes a block every 0.3 s and DIA publishes about every 25 s.
const LOOKBACK_BLOCKS = 600n;
const REUSE_MS = 20_000;
const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 120_000;
const STALE_AFTER_S = 90;
// The emulator refuses a price dated ahead of its clock.
const CLOCK_MARGIN_S = 5;
const CENT = 10n ** 16n;

/** A signed BTC/USD update, as DIA publishes it. */
export interface PriceUpdate {
  /** USD cents for one bitcoin, rounded half up as the oracle rounds it. */
  price: number;
  /** Unix seconds. */
  time: number;
  /** The signed price, 18 decimals. */
  rawPrice: bigint;
  nonce: bigint;
  /** Unix seconds. */
  expiry: bigint;
  /** 64 bytes. */
  signature: Uint8Array;
}

export interface PriceFeed {
  /** 0x10 then the signer's compressed key. */
  readonly key: Uint8Array;
  latest(): Promise<PriceUpdate>;
}

export class OracleError extends Error {}

export class OtherSignerError extends OracleError {
  constructor() {
    super("DIA has no recent price from the signer this oracle trusts");
  }
}

export type Rpc = (method: string, params: unknown[]) => Promise<unknown>;

interface Signed {
  raw: bigint;
  time: bigint;
  nonce: bigint;
  expiry: bigint;
}

const utf8 = (s: string) => new TextEncoder().encode(s);
const word = (n: bigint) => hex.decode(n.toString(16).padStart(64, "0"));
const hash = (...parts: Uint8Array[]) => keccak_256(concatBytes(...parts));
const name = (s: string) => hash(utf8(s));
const seconds = () => Math.floor(Date.now() / 1000);

export const DIA_DOMAIN = hash(
  name("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)"),
  name("DIA Oracle"),
  name("1.0"),
  word(DIA_CHAIN),
  word(BigInt(`0x${DIA_REGISTRY}`)),
  word(0n),
);
export const DIA_INTENT = name(
  "OracleIntent(string intentType,string version,uint256 chainId,uint256 nonce,uint256 expiry," +
    "string symbol,uint256 price,uint256 timestamp,string source)",
);

function digest(u: Signed): Uint8Array {
  const body = hash(
    DIA_INTENT,
    name("OracleUpdate"),
    name("1.0"),
    word(DIA_CHAIN),
    word(u.nonce),
    word(u.expiry),
    name("BTC/USD"),
    word(u.raw),
    word(u.time),
    name("DIA Oracle"),
  );
  return hash(Uint8Array.of(0x19, 0x01), DIA_DOMAIN, body);
}

function toUpdate(u: Signed, signature: Uint8Array): PriceUpdate {
  return {
    price: Number((u.raw + CENT / 2n) / CENT),
    time: Number(u.time),
    rawPrice: u.raw,
    nonce: u.nonce,
    expiry: u.expiry,
    signature,
  };
}

function parseIntent(result: string): { signed: Signed; signature: Uint8Array } {
  let out: Uint8Array;
  try {
    out = hex.decode(result.replace(/^0x/, ""));
  } catch {
    throw new OracleError("DIA returned no price");
  }
  if (out.length < 32 * 12) throw new OracleError("DIA returned no price");
  const field = (i: number) => BigInt(`0x${hex.encode(out.subarray(32 + i * 32, 64 + i * 32))}`);
  const at = 64 + Number(field(9));
  if (at + 64 > out.length) throw new OracleError("DIA returned no price");
  return {
    signed: { nonce: field(3), expiry: field(4), raw: field(6), time: field(7) },
    signature: out.slice(at, at + 65),
  };
}

/** An update as DIA's registry returns it, checked to be signed by `key`. */
export function decodeDia(result: string, key: string = DIA_KEY): PriceUpdate {
  const { signed, signature } = parseIntent(result);
  const compact = signature.subarray(0, 64);
  const signer = hex.decode(key).subarray(1);
  if (!secp256k1.verify(compact, digest(signed), signer, { prehash: false, lowS: false })) {
    throw new OtherSignerError();
  }
  return toUpdate(signed, compact.slice());
}

const abiString = (s: string) => {
  const b = utf8(s);
  return hex.encode(word(BigInt(b.length))) + hex.encode(b).padEnd(Math.ceil(b.length / 32) * 64, "0");
};
const selector = (signature: string) => `0x${hex.encode(name(signature)).slice(0, 8)}`;
const registryCall = (data: string) => [{ to: `0x${DIA_REGISTRY}`, data }, "latest"];
const LATEST_UPDATE = registryCall(
  selector("getLatestIntentByType(string,string)") +
    hex.encode(word(64n)) +
    hex.encode(word(128n)) +
    abiString("OracleUpdate") +
    abiString("BTC/USD"),
);
const UPDATE_REGISTERED = `0x${hex.encode(name("IntentRegistered(bytes32,string,uint256,uint256,address)"))}`;
const BTC_USD = `0x${hex.encode(name("BTC/USD"))}`;

const ethereumAddress = (key: string) =>
  hex.encode(
    keccak_256(secp256k1.Point.fromBytes(hex.decode(key).subarray(1)).toBytes(false).subarray(1)).subarray(12),
  );

/** JSON-RPC to DIA's public endpoint, which needs no key and no account. */
export function diaRpc(request: typeof fetch = (...a) => fetch(...a)): Rpc {
  return async (method, params) => {
    const res = await request(DIA_RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      cache: "no-store",
    });
    if (!res.ok) throw new OracleError(`DIA answered ${res.status}`);
    const { result } = (await res.json()) as { result?: unknown };
    if (result === undefined || result === null) throw new OracleError("DIA returned no price");
    return result;
  };
}

/**
 * The newest update signed by `key`. The registry's latest is whichever signer published last; when
 * that is another, the trusted signer's is found in the registry's recent events.
 */
export async function trustedUpdate(rpc: Rpc, key: string = DIA_KEY): Promise<PriceUpdate> {
  try {
    return decodeDia(String(await rpc("eth_call", LATEST_UPDATE)), key);
  } catch (e) {
    if (!(e instanceof OtherSignerError)) throw e;
  }
  const head = BigInt(String(await rpc("eth_blockNumber", [])));
  const events = await rpc("eth_getLogs", [
    {
      address: `0x${DIA_REGISTRY}`,
      topics: [UPDATE_REGISTERED, null, BTC_USD],
      fromBlock: `0x${(head > LOOKBACK_BLOCKS ? head - LOOKBACK_BLOCKS : 0n).toString(16)}`,
      toBlock: "latest",
    },
  ]);
  const signer = ethereumAddress(key);
  const mine = Array.isArray(events)
    ? (events as { topics?: string[]; data?: string }[])
        .filter((e) => e.data?.toLowerCase().endsWith(signer) && e.topics?.length === 4)
        .at(-1)
    : undefined;
  if (!mine?.topics) throw new OtherSignerError();
  const update = await rpc("eth_call", registryCall(selector("getIntent(bytes32)") + mine.topics[1].slice(2)));
  return decodeDia(String(update), key);
}

/** The signer of the registry's latest update, whichever it is, with its key as an oracle takes it. */
export async function latestSigner(
  rpc: Rpc = diaRpc(),
): Promise<{ key: string; address: string; price: number; time: number }> {
  const { signed, signature } = parseIntent(String(await rpc("eth_call", LATEST_UPDATE)));
  if (signature.length !== 65) throw new OracleError("DIA returned no signature");
  const point = secp256k1.Signature.fromBytes(signature.subarray(0, 64), "compact")
    .addRecoveryBit(signature[64] - 27)
    .recoverPublicKey(digest(signed));
  const key = `10${hex.encode(point.toBytes(true))}`;
  const { price, time } = toUpdate(signed, signature.subarray(0, 64));
  return { key, address: `0x${ethereumAddress(key)}`, price, time };
}

/**
 * DIA's live price from the signer `key`. Callers share one request per update DIA publishes; when
 * DIA fails it backs off and serves the last update while it is under 90 s old.
 */
export function dia({ key = DIA_KEY, request }: { key?: string; request?: typeof fetch } = {}): PriceFeed {
  const rpc = diaRpc(request);
  let last: PriceUpdate | undefined;
  let fetchedAt = 0;
  let retryAt = 0;
  let failures = 0;
  let pending: Promise<PriceUpdate> | undefined;

  const load = async (): Promise<PriceUpdate> => {
    try {
      last = await trustedUpdate(rpc, key);
      fetchedAt = Date.now();
      failures = 0;
      return last;
    } catch (e) {
      const wait = e instanceof OtherSignerError ? FIRST_RETRY_MS : FIRST_RETRY_MS * 2 ** failures++;
      retryAt = Date.now() + Math.min(MAX_RETRY_MS, wait);
      throw e;
    }
  };
  const recent = () => last !== undefined && seconds() - last.time < STALE_AFTER_S;

  return {
    key: hex.decode(key),
    async latest() {
      const fresh = last !== undefined && Date.now() - fetchedAt < REUSE_MS;
      if (!fresh && Date.now() >= retryAt) {
        pending ??= load().finally(() => {
          pending = undefined;
        });
        try {
          return await pending;
        } catch (e) {
          if (!recent()) throw e;
        }
      }
      if (!last || !recent()) throw new OracleError("DIA has not answered with a recent price");
      return last;
    },
  };
}

/** Prices signed by `secret` in DIA's format, for a local stack and tests. */
export function localFeed(secret: Uint8Array, price: () => number): PriceFeed {
  return {
    key: concatBytes(Uint8Array.of(0x10), secp256k1.getPublicKey(secret, true)),
    async latest() {
      const now = seconds();
      const u = {
        raw: BigInt(Math.round(price())) * CENT,
        time: BigInt(now - CLOCK_MARGIN_S),
        nonce: BigInt(now),
        expiry: BigInt(now + 3600),
      };
      if (u.raw <= 0n) throw new OracleError("no price is set");
      return toUpdate(u, secp256k1.sign(digest(u), secret, { prehash: false }));
    },
  };
}
