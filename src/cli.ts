// dia-oracle: deploy, inspect, renew and migrate an oracle.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  EsploraProvider,
  InMemoryContractRepository,
  InMemoryWalletRepository,
  RestIndexerProvider,
  RestOperatorProvider,
  SingleKey,
  Wallet,
} from "@arkade-os/sdk";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";
import { deploy, migrate } from "./admin.js";
import { DIA_KEY, DIA_SECOND_KEY, latestSigner } from "./dia.js";
import { DiaOracle, type DiaParams, RENEW_TEMPLATE } from "./dia-oracle.js";
import { NETWORKS, type Network, type NetworkName } from "./networks.js";
import { connect } from "./oracle.js";

const HELP = `Usage: dia-oracle <command> [options]

Commands
  key <file>      create an admin key in <file>, or read it; prints its public key
  deploy          create an oracle: --admin-key <file> [--signer dia] [--lanes 3] [--sats 10000]
                  [--funding-key funding.key] [--explorer <url>] [--out <file>] [--no-renew]
  status          an oracle's outputs, audit, price and renewal: --params <file>
  renew           have the executor renew an oracle's outputs: --params <file>
  migrate         move an oracle to new rules: --params <file> --admin-key <file> and
                  --signer <spec> and/or --new-admin-key <file> [--out <file>] [--no-renew]
  signer          which DIA signer published last, and its key

Options
  --network <name>   mainnet, mutinynet or regtest
  --ark, --emulator, --executor <url>   override the network's services
  --params <file>    the oracle, as deploy or migrate wrote it
  --signer <spec>    dia, second, a key in hex starting 1002 or 1003, or test:<seed>`;

const FUNDING_MARGIN_SATS = 1_000;

const OPTIONS = {
  network: { type: "string" },
  ark: { type: "string" },
  emulator: { type: "string" },
  executor: { type: "string" },
  params: { type: "string" },
  "admin-key": { type: "string" },
  "new-admin-key": { type: "string" },
  "funding-key": { type: "string", default: "funding.key" },
  signer: { type: "string" },
  lanes: { type: "string", default: "3" },
  sats: { type: "string", default: "10000" },
  explorer: { type: "string" },
  out: { type: "string" },
  "no-renew": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

function parse() {
  try {
    return parseArgs({ allowPositionals: true, options: OPTIONS });
  } catch (e) {
    console.error(`${e instanceof Error ? e.message : e}\n\n${HELP}`);
    process.exit(2);
  }
}

const { values: args, positionals } = parse();

class UsageError extends Error {}

const log = console.error;
const now = () => Math.floor(Date.now() / 1000);
const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

function required(name: keyof typeof args): string {
  const value = args[name];
  if (typeof value !== "string") throw new UsageError(`--${name} is required`);
  return value;
}

function count(name: "lanes" | "sats"): number {
  const n = Number(args[name]);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`--${name} is a positive integer`);
  return n;
}

function secretFile(file: string, create?: () => Uint8Array): Uint8Array {
  if (!existsSync(file)) {
    if (!create) throw new UsageError(`${file} does not exist: create it with \`dia-oracle key ${file}\``);
    writeFileSync(file, `${hex.encode(create())}\n`, { mode: 0o600, flag: "wx" });
  }
  const secret = readFileSync(file, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(secret)) throw new UsageError(`${file} does not hold a 32-byte key in hex`);
  return hex.decode(secret);
}

const adminPk = (secret: Uint8Array) => hex.encode(schnorr.getPublicKey(secret));

function signerKey(spec = "dia"): string {
  if (spec === "dia") return DIA_KEY;
  if (spec === "second") return DIA_SECOND_KEY;
  if (spec.startsWith("test:")) {
    return `10${hex.encode(secp256k1.getPublicKey(sha256(new TextEncoder().encode(spec.slice(5))), true))}`;
  }
  const key = spec.toLowerCase().replace(/^0x/, "");
  if (!/^10(02|03)[0-9a-f]{64}$/.test(key)) throw new UsageError("--signer is not a key in hex starting 1002 or 1003");
  return key;
}

function network(): Network {
  if (args.network && !Object.hasOwn(NETWORKS, args.network)) throw new UsageError("--network is mainnet, mutinynet or regtest");
  const base: Partial<Network> = args.network ? NETWORKS[args.network as NetworkName] : {};
  const arkUrl = args.ark ?? base.arkUrl;
  const emulatorUrl = args.emulator ?? base.emulatorUrl;
  if (!arkUrl || !emulatorUrl) throw new UsageError("give --network, or --ark and --emulator");
  return { arkUrl, emulatorUrl, executorUrl: args.executor ?? base.executorUrl ?? "" };
}

function params(): DiaParams {
  const { assetId, oraclePk, adminPk } = JSON.parse(readFileSync(required("params"), "utf8")) as DiaParams;
  return { assetId, oraclePk, adminPk };
}

function publish(oracle: DiaOracle) {
  const out = JSON.stringify({ ...oracle.params, address: oracle.address, network: oracle.conn.network }, null, 2);
  if (args.out) writeFileSync(args.out, `${out}\n`);
  console.log(out);
}

async function renew(oracle: DiaOracle, executorUrl: string) {
  if (args["no-renew"]) return;
  if (!executorUrl) return log("no executor: run `dia-oracle renew --executor <url>`");
  await oracle.renewWith(executorUrl).then(
    () => log(`${executorUrl} renews the outputs`),
    (e) => log(`${e instanceof Error ? e.message : e}\nrun \`dia-oracle renew\` once the executor accepts templates`),
  );
}

async function fundedWallet(net: Network, sats: number): Promise<Wallet> {
  const file = args["funding-key"];
  const identity = SingleKey.fromPrivateKey(secretFile(file, () => secp256k1.utils.randomSecretKey()));
  const wallet = await Wallet.create({
    identity,
    operatorProvider: new RestOperatorProvider(net.arkUrl),
    indexerProvider: new RestIndexerProvider(net.arkUrl),
    ...(args.explorer ? { onchainProvider: new EsploraProvider(args.explorer) } : {}),
    storage: { walletRepository: new InMemoryWalletRepository(), contractRepository: new InMemoryContractRepository() },
    settlement: false,
  });
  log(`funding key in ${file}: keep it until the oracle is live`);
  log(`send ${sats} sats to ${await wallet.getAddress()}`);
  while ((await wallet.getBalance()).available < sats) await new Promise((r) => setTimeout(r, 3_000));
  return wallet;
}

const commands: Record<string, () => Promise<void>> = {
  async key() {
    const file = positionals[1];
    if (!file) throw new UsageError("usage: dia-oracle key <file>");
    console.log(adminPk(secretFile(file, () => schnorr.utils.randomSecretKey())));
  },

  async deploy() {
    const net = network();
    const admin = adminPk(secretFile(required("admin-key")));
    const oraclePk = signerKey(args.signer);
    const lanes = count("lanes");
    const sats = count("sats");
    const conn = await connect(net);
    log(`${conn.network}: ${lanes} outputs of ${sats} sats trusting ${oraclePk}`);
    const wallet = await fundedWallet(net, lanes * sats + FUNDING_MARGIN_SATS);
    const oracle = await deploy(wallet, (assetId) => new DiaOracle(conn, { assetId, oraclePk, adminPk: admin }), {
      lanes,
      sats,
    });
    publish(oracle);
    await renew(oracle, net.executorUrl);
  },

  async status() {
    const net = network();
    const oracle = new DiaOracle(await connect(net), params());
    const row = (label: string, value: string) => console.log(`${label.padEnd(9)}${value}`);
    row("network", oracle.conn.network);
    row("asset", oracle.params.assetId);
    row("signer", oracle.params.oraclePk);
    row("admin", oracle.params.adminPk);
    row("address", oracle.address);
    const outputs = await oracle.outputs();
    for (const o of outputs) {
      const expiry = o.expiresAt ? `expires in ${((o.expiresAt - now()) / 86_400).toFixed(1)} days` : "";
      row("output", `${o.txid}:${o.vout}  ${o.value} sats  ${expiry}`);
    }
    if (!outputs.length) row("output", "none");
    const fail = (e: Error) => `FAILED: ${e.message}`;
    row("audit", await oracle.audit().then(() => "ok", fail));
    row("price", await oracle.feed.latest().then((u) => `${usd(u.price)}, ${now() - u.time} s ago`, fail));
    if (!net.executorUrl) return;
    const renewal = await oracle.renewalStatus(net.executorUrl).catch(fail);
    row("renewal", renewal ?? "not registered: run `dia-oracle renew`");
  },

  async renew() {
    const net = network();
    if (!net.executorUrl) throw new UsageError("give --executor");
    const oracle = new DiaOracle(await connect(net), params());
    await oracle.renewWith(net.executorUrl);
    console.log(`${net.executorUrl} renews the outputs at ${oracle.address} (template ${RENEW_TEMPLATE})`);
  },

  async migrate() {
    const net = network();
    const secret = secretFile(required("admin-key"));
    const to = {
      ...(args.signer && { oraclePk: signerKey(args.signer) }),
      ...(args["new-admin-key"] && { adminPk: adminPk(secretFile(args["new-admin-key"])) }),
    };
    if (!Object.keys(to).length) throw new UsageError("give --signer and/or --new-admin-key");
    const conn = await connect(net);
    const from = new DiaOracle(conn, params());
    const oracle = new DiaOracle(conn, { ...from.params, ...to });
    for (const txid of await migrate(from, oracle, secret)) log(`moved ${txid}`);
    publish(oracle);
    await renew(oracle, net.executorUrl);
  },

  async signer() {
    const s = await latestSigner();
    const name = s.key === DIA_KEY ? "dia" : s.key === DIA_SECOND_KEY ? "second" : "unknown";
    console.log(`${s.address} (${name}) ${s.key}\n${usd(s.price)}, ${now() - s.time} s ago`);
  },
};

const command = positionals[0] ?? "help";
const run = Object.hasOwn(commands, command) ? commands[command] : undefined;
if (!run || args.help) {
  console.log(HELP);
  if (command !== "help" && !args.help) process.exitCode = 2;
} else {
  try {
    await run();
    // The SDK's providers keep sockets open.
    process.exit(0);
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(e instanceof UsageError ? 2 : 1);
  }
}
