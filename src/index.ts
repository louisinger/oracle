// @louisinger/dia-oracle: oracle outputs in Arkade transactions, with DIA's BTC/USD price built in.

export { scriptNum } from "./adapt.js";
export { type Deployer, deploy, migrate } from "./admin.js";
export {
  DIA_EXPLORER,
  DIA_KEY,
  DIA_SECOND_KEY,
  OracleError,
  OtherSignerError,
  type PriceFeed,
  type PriceUpdate,
  dia,
  latestSigner,
  localFeed,
} from "./dia.js";
export {
  type DiaParams,
  DiaOracle,
  MAX_FEE,
  type PriceQuote,
  QUOTE_PACKET,
  RENEWAL_WINDOW,
  RENEW_TEMPLATE,
  readQuote,
} from "./dia-oracle.js";
export { type Delegation, ExecutorError, registerRenewal, renewalStatus } from "./executor.js";
export { NETWORKS, type Network, type NetworkName } from "./networks.js";
export {
  type Connection,
  NoOracleOutputError,
  Oracle,
  type OracleOutput,
  assetArgument,
  connect,
  spend,
} from "./oracle.js";
export { arkadeSighash } from "./sighash.js";
