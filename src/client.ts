import {
  type Address,
  bytesToHex,
  type Chain,
  createPublicClient,
  createWalletClient,
  defineChain,
  type Hex,
  http,
  isAddress,
  isAddressEqual,
  type JsonRpcAccount,
  type LocalAccount,
  type PublicClient,
  stringToBytes,
  type Transport,
  type WalletClient,
} from 'viem';
import { jobRegistryAbi } from './abi.ts';
import { type Network, networks } from './networks.ts';
import { canonicalJson } from './quorum.ts';
import { bindingNonce, boundToolId, randomSalt, requestDigestOf } from './request-binding.ts';

export type LightchainOptions = {
  /** `mainnet`, `testnet`, or the endpoints of another network (a devnet). */
  network: keyof typeof networks | Network;
  /** The HTTP client for the Developer API; the global fetch by default. */
  fetch?: typeof fetch;
  /** The chain's JSON-RPC transport; HTTP to the network's rpcUrl by default. */
  transport?: Transport;
} & (DelegatePayment | PerCallPayment);

/**
 * The default. With an account, `fetch` pays a 402 by authorizing the API's
 * delegate, with a depositAndAuthorize transaction; without one, the 402
 * comes back to the caller, and the key's owner tops up in the chat.
 */
type DelegatePayment = {
  payment?: 'delegate';
  /** The API key (`lcai_...`), created in the chat under Developer, API keys. `fetch` sends it with every call. */
  apiKey: string;
  /** A viem local account: the wallet behind the key, which pays a 402 by itself. */
  account?: LocalAccount;
  /**
   * What one deposit made on a 402 sends, in wei. A 402 asking for more is
   * not paid. Default: the 402's minimum, one job's fee, so every job pays
   * its own deposit; set it higher to deposit for many jobs at once.
   */
  depositWei?: bigint;
  /** Told of every deposit the SDK makes on a 402. */
  onDeposit?: (deposit: Deposit) => void;
  maxPaymentWei?: never;
  onPayment?: never;
};

/**
 * Experimental: may change in any release. `fetch` pays each call on its own:
 * on a 402 it signs a debit authorization against the account's prepaid
 * balance (x402 v2 headers, LightChain's `prepaid-debit` scheme). No
 * transaction, no delegate; the SDK never deposits in this mode.
 * @experimental
 */
type PerCallPayment = {
  payment: 'per-call';
  /**
   * Optional. With a key, `fetch` sends it and the API holds the call to the
   * key's limits. Without one, no request carries an Authorization header: the
   * payment alone pays, and the API holds the account, as payer, to its
   * per-payer limits.
   */
  apiKey?: string;
  /**
   * The viem account that signs every payment: a local account, or a browser
   * wallet's JSON-RPC account, `{ address, type: 'json-rpc' }`, whose wallet
   * is `transport` (`custom(window.ethereum)`).
   */
  account: Signer;
  /** The most one request may pay, in wei. A 402 asking for more is not paid. */
  maxPaymentWei: bigint;
  /** Told of every payment the server settled. */
  onPayment?: (payment: Payment) => void;
  depositWei?: never;
  onDeposit?: never;
};

/**
 * The account behind the client: a local one signs by itself, a JSON-RPC one
 * through `transport`, its wallet. Not a smart account: the JobRegistry takes
 * only an ECDSA signature by the payer's own key.
 */
type Signer = LocalAccount | JsonRpcAccount;

/** A depositAndAuthorize the SDK sent on a 402. */
export type Deposit = { hash: Hex; value: bigint; delegate: Address };

/** A per-call payment the SDK signed on a 402: the settlement transaction, which submitted the job, and the fee it debited. */
export type Payment = { hash: Hex; amount: bigint };

/** The wallet's prepaid balance; with a delegate, what that delegate may spend of it. */
export type Balance = { balance: bigint; authorized?: boolean; allowance?: bigint };

/**
 * The on-chain job behind a completion: its `lightchain` field, the
 * `x-lightchain` header as JSON, and a stream's last chunk. `dropped_messages`:
 * how many of the oldest messages the job left out to fit what one job
 * carries; absent when it carried them all.
 */
export type LightchainJob = { job_id: string; session_id: string; tx_hash: Hex; worker: Address; dropped_messages?: number };

/** The `delegate` way to pay a 402, as the server sends it: untrusted until checked. */
type DelegateAccept = {
  scheme: 'delegate';
  chain_id?: unknown;
  payer?: unknown;
  delegate?: unknown;
  instruction?: { contract?: unknown; function?: unknown; args?: unknown[]; minimum_value_wei?: unknown };
};

/** x402 PaymentRequirements of the `prepaid-debit` scheme, as the server sends them: untrusted until checked. */
type X402Accept = {
  scheme: 'prepaid-debit';
  network?: unknown;
  amount?: unknown;
  asset?: unknown;
  payTo?: unknown;
  maxTimeoutSeconds?: unknown;
  extra?: { name?: unknown; version?: unknown; facilitatorAddress?: unknown; requestDigest?: unknown };
};

/** A payment bound to its request: the nonce it signs, and the salt that, with the request's digest, derives it. */
type Binding = { nonce: Hex; salt: Hex };

/** A /v1 402 body: OpenAI's error, with the ways to pay in `accepts`. */
type PaymentRequired = { error?: { message?: string; code?: string; accepts?: (DelegateAccept | X402Accept)[] } };

/** An agent gateway's 402 body: `error` is a string reason, the ways to pay are top-level `accepts`. */
type GatewayPaymentRequired = { error?: unknown; message?: unknown; accepts?: unknown };

/** A non-empty array of objects, or undefined. */
const offersIn = (value: unknown): (DelegateAccept | X402Accept)[] | undefined =>
  Array.isArray(value) && value.length > 0 && value.every((a) => a !== null && typeof a === 'object' && !Array.isArray(a))
    ? (value as (DelegateAccept | X402Accept)[])
    : undefined;

/** The offers of an x402 PAYMENT-REQUIRED header (base64 JSON), or undefined when it is missing or malformed. */
function headerOffers(response: Response) {
  const header = response.headers.get('payment-required');
  if (!header) return undefined;
  try {
    return offersIn((JSON.parse(fromBase64(header.trim())) as { accepts?: unknown } | null)?.accepts);
  } catch {
    return undefined;
  }
}

/**
 * An agent's 402 offers, from the PAYMENT-REQUIRED header, else the body's
 * top-level `accepts`, else its `error.accepts`. `disagree` when the header and
 * the body both offer and their prepaid-debit offers differ.
 */
function agentOffers(response: Response, body: unknown) {
  const b = (body !== null && typeof body === 'object' ? body : {}) as GatewayPaymentRequired & PaymentRequired;
  const fromHeader = headerOffers(response);
  const fromBody = offersIn(b.accepts) ?? offersIn(typeof b.error === 'object' ? b.error?.accepts : undefined);
  const debit = (offers?: (DelegateAccept | X402Accept)[]) => canonicalJson(offers?.find((a) => a.scheme === X402_SCHEME) ?? null);
  const disagree = !!fromHeader && !!fromBody && debit(fromHeader) !== debit(fromBody);
  return { accepts: fromHeader ?? fromBody ?? [], disagree };
}

/** A 402 body with "Not paid by the SDK: …" in its message, whichever shape the body has. */
function refusalBody(body: unknown, reason: string): object {
  const b = body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const error = b.error;
  if (error !== null && typeof error === 'object' && !Array.isArray(error)) {
    const { message } = error as { message?: unknown };
    return { ...b, error: { ...error, message: `Not paid by the SDK: ${reason} ${typeof message === 'string' ? message : ''}`.trim() } };
  }
  if (error === undefined && !('message' in b)) return { ...b, error: { message: `Not paid by the SDK: ${reason}` } };
  return { ...b, message: `Not paid by the SDK: ${reason}` };
}

/**
 * How one fetch may pay a 402: the way (`delegate` deposits, `per-call` signs)
 * and, for an agent's gateway, the only payTo it may sign for.
 */
type PayPolicy = { scheme: 'delegate' | 'per-call'; payTo?: Address };

/** LightChain's x402 scheme, prepaid-debit: its EIP-712 domain and type. */
const X402_SCHEME = 'prepaid-debit';
const DEBIT_DOMAIN = { name: 'LightChain JobRegistry', version: '1' } as const;
const DEBIT_AUTHORIZATION = {
  DebitAuthorization: [
    { name: 'payer', type: 'address' },
    { name: 'payTo', type: 'address' },
    { name: 'facilitator', type: 'address' },
    { name: 'maxAmount', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;
/** The longest a signed authorization may stay valid: the scheme asks for 120 s. */
const MAX_TIMEOUT_SECONDS = 600;

/** x402 headers carry base64 of UTF-8 JSON. */
const toBase64 = (json: string) => btoa(String.fromCharCode(...new TextEncoder().encode(json)));
const fromBase64 = (text: string) => new TextDecoder().decode(Uint8Array.from(atob(text), (c) => c.charCodeAt(0)));

/** Whether `value`, as the server sent it, is `address`. */
function sameAddress(value: unknown, address: Address): boolean {
  return typeof value === 'string' && isAddress(value) && isAddressEqual(value, address);
}

/** The settlement a PAYMENT-RESPONSE header reports, if it reports one that succeeded. */
function settlementOf(response: Response): Payment | undefined {
  const header = response.headers.get('payment-response');
  if (!header) return undefined;
  try {
    const { success, transaction, amount } = JSON.parse(fromBase64(header));
    if (success === true && /^0x[0-9a-fA-F]{64}$/.test(transaction) && /^[0-9]+$/.test(amount)) {
      return { hash: transaction, amount: BigInt(amount) };
    }
  } catch {
    // An unreadable header leaves the answer as it is.
  }
  return undefined;
}

/** An API key and its money, for the LightChain AI Developer API. Completions go through the OpenAI SDK at `baseURL`. */
export class Lightchain {
  readonly network: Network;
  /** The account's address, if there is an account. */
  readonly address: Address | undefined;
  /** The OpenAI-compatible base URL, for the OpenAI SDK's `baseURL`. */
  readonly baseURL: string;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #publicClient: PublicClient;
  readonly #walletClient: WalletClient<Transport, Chain, Signer> | undefined;
  readonly #registry: { address: Address; abi: typeof jobRegistryAbi };
  /** How a 402 is paid: by a transaction (delegate) or by a signature (per-call), never both. */
  readonly #payment: 'delegate' | 'per-call';
  readonly #depositWei: bigint | undefined;
  readonly #onDeposit: ((deposit: Deposit) => void) | undefined;
  readonly #maxPaymentWei: bigint = 0n;
  readonly #onPayment: ((payment: Payment) => void) | undefined;
  readonly #keyless: boolean = false;
  /** The last deposit sent: the next one waits for it. */
  #lastDeposit: Promise<unknown> = Promise.resolve();

  constructor(options: LightchainOptions) {
    this.network = typeof options.network === 'string' ? networks[options.network] : options.network;
    this.address = options.account?.address;
    this.baseURL = `${this.network.apiUrl}/v1`;
    // Called unbound: a browser's fetch refuses any other `this`.
    const fetch = options.fetch ?? globalThis.fetch;
    this.#fetch = (input, init) => fetch(input, init);
    this.#registry = { address: this.network.jobRegistry, abi: jobRegistryAbi };
    // Who needs what (the README's table): the default mode needs apiKey, and
    // pays its 402s only with an account. per-call needs account, to sign, and
    // calls keyless without apiKey. An option that would be silently ignored is refused.
    const given = (names: string[]) => names.filter((n) => (options as Record<string, unknown>)[n] !== undefined);
    if (options.payment === 'per-call') {
      if (given(['depositWei', 'onDeposit']).length) throw new Error('depositWei and onDeposit belong to payment "delegate".');
      if (!options.account) throw new Error('payment "per-call" needs account: it signs each payment.');
      // No default: what a 402 may take is the builder's call.
      if (typeof options.maxPaymentWei !== 'bigint' || options.maxPaymentWei <= 0n) {
        throw new Error('payment "per-call" needs maxPaymentWei: the most one request may pay, in wei.');
      }
      this.#maxPaymentWei = options.maxPaymentWei;
      this.#onPayment = options.onPayment;
      this.#keyless = !options.apiKey;
    } else if (options.payment === undefined || options.payment === 'delegate') {
      if (given(['maxPaymentWei', 'onPayment']).length) {
        throw new Error('maxPaymentWei and onPayment belong to payment "per-call".');
      }
      if (!options.account && given(['depositWei', 'onDeposit']).length) {
        throw new Error('depositWei and onDeposit need account: the wallet that deposits on a 402.');
      }
      this.#depositWei = options.depositWei;
      this.#onDeposit = options.onDeposit;
    } else {
      throw new Error(`payment is "delegate" or "per-call", not ${JSON.stringify(options.payment)}.`);
    }
    this.#payment = options.payment ?? 'delegate';
    if (!this.#keyless && (typeof options.apiKey !== 'string' || !options.apiKey)) {
      throw new Error('needs apiKey: a key created in the chat, under Developer, API keys.');
    }
    // The OpenAI SDK insists on some apiKey.
    this.#apiKey = options.apiKey || 'keyless';
    const chain = defineChain({
      id: this.network.chainId,
      name: `LightChain ${this.network.chainId}`,
      nativeCurrency: { name: 'LightChain AI', symbol: 'LCAI', decimals: 18 },
      rpcUrls: { default: { http: [this.network.rpcUrl] } },
    });
    const transport = options.transport ?? http(this.network.rpcUrl);
    // The chains make a block every 2 s; viem's default 4 s poll would idle through two.
    this.#publicClient = createPublicClient({ chain, transport, pollingInterval: 1_000 });
    this.#walletClient = options.account && createWalletClient({ account: options.account, chain, transport });
  }

  /**
   * The API key, for the OpenAI SDK's `apiKey`; with no key, a placeholder that
   * `fetch` never sends. A getter, so that logging the client prints no key.
   */
  get apiKey(): string {
    return this.#apiKey;
  }

  /**
   * fetch, sending the API key as `Authorization: Bearer` to the network's
   * API and, given an account, paying a 402 by itself, the way `payment`
   * says. Give it to the OpenAI SDK as `fetch`.
   *
   * `delegate` (the default): when the Developer API answers that the wallet
   * behind the key has not paid (a `delegate` entry in the 402's `accepts`), it
   * sends that depositAndAuthorize from the account, once the 402 checks out
   * against this network, and sends the request again. With no account, the
   * 402 comes back as it is.
   *
   * `per-call` (experimental): when the 402 lists the `prepaid-debit` requirements, it signs a
   * debit authorization for their amount against the account's prepaid
   * balance, once they check out against this network and maxPaymentWei, and
   * sends the request again with it in a PAYMENT-SIGNATURE header. It never
   * sends a transaction.
   *
   * In per-call mode with no apiKey, no request carries an Authorization header.
   *
   * Every other answer comes back as it is, a 402 for a limit the key's owner
   * set included. A 402 it does not pay comes back with the reason prepended
   * to `error.message`.
   *
   * Each 402 pays its own deposit, so 402s that arrive together each pay one:
   * with a large depositWei, calls made together before the first deposit
   * lands deposit more than one of them needs. It stays in the wallet's
   * prepaid balance.
   */
  fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    this.#payingFetch(input, init, { scheme: this.#payment });

  /** A fetch for calling one agent's gateway. It never sends the API key, never makes a delegate deposit, and pays a 402 only with a per-call x402 prepaid-debit whose payTo is `agent`, capped by maxPaymentWei. Any other 402 is returned unpaid.
   *
   * When the offer names `extra.requestDigest`, the payment is bound to the request: it is paid only
   * if the request being sent has that digest (`requestDigestOf`), and the authorization's nonce is
   * `bindingNonce(digest, salt)` for a fresh salt, sent as `requestBinding.salt` in the payload. A
   * request that cannot be bound (a streamed body, an A2A call with no `metadata.skillId`) is not paid.
   */
  agentFetch(agent: Address): typeof fetch {
    if (typeof agent !== 'string' || !isAddress(agent)) throw new Error(`agentFetch needs the agent's address, not ${agent}.`);
    const policy: PayPolicy = { scheme: 'per-call', payTo: agent };
    return (input, init) => this.#payingFetch(input as string | URL | Request, init, policy);
  }

  /**
   * `fetch`, under a policy: which way a 402 may be paid and, for an agent's
   * gateway (`payTo` set), whom it may pay. With `payTo`, no request carries
   * an Authorization header, and a payment to anyone else is refused.
   */
  async #payingFetch(input: string | URL | Request, init: RequestInit | undefined, policy: PayPolicy): Promise<Response> {
    const agent = policy.payTo;
    // init's headers replace a Request's own, so this sets the key, or drops it, either way.
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (this.#keyless || agent) headers.delete('authorization');
    // The key goes to the network's API, never to another host this fetch is pointed at.
    else if (new URL(input instanceof Request ? input.url : input).origin === new URL(this.baseURL).origin) {
      headers.set('authorization', `Bearer ${this.#apiKey}`);
    }
    init = { ...init, headers };
    const again = input instanceof Request ? input.clone() : input;
    const response = await this.#fetch(input, init);
    const wallet = this.#walletClient;
    // No account, nothing to pay with: the 402 goes to the caller, and a human tops up in the chat.
    if (response.status !== 402 || !wallet) return response;
    const body = (await response.clone().json().catch(() => null)) as PaymentRequired | null;
    const perCall = policy.scheme === 'per-call';
    // An agent's gateway sends x402's PAYMENT-REQUIRED header and top-level accepts; the API, OpenAI's error.accepts.
    const offers = agent ? agentOffers(response, body) : { accepts: body?.error?.accepts ?? [], disagree: false };
    const { accepts } = offers;
    const accept = accepts.find((a) => a?.scheme === (perCall ? X402_SCHEME : 'delegate'));
    // In per-call mode a 402 that only offers the delegate way is a missing payment too: say why it stays unpaid.
    if (!accept && !offers.disagree && !(perCall && accepts.some((a) => a?.scheme === 'delegate'))) return response;
    await response.body?.cancel();
    let payment = '';
    try {
      if (offers.disagree) throw new Error("the 402's header and body disagree.");
      if (!accept) {
        throw new Error(agent ? "the agent's 402 offers no prepaid-debit payment." : 'payment is "per-call", and the 402 offers no prepaid-debit payment.');
      }
      if (perCall) {
        const { payTo } = accept as X402Accept;
        if (agent && !sameAddress(payTo, agent)) throw new Error(`the 402 pays ${payTo}, not the agent ${agent}.`);
        // An agent's gateway may bind the payment to the request; public fetch never binds.
        const binding = agent && (accept as X402Accept).extra?.requestDigest !== undefined
          ? await bindingFor(input, init, again, (accept as X402Accept).extra!.requestDigest)
          : undefined;
        payment = await this.#signPayment(wallet, accept as X402Accept, binding);
      } else {
        const deposit = this.#checkDelegateOffer(wallet.account, accept as DelegateAccept);
        const hash = await this.depositAndAuthorize(deposit.delegate, deposit.value);
        this.#onDeposit?.({ hash, ...deposit });
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const refused = agent
        ? refusalBody(body, reason)
        : { ...body, error: { ...body!.error, message: `Not paid by the SDK: ${reason} ${body!.error!.message ?? ''}`.trim() } };
      const headers = new Headers(response.headers);
      headers.delete('content-length');
      return new Response(JSON.stringify(refused), { status: 402, headers });
    }
    // Sent again once. A 402 on that retry (the fee rose meanwhile)
    // comes back to the caller; loop, with a bound, if that shows up.
    if (!perCall) return this.#fetch(again, init);
    const paidHeaders = new Headers(headers);
    paidHeaders.set('payment-signature', payment);
    const paid = await this.#fetch(again, { ...init, headers: paidHeaders });
    const settled = settlementOf(paid);
    if (settled) this.#onPayment?.(settled);
    return paid;
  }

  /**
   * Sends JobRegistry.depositAndAuthorize(delegate) with `value`: adds it to
   * the wallet's prepaid balance, authorizes the delegate (the API's signer)
   * to submit jobs for the wallet, and raises its allowance by `value`.
   * Resolves with the transaction hash once it succeeded on chain.
   */
  depositAndAuthorize(delegate: Address, value: bigint): Promise<Hex> {
    return this.#send('depositAndAuthorize', (wallet) =>
      wallet.writeContract({ ...this.#registry, functionName: 'depositAndAuthorize', args: [delegate], value }),
    );
  }

  /**
   * Sends JobRegistry.deposit() with `value`: adds it to the wallet's prepaid
   * balance and authorizes nobody. per-call payments are paid from it. Resolves
   * with the transaction hash once it succeeded on chain.
   */
  deposit(value: bigint): Promise<Hex> {
    return this.#send('deposit', (wallet) => wallet.writeContract({ ...this.#registry, functionName: 'deposit', value }));
  }

  /**
   * Sends a contract call (`data`, already encoded) to `to` from the account,
   * after any transaction this client sent before it, and resolves with its
   * hash once it succeeded on chain. `name` labels the errors. Without an
   * account it rejects and sends nothing.
   */
  sendContract(name: string, tx: { to: Address; data: Hex; value?: bigint }): Promise<Hex> {
    return this.#send(name, (wallet) => wallet.sendTransaction({ to: tx.to, data: tx.data, value: tx.value ?? 0n }));
  }

  /** Sends a transaction once the one before it is done, and waits for it to succeed. */
  #send(name: string, write: (wallet: WalletClient<Transport, Chain, Signer>) => Promise<Hex>): Promise<Hex> {
    const wallet = this.#walletClient;
    if (!wallet) return Promise.reject(new Error(`${name} needs account: the wallet that sends it.`));
    // One at a time: each transaction reads the account's nonce, so two sent
    // together would take the same one.
    const sent = this.#lastDeposit.then(async () => {
      const hash = await write(wallet);
      const receipt = await this.#publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error(`${name} ${hash} reverted.`);
      return hash;
    });
    this.#lastDeposit = sent.catch(() => undefined);
    return sent;
  }

  /** The account's prepaid balance, read from the chain; with `delegate`, also its authorization and allowance. */
  async getBalance(delegate?: Address): Promise<Balance> {
    const { address } = this;
    if (!address) throw new Error('getBalance needs account: the wallet whose balance it reads.');
    const registry = this.#registry;
    const readBalance = this.#publicClient.readContract({ ...registry, functionName: 'prepaidBalanceOf', args: [address] });
    if (!delegate) return { balance: await readBalance };
    const [balance, authorized, allowance] = await Promise.all([
      readBalance,
      this.#publicClient.readContract({ ...registry, functionName: 'isDelegateAuthorized', args: [address, delegate] }),
      this.#publicClient.readContract({ ...registry, functionName: 'delegateAllowance', args: [address, delegate] }),
    ]);
    return { balance, authorized, allowance };
  }

  /** The deposit a 402's delegate offer asks for, once it names this network's JobRegistry and the account as payer. */
  #checkDelegateOffer(account: Signer, accept: DelegateAccept): { delegate: Address; value: bigint } {
    const { chain_id, payer, delegate, instruction } = accept;
    if (chain_id !== this.network.chainId) throw new Error(`the 402 is for chain ${chain_id}, not ${this.network.chainId}.`);
    if (!sameAddress(payer, account.address)) throw new Error(`the key belongs to another wallet (${payer}), not ${account.address}.`);
    if (!sameAddress(instruction?.contract, this.network.jobRegistry)) {
      throw new Error(`the 402 names ${instruction?.contract}, not this network's JobRegistry ${this.network.jobRegistry}.`);
    }
    const named = typeof delegate === 'string' && isAddress(delegate) && sameAddress(instruction?.args?.[0], delegate);
    if (!named || instruction?.function !== 'depositAndAuthorize(address)') {
      throw new Error('the 402 does not name a depositAndAuthorize of its delegate.');
    }
    const wei = instruction.minimum_value_wei;
    if (typeof wei !== 'string' || !/^[0-9]+$/.test(wei)) throw new Error(`the 402's minimum ${wei} is not an amount in wei.`);
    const minimum = BigInt(wei);
    const to = delegate as Address; // checked above
    if (this.#depositWei === undefined) return { delegate: to, value: minimum };
    if (minimum > this.#depositWei) throw new Error(`the 402 asks for ${minimum} wei, more than depositWei (${this.#depositWei}).`);
    return { delegate: to, value: this.#depositWei };
  }

  /**
   * The PAYMENT-SIGNATURE for a 402's prepaid-debit requirements, once they
   * name this network, its JobRegistry and the scheme's domain, and ask for
   * at most maxPaymentWei: a debit authorization of that amount, valid for
   * maxTimeoutSeconds, with a fresh random nonce, or, given a `binding`, its
   * nonce, with its salt beside the signature as `requestBinding`. The wallet
   * client signs it: a local account by itself, a JSON-RPC one by
   * eth_signTypedData_v4 to its wallet.
   */
  async #signPayment(wallet: WalletClient<Transport, Chain, Signer>, accept: X402Accept, binding?: Binding): Promise<string> {
    const { network, asset, amount, payTo, maxTimeoutSeconds: timeout, extra } = accept;
    const chain = `eip155:${this.network.chainId}`;
    if (network !== chain) throw new Error(`the 402 is for network ${network}, not ${chain}.`);
    if (!sameAddress(asset, this.network.jobRegistry)) {
      throw new Error(`the 402 names ${asset}, not this network's JobRegistry ${this.network.jobRegistry}.`);
    }
    if (extra?.name !== DEBIT_DOMAIN.name || extra.version !== DEBIT_DOMAIN.version) {
      throw new Error(`the 402 names the domain "${extra?.name}" version ${extra?.version}, not "${DEBIT_DOMAIN.name}" version ${DEBIT_DOMAIN.version}.`);
    }
    const facilitator = extra.facilitatorAddress;
    if (typeof payTo !== 'string' || !isAddress(payTo) || typeof facilitator !== 'string' || !isAddress(facilitator)) {
      throw new Error('the 402 does not name a payTo and a facilitatorAddress.');
    }
    if (typeof amount !== 'string' || !/^[0-9]+$/.test(amount)) throw new Error(`the 402's amount ${amount} is not an amount in wei.`);
    const maxAmount = BigInt(amount);
    if (maxAmount > this.#maxPaymentWei) throw new Error(`the 402 asks for ${maxAmount} wei, more than maxPaymentWei (${this.#maxPaymentWei}).`);
    if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_SECONDS) {
      throw new Error(`the 402's maxTimeoutSeconds ${timeout} is not between 1 and ${MAX_TIMEOUT_SECONDS}.`);
    }
    // The cap is the amount asked, not maxPaymentWei: the server debits the fee, at most the cap.
    const deadline = BigInt(Math.floor(Date.now() / 1000) + timeout);
    const nonce = binding?.nonce ?? bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    const message = { payer: wallet.account.address, payTo, facilitator, maxAmount, deadline, nonce };
    const signature = await wallet.signTypedData({
      domain: { ...DEBIT_DOMAIN, chainId: this.network.chainId, verifyingContract: this.network.jobRegistry },
      types: DEBIT_AUTHORIZATION,
      primaryType: 'DebitAuthorization',
      message,
    });
    const authorization = { ...message, maxAmount: maxAmount.toString(), deadline: deadline.toString() };
    // `accepted` is the requirements verbatim: the server compares them field by field.
    const payload = { signature, authorization, ...(binding && { requestBinding: { salt: binding.salt } }) };
    return toBase64(JSON.stringify({ x402Version: 2, accepted: accept, payload }));
  }
}

/**
 * The binding for a 402 whose offer names `requestDigest`: once the request
 * being sent has that digest, a fresh salt and the nonce it derives. Throws,
 * with the reason, when the digests differ or the request cannot be bound.
 * `again` is the request still unsent, for reading a Request's body.
 */
async function bindingFor(
  input: string | URL | Request,
  init: RequestInit | undefined,
  again: string | URL | Request,
  requestDigest: unknown,
): Promise<Binding> {
  const url = input instanceof Request ? input.url : String(input);
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  const body = await bodyBytes(init, again);
  const digest = requestDigestOf({ url, method, body, toolId: boundToolId(url, body) });
  if (typeof requestDigest !== 'string' || requestDigest.toLowerCase() !== digest) {
    throw new Error("the 402's requestDigest does not match this request.");
  }
  const salt = randomSalt();
  return { nonce: bindingNonce(digest, salt), salt };
}

/** The bytes of the body being sent: init's, else the Request's; a stream, form or blob in init cannot be hashed ahead. */
async function bodyBytes(init: RequestInit | undefined, again: string | URL | Request): Promise<Uint8Array> {
  const body = init?.body;
  if (body === undefined) return again instanceof Request ? new Uint8Array(await again.clone().arrayBuffer()) : new Uint8Array();
  if (body === null) return new Uint8Array();
  if (typeof body === 'string') return stringToBytes(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  throw new Error('cannot bind a request whose body is a stream, form or blob: its bytes cannot be hashed before it is sent.');
}
