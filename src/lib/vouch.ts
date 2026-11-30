// Vouch contract helpers: instantiate a pledge covenant and build its four spend transactions.
import {
  Contract,
  TransactionBuilder,
  placeholderP2PKHUnlocker,
  placeholderSignature,
  type NetworkProvider,
  type SpendableUtxo,
  type SignatureTemplate,
  type Unlocker,
} from 'cashscript';
import { getProvider as getNetworkProvider, type BchNetwork } from './providers';
import { keepSignaturesFromTx } from './wc';
import { selectLockUtxos } from './walletUtxos';
import {
  cashAddressToLockingBytecode,
  encodeCashAddress,
  hash160,
  binToHex,
  hexToBin,
  CashAddressType,
} from '@bitauth/libauth';
import artifact from './Vouch.artifact';
import artifact11 from './Vouch11.artifact';
import { activeNetwork, checkAddress } from './network';

export type { BchNetwork } from './providers';

/** Default fee cap baked into each pledge (sats). */
export const DEFAULT_MAX_FEE = 2000n;
/** Fee we actually pay for a 1-in/1-out spend (~1 sat/byte, well under the cap). */
export const DEFAULT_FEE = 1000n;
export const DUST = 546n;
/** Smallest stake the UI allows: dust + fee cap + margin. */
export const MIN_STAKE = DUST + DEFAULT_MAX_FEE + 2454n; // 5000 sats

/** A signer: a SignatureTemplate (local key) or a raw 65-byte Schnorr/DER signature from a wallet. */
export type Signer = SignatureTemplate | Uint8Array;

export interface PledgeParams {
  stakerPubkey: Uint8Array;
  verifierPubkey: Uint8Array;
  beneficiaryAddress: string;
  /** Block height (< 500_000_000) or MTP unix seconds (>= 500_000_000). */
  deadline: number;
  /** 16 random bytes, hex. Makes every pledge address unique. */
  pledgeId: string;
  maxFee?: bigint;
  /**
   * Contract version. true = v1.1 (contracts/Vouch11.cash): the verifier alone signs the refund.
   * Missing/false = v1 (contracts/Vouch.cash): the refund needs the staker's and the verifier's
   * signatures. Pledges locked before v1.1 existed have no flag, so they rebuild their old address.
   */
  verifierRefund?: boolean;
}

/** Active network: the browser's saved choice, else NEXT_PUBLIC_BCH_NETWORK (chipnet by default). */
export function getNetwork(): BchNetwork {
  return activeNetwork();
}

export function getProvider(network: BchNetwork = getNetwork()): NetworkProvider {
  return getNetworkProvider(network);
}

export function newPledgeId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return binToHex(bytes);
}

export function addressToLockingBytecode(address: string): Uint8Array {
  const result = cashAddressToLockingBytecode(address);
  if (typeof result === 'string') throw new Error(`Invalid BCH address: ${result}`);
  return result.bytecode;
}

/** The staker's P2PKH address — the only place a keep can pay. */
export function stakerP2pkhAddress(stakerPubkey: Uint8Array, network: BchNetwork = getNetwork()): string {
  const prefix = network === 'mainnet' ? 'bitcoincash' : 'bchtest';
  return encodeCashAddress({ prefix, type: CashAddressType.p2pkh, payload: hash160(stakerPubkey) }).address;
}

/** UI-side guards from the trust model (not enforceable on-chain). With `network`, the beneficiary must be on it. */
export function validatePledge(params: PledgeParams, stake: bigint, network?: BchNetwork): string[] {
  const issues: string[] = [];
  if (network) {
    const c = checkAddress(params.beneficiaryAddress, network);
    if (!c.ok) issues.push(`Beneficiary: ${c.error}`);
  }
  if (stake < MIN_STAKE) issues.push(`Stake must be at least ${MIN_STAKE} sats`);
  if (binToHex(params.verifierPubkey) === binToHex(params.stakerPubkey)) {
    issues.push('Verifier is the staker: this is a self-honour pledge');
  }
  try {
    const beneficiary = binToHex(addressToLockingBytecode(params.beneficiaryAddress));
    const verifierP2pkh = '76a914' + binToHex(hash160(params.verifierPubkey)) + '88ac';
    if (beneficiary === verifierP2pkh) issues.push('Verifier must not be the beneficiary');
  } catch (e) {
    issues.push((e as Error).message);
  }
  return issues;
}

export function createPledgeContract(params: PledgeParams, provider: NetworkProvider) {
  if (params.stakerPubkey.length !== 33 || params.verifierPubkey.length !== 33) {
    throw new Error('Pubkeys must be 33-byte compressed keys');
  }
  if (!Number.isInteger(params.deadline) || params.deadline <= 0) throw new Error('Bad deadline');
  const net = provider.network;
  if (net === 'chipnet' || net === 'mainnet') {
    const c = checkAddress(params.beneficiaryAddress, net);
    if (!c.ok) throw new Error(`Beneficiary: ${c.error}`);
  }
  const pledgeId = hexToBin(params.pledgeId);
  if (pledgeId.length !== 16) throw new Error('pledgeId must be 16 bytes');
  const maxFee = params.maxFee ?? DEFAULT_MAX_FEE;
  return new Contract(
    params.verifierRefund ? artifact11 : artifact,
    [
      params.stakerPubkey,
      params.verifierPubkey,
      addressToLockingBytecode(params.beneficiaryAddress),
      BigInt(params.deadline),
      pledgeId,
      maxFee,
    ],
    { provider, contractType: 'p2sh32' },
  );
}

export type PledgeContract = ReturnType<typeof createPledgeContract>;

function payout(utxo: SpendableUtxo, fee: bigint): bigint {
  const value = utxo.satoshis - fee;
  if (value < DUST) throw new Error('Stake too small to pay out above dust');
  return value;
}

interface SpendBase {
  contract: PledgeContract;
  provider: NetworkProvider;
  utxo: SpendableUtxo;
  fee?: bigint;
}

/** Does this contract's keep take a staker signature? (v1 / v2 yes; v1.1 / v2.1 no: verifiers only.) */
export function keepNeedsStaker(contract: { artifact: { abi: ReadonlyArray<{ name: string; inputs: ReadonlyArray<{ name: string }> }> } }): boolean {
  const keep = contract.artifact.abi.find((f) => f.name === 'keep');
  return !!keep?.inputs.some((i) => i.name === 'stakerSig');
}

/**
 * keep: the covenant only lets coins return to the staker's P2PKH.
 * v1: staker + verifier sign. v1.1: the verifier alone (`stakerSig` is ignored, and may be left out).
 */
export function buildKeep(o: SpendBase & { stakerSig?: Signer; verifierSig: Signer; stakerAddress: string }) {
  let unlocker;
  if (keepNeedsStaker(o.contract)) {
    if (!o.stakerSig) throw new Error('This pledge’s refund needs the staker’s signature');
    unlocker = o.contract.unlock.keep(o.stakerSig, o.verifierSig);
  } else {
    // v1.1 artifact: keep(verifierSig). The contract is typed from the v1 artifact, hence the cast.
    unlocker = (o.contract.unlock.keep as unknown as (verifierSig: Signer) => Unlocker)(o.verifierSig);
  }
  return new TransactionBuilder({ provider: o.provider })
    .addInput(o.utxo, unlocker)
    .addOutput({ to: o.stakerAddress, amount: payout(o.utxo, o.fee ?? DEFAULT_FEE) });
}

/** breakByStaker: staker admits the miss; stake goes to the beneficiary. */
export function buildBreakByStaker(o: SpendBase & { stakerSig: Signer; beneficiaryAddress: string }) {
  return new TransactionBuilder({ provider: o.provider })
    .addInput(o.utxo, o.contract.unlock.breakByStaker(o.stakerSig))
    .addOutput({ to: o.beneficiaryAddress, amount: payout(o.utxo, o.fee ?? DEFAULT_FEE) });
}

/** breakByVerifier: verifier rules the promise broken; stake goes to the beneficiary. */
export function buildBreakByVerifier(o: SpendBase & { verifierSig: Signer; beneficiaryAddress: string }) {
  return new TransactionBuilder({ provider: o.provider })
    .addInput(o.utxo, o.contract.unlock.breakByVerifier(o.verifierSig))
    .addOutput({ to: o.beneficiaryAddress, amount: payout(o.utxo, o.fee ?? DEFAULT_FEE) });
}

/** forfeit: no signature; after the deadline anyone can push the stake to the beneficiary. */
export function buildForfeit(o: SpendBase & { beneficiaryAddress: string; deadline: number }) {
  return new TransactionBuilder({ provider: o.provider })
    .addInput(o.utxo, o.contract.unlock.forfeit())
    .addOutput({ to: o.beneficiaryAddress, amount: payout(o.utxo, o.fee ?? DEFAULT_FEE) })
    .setLocktime(o.deadline);
}

// ---------------------------------------------------------------------------------------------
// Wallet (WizardConnect) flows

/** About one hour of blocks: the verifier must sign keep before deadline - this. */
export const VERIFY_MARGIN_BLOCKS = 6;
export const verifyByHeight = (deadline: number) => deadline - VERIFY_MARGIN_BLOCKS;

/**
 * Lock: wallet P2PKH UTXOs -> contract. Inputs use placeholder unlockers; the wallet signs them.
 * UTXOs may sit on different wallet addresses (`address`); otherwise `walletAddress` is assumed.
 * Coins are picked largest-first; returns the builder and the inputs used, in input order.
 */
export function buildLock<T extends SpendableUtxo & { address?: string }>(o: {
  provider: NetworkProvider;
  walletUtxos: T[];
  walletAddress: string;
  contractAddress: string;
  stake: bigint;
}): { builder: TransactionBuilder; inputs: T[] } {
  const inputs = selectLockUtxos(o.walletUtxos, o.stake);
  if (!inputs) {
    const plain = o.walletUtxos.filter((u) => !u.token);
    const total = plain.reduce((s, u) => s + u.satoshis, 0n);
    const coins = plain.length;
    throw new Error(
      `Wallet has ${total} sats across ${coins} coin${coins === 1 ? '' : 's'}; need ${o.stake} + fees. Coins on different addresses are combined automatically.`,
    );
  }
  const builder = new TransactionBuilder({ provider: o.provider });
  for (const u of inputs) builder.addInput(u, placeholderP2PKHUnlocker(u.address ?? o.walletAddress));
  builder.addOutput({ to: o.contractAddress, amount: o.stake }).addBchChangeOutputIfNeeded({ to: o.walletAddress, feeRate: 1.1 });
  return { builder, inputs };
}

/**
 * Demo/server verifier, verifier-first: sign the deterministic keep tx (v1: staker slot =
 * placeholder) and return only the verifier's signature. v1: the staker's wallet then fills its own
 * placeholder and broadcasts. v1.1: that signature alone completes the refund.
 */
export function verifierKeepSignature(o: {
  contract: PledgeContract;
  provider: NetworkProvider;
  utxo: SpendableUtxo;
  verifier: SignatureTemplate;
  stakerAddress: string;
  fee?: bigint;
}): Uint8Array {
  const hex = buildKeep({ ...o, stakerSig: placeholderSignature(), verifierSig: o.verifier }).build();
  return keepSignaturesFromTx(hex).verifierSig;
}

/** Auto-settle rule: the deadline has passed and coins are still locked. */
export function shouldAutoForfeit(height: number | null, deadline: number, lockedSats: bigint): boolean {
  return height !== null && height >= deadline && lockedSats > 0n;
}
