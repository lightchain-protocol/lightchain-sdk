# @lightchainai/sdk

The LightChain AI Developer API for TypeScript: it runs an API key against the right network, and, given a wallet, pays for calls by itself: it tops up the prepaid balance on a `402` (the default mode), or signs each call's own payment (per-call mode, experimental). Completions go through the OpenAI SDK: the Developer API is OpenAI-compatible.

The Developer API itself, its payment paths, limits and errors are documented at [docs.lightchain.ai](https://docs.lightchain.ai/docs/developer-api/overview), and its OpenAPI document is served at `https://chat-api.testnet.lightchain.ai/docs/json`.

```sh
npm install @lightchainai/sdk openai
```

## 1. Create a key in the chat: Developer → API keys

The chat's Developer page (`/developer`) creates your API keys and lists them. A key carries a name and an optional lifetime spend cap. Rate and concurrency are the API's, the same for every key. The key itself (`lcai_...`) is shown once: store it like a password. Every key you create spends from your one prepaid balance, which you top up in the chat.

## 2. One bot, one API key

```ts
import OpenAI from "openai";
import { Lightchain } from "@lightchainai/sdk";

const lc = new Lightchain({ network: "testnet", apiKey: process.env.LIGHTCHAIN_API_KEY! });
const openai = new OpenAI({ baseURL: lc.baseURL, apiKey: lc.apiKey, fetch: lc.fetch });

const completion = await openai.chat.completions.create({
  model: "gemma4:e2b", // GET /v1/models lists the ones served now
  messages: [{ role: "user", content: "Say hello in five words." }],
});
console.log(completion.choices[0].message.content);
```

This is the default pattern. The bot holds the key and nothing else: no wallet, no funds. The key's lifetime spend cap is the bot's budget. The funds stay in your prepaid balance, and you top it up in the chat. A leaked key is revoked in the chat and replaced, with no funds to move.

Each completion is one job on chain, paid from the prepaid balance of the wallet that created the key. Its `lightchain` field (type `LightchainJob`) names the job: `job_id`, `session_id`, `tx_hash`, `worker`. `dropped_messages`, when present, says how many of the conversation's oldest messages the job left out to fit what one job carries.

Until the wallet behind the key has paid, and whenever its balance or allowance runs out, a call answers `402` (codes `delegate_not_authorized`, `insufficient_balance`, `allowance_exhausted`). `lc.fetch` hands it back as the API answered it, and the OpenAI SDK raises it as an `APIError`: a human tops up in the chat. Past the key's cap, the call answers `402` `spend_cap_exceeded`.

## Automatic top-ups

To run a bot unattended, give it the wallet behind the key as `account` (a viem local account). On a `402` for an empty balance or allowance, `lc.fetch` then sends the `depositAndAuthorize` the 402 names from that wallet, and sends the request again. This is the default mode (`payment: "delegate"`): per-call mode never deposits by itself (see below).

```ts
import { privateKeyToAccount } from "viem/accounts";

const lc = new Lightchain({
  network: "testnet",
  apiKey: process.env.LIGHTCHAIN_API_KEY!,
  account: privateKeyToAccount(process.env.WALLET_PRIVATE_KEY as `0x${string}`),
  depositWei: 10n ** 18n, // what one deposit sends: 1 LCAI
  onDeposit: (d) => console.log(`deposited ${d.value} wei in ${d.hash}`),
});
```

The deposit is `depositWei`, or the 402's minimum (one job's fee) when `depositWei` is not set. Before sending anything, the SDK checks the 402 against the network it was given: the chain id, the wallet (the key must be this wallet's), and the contract (this network's JobRegistry). A 402 that fails a check, or asks for more than `depositWei`, is not paid: it comes back as a 402 with the reason at the start of `error.message`. A `spend_cap_exceeded` 402 comes back as it is.

The delegate and the fee come from the API: the SDK trusts the API it talks to for those, as it trusts it with your key. Set `depositWei` to bound what one 402 can make it send.

Each 402 pays its own deposit, one transaction after the other. Calls made together before the first deposit lands each deposit `depositWei`; what one of them did not need stays in the prepaid balance, and `withdrawBalance` on the JobRegistry takes it back.

## Pay per call (experimental)

> **Experimental.** This mode, its options and LightChain's `prepaid-debit` scheme may change in any release. It uses the [x402](https://x402.org) v2 HTTP headers, but LightChain's own payment scheme: standard x402 clients can't pay it. Use this SDK.

With `payment: "per-call"`, the SDK pays each call from the account's own prepaid balance with a signed debit authorization. The account authorizes no delegate and sends no transaction per call. The SDK never deposits in this mode: fund the balance yourself with `lc.deposit(value)`. When it can't cover a call, the call fails with `402` `insufficient_funds`: deposit again and retry. It needs `account`. `apiKey` is optional: without one, the call goes out with no key at all.

```ts
import OpenAI from "openai";
import { privateKeyToAccount } from "viem/accounts";
import { Lightchain, type LightchainJob } from "@lightchainai/sdk";

const lc = new Lightchain({
  network: "testnet",
  account: privateKeyToAccount(process.env.WALLET_PRIVATE_KEY as `0x${string}`),
  payment: "per-call",
  maxPaymentWei: 5n * 10n ** 16n, // required: the most one call may pay (0.05 LCAI; testnet charges 0.02 a job)
  // apiKey: process.env.LIGHTCHAIN_API_KEY, // optional: without it, no key at all
  onPayment: (p) => console.log(`settled in ${p.hash}, ${p.amount} wei debited`),
});

await lc.deposit(10n ** 18n); // fund the prepaid balance, and again when it runs out; it authorizes nobody

const openai = new OpenAI({ baseURL: lc.baseURL, apiKey: lc.apiKey, fetch: lc.fetch });
const completion = await openai.chat.completions.create({
  model: "gemma4:e2b",
  messages: [{ role: "user", content: "Say hello in five words." }],
});
console.log((completion as unknown as { lightchain: LightchainJob }).lightchain.tx_hash); // the settlement
```

On a `402` whose `accepts` lists the `prepaid-debit` requirements, `lc.fetch` signs an EIP-712 debit authorization with the account: capped at the requirements' `amount` (one job's fee), valid until now + `maxTimeoutSeconds`, with a random 32-byte nonce. It sends the request again with the authorization in the `PAYMENT-SIGNATURE` header. The API settles it before it answers: one JobRegistry transaction submits the job and debits the fee from the account's balance. The completion's `lightchain.tx_hash` is that settlement transaction, and `onPayment` gets it with the fee debited, from the `PAYMENT-RESPONSE` header.

Before signing, the SDK checks the requirements against the network it was given: `network` is `eip155:<chainId>`, `asset` is the network's JobRegistry, the signing domain is `LightChain JobRegistry` version `1`, `payTo` and `facilitatorAddress` are addresses, `maxTimeoutSeconds` is between 1 and 600, and `amount` is at most `maxPaymentWei`. Requirements that fail a check are not signed: the 402 comes back with the reason at the start of `error.message`. So does a 402 that offers only the delegate way (an API that takes no per-call payments).

- **No `apiKey`, no key at all.** `lc.fetch` drops the `Authorization` header, and `lc.apiKey` is a placeholder for the OpenAI SDK, which insists on one. The API answers every call `402` with the per-call requirements alone, the SDK pays it, and the account is held, as payer, to the API's per-payer limits instead of a key's: by default 30 requests a minute and one call in flight.
- **With a key,** `lc.fetch` sends it on every call: it authenticates the call and holds it to the API's limits for that key. A key whose wallet has a delegate gets no 402, so the SDK pays only the calls the API asks it to pay.
- **The modes do not mix.** Per-call mode never sends `depositAndAuthorize`, and the default mode never signs a per-call payment.
- **A refused payment comes back as the API answered it** (for example `402` `insufficient_funds`, or `invalid_prepaid_debit_payload_expired`), with the reason as `error.code`. The SDK does not pay it again. The Developer API's Payment page lists the codes and what to do about each.

### From a browser wallet

In a web page, the visitor's wallet signs each payment instead of a key in your code. Give `account` the wallet's address as a viem JSON-RPC account, and `transport` the wallet. Every paid call then asks the wallet for one signature (`eth_signTypedData_v4`). It sends no transaction, costs no gas, and the payment is the same one a local key signs.

```ts
import OpenAI from "openai";
import { custom } from "viem";
import { Lightchain } from "@lightchainai/sdk";

const [address] = await window.ethereum.request({ method: "eth_requestAccounts" });
const lc = new Lightchain({
  network: "testnet",
  account: { address, type: "json-rpc" },
  transport: custom(window.ethereum), // the wallet: it signs each payment
  payment: "per-call",
  maxPaymentWei: 5n * 10n ** 16n,
});

const openai = new OpenAI({ baseURL: lc.baseURL, apiKey: lc.apiKey, fetch: lc.fetch, dangerouslyAllowBrowser: true });
```

- **Put the wallet on the network's chain first** (testnet `8200`, mainnet `9200`), with `wallet_switchEthereumChain`, or `wallet_addEthereumChain` for a wallet that doesn't know it. Wallets such as MetaMask refuse to sign typed data for a chain other than the one they are on.
- **A rejected signature** comes back as the 402, its `error.message` starting `Not paid by the SDK: User rejected the request.`
- **The authorization's clock starts when the 402 arrives,** not when the visitor approves: a signature approved more than `maxTimeoutSeconds` later is refused `invalid_prepaid_debit_payload_expired`.
- **One address per client.** The address is fixed when the client is made: when the visitor switches accounts, make a new `Lightchain`. Its chain reads, such as `getBalance`, go through the wallet too.
- **Not a smart account.** The JobRegistry takes only an ECDSA signature by the payer's own key, which a smart account can't make.

## Agents (experimental, Testnet)

An agent is a contract with a `.lcai` name, a model and a prepaid balance. The SDK resolves it from chain, calls its tools paying per call, and checks the answer against chain without trusting the agent's gateway:

```ts
import { privateKeyToAccount } from "viem/accounts";
import { Lightchain, networks, resolveAgent, defaultResolveDeps, callAgent, callDeps, verifyCall } from "@lightchainai/sdk";

const lc = new Lightchain({
  network: "testnet",
  payment: "per-call",
  account: privateKeyToAccount(process.env.WALLET_PRIVATE_KEY as `0x${string}`),
  maxPaymentWei: 5n * 10n ** 16n, // at most 0.05 LCAI per call
});
// once: await lc.deposit(10n ** 18n) — calls are paid from the prepaid balance

const agent = await resolveAgent("atlas.lcai", defaultResolveDeps(networks.testnet));
const result = await callAgent(agent, "summarise", { text: "…" }, callDeps(lc, agent));
console.log(result.answer ?? result.output);

const check = await verifyCall(agent, result, networks.testnet);
console.log(check.match, check.reasons); // true, []
```

- **`resolveAgent`** reads `AgentRegistry.resolve` and the agent's `manifest()`, refuses a paused or retired agent, and rejects a served agent card that disagrees with chain.
- **`callDeps(lc, agent)`** gives `callAgent` `lc.agentFetch(agent.address)`: it pays only a per-call x402 prepaid debit whose `payTo` is that agent, at most `maxPaymentWei`, bound to the exact request (a captured payment cannot pay for another request); it never deposits and never sends the API key.
- **`verifyCall`** checks the answer's hash against the job's on-chain commitment, that the job ran in the agent's own session, that the model, worker and session match the receipt, and that the job completed.
- **RPC trust:** with one RPC (the default) that RPC is trusted. Pass two or more independently run RPCs (`defaultResolveDeps(network, [rpcA, rpcB])`, `verifyCall(agent, result, network, [rpcA, rpcB])`) to require them to agree.
- Agents are on Testnet only: resolving an agent on Mainnet throws `AgentsNotDeployed`.

### Create an agent (testnet)

`createAgent` creates your own agent with its `.lcai` name, `enableGateway` lets the agent gateway serve it over MCP, x402 and A2A, and `registerAgentIdentity` gives it its ERC-8004 identity. The fees are read from chain (`quoteAgent`).

```ts
import { agentProfile, createAgent, enableGateway, registerAgentIdentity } from "@lightchainai/sdk";
import { parseEther } from "viem";

const profile = agentProfile({
  description: "Summarises what you give it.",
  tools: [{
    id: "summarise", name: "Summarise a text",
    description: "Summarise the text you are given in one sentence.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  }],
});
const budget = parseEther("1");
const { agent, endpoint } = await createAgent(lc, { label: "my-agent", tier: 1, model: "llama3-8b", profile, funding: budget });
await enableGateway(lc, agent, { budget });
const { agentId } = await registerAgentIdentity(lc, { agent: { label: "my-agent", address: agent } });
console.log(endpoint, agentId); // https://my-agent.agents.testnet.lightchain.ai
```

The repository's `npm run create-agent` runs the whole path from a wallet key, and `DRY_RUN=1` simulates it without sending anything. The guide, with the fees and the owner transactions explained: [Create an Agent](https://docs.lightchain.ai/docs/agents/create-an-agent).

### ERC-8004 reputation (testnet)

An agent registered on an ERC-8004 identity registry can be rated by the wallets that paid it. `giveFeedback` sends `ReputationRegistry.giveFeedback` from `lc`'s account (which must be the payer) with a `data:application/json;base64,` feedback file whose `proofOfPayment` is the x402 settlement, and its keccak256 as `feedbackHash`:

```ts
import { giveFeedback, paymentOf, readReputation } from "@lightchainai/sdk";

let settlement; // from the Lightchain option onPayment: (p) => { settlement = p }
const result = await callAgent(agent, "summarise", { text: "…" }, callDeps(lc, agent));
await giveFeedback(lc, {
  reputationRegistry, identityRegistry, agentId: 22n, // the deployment's addresses and the agent's id
  value: 90, valueDecimals: 0, tag1: "starred",
  payment: paymentOf(result, settlement, lc.address!),
});
const { count, summaryValue, summaryValueDecimals } = await readReputation(networks.testnet, {
  reputationRegistry, agentId: 22n, clients: [lc.address!],
});
```

On Testnet the registry addresses are `networks.testnet.erc8004.identityRegistry` and `.reputationRegistry`; for another deployment, pass the ones it publishes. `getSummary` sums only the `clients` you name; count a client only if its `proofOfPayment.txHash` is a real settlement to the agent. The agent's gateway serves its registration file at `https://<label>.<agentsDomain>/.well-known/agent-registration.json`.

## Members

| Mode | `apiKey` | `account` |
| --- | --- | --- |
| default (`payment: "delegate"`) | required | optional: with it, `fetch` tops up the balance on a 402 (`depositWei`, `onDeposit`) |
| `payment: "per-call"` (experimental) | optional: without it, no key is sent | required: it signs each payment and never deposits (`maxPaymentWei`, required, `onPayment`) |

The constructor throws on any other combination, and on an option the mode would ignore.

| Member | Does |
| --- | --- |
| `new Lightchain({ network, apiKey, account?, payment?, ..., fetch?, transport? })` | `network` is `"mainnet"`, `"testnet"`, or your own `Network` (a devnet). The other options are in the table above. |
| `fetch` | `fetch` that sends `Authorization: Bearer <apiKey>` to the network's API (and to no other host) and, given an `account`, pays a `402` the way `payment` says and sends the request again, once. Give it to the OpenAI SDK. |
| `baseURL`, `apiKey` | The OpenAI SDK's `baseURL` (the network's `/v1`) and `apiKey`. |
| `getBalance(delegate?)` | The account's prepaid balance; with `delegate`, also whether it is authorized and its remaining allowance. Needs `account`. |
| `deposit(value)` | Adds `value` to the account's prepaid balance and authorizes nobody: what per-call payments pay from. Needs `account`. |
| `depositAndAuthorize(delegate, value)` | Adds `value` to the balance, authorizes `delegate` (the API's signer) and raises its allowance by `value`. Needs `account`. |
| `sendContract(name, { to, data, value? })` | Sends an encoded contract call from the account, after any earlier transaction of this client; resolves with the hash once it succeeded. Needs `account`. |
| `address`, `network` | The account's address, if any, and the endpoints in use. |

`deposit` and `depositAndAuthorize` resolve with the transaction hash once it succeeded on chain.

## Networks

`networks` holds the published endpoints and addresses; `jobRegistryAbi` holds the JobRegistry functions the SDK calls, cut from the compiled contracts.

| | Chain | API (`apiUrl`) | RPC | JobRegistry |
| --- | --- | --- | --- | --- |
| `mainnet` | 9200 | `https://chat-api.mainnet.lightchain.ai` | `https://rpc.mainnet.lightchain.ai` | `0xfB15F90298e4CcD7106E76fFB5e520315cC42B0b` |
| `testnet` | 8200 | `https://chat-api.testnet.lightchain.ai` | `https://rpc.testnet.lightchain.ai` | `0xD09482621a7D7df81E69fDB8F14961c0BfbaF63D` |

Both networks serve the same Developer API: API keys and paying per call with LCAI from the prepaid balance.

## Development

```sh
npm install
npm test            # unit tests against recorded devnet answers (Node >= 22.18)
npm run typecheck
npm run build       # dist/
npm run abi -- IJobRegistry.json   # regenerate src/abi.ts from the JobRegistry's ABI, after the contracts change
npm run openapi     # refresh test/fixtures/openapi.json from the API testnet serves
WALLET_PRIVATE_KEY=0x... npm run acceptance   # a fresh wallet: the key alone gets its 402, then account pays it; see scripts/acceptance.ts
WALLET_PRIVATE_KEY=0x... LIGHTCHAIN_MODEL=gemma4:e2b npm run acceptance:per-call   # per-call mode with no key; see scripts/acceptance-per-call.ts
FUNDER_PRIVATE_KEY=0x... LIGHTCHAIN_MODEL=gemma4:e2b npm run acceptance:per-call:fresh   # the same, from a fresh wallet FUNDER_PRIVATE_KEY funds
WALLET_PRIVATE_KEY=0x... npm run acceptance:pool   # streaming, and two interleaved conversations in one pooled session
npm run build && npm run pack:check   # the tarball npm would publish: its files, its exports, the README's examples against its types
FUNDER_PRIVATE_KEY=0x... LIGHTCHAIN_FUND_WEI=2500000000000000000 npm run acceptance:create-agent:fresh   # the Create an Agent guide end to end; see scripts/acceptance-create-agent.ts
```

The fixtures in `test/fixtures` were recorded from a local devnet with Foundry's publicly known test account 7. The per-call tests sign the scheme's test vectors (`test/fixtures/x402-vectors.json`) byte for byte, with Foundry's test account 3, as a local key and through a stand-in browser wallet. Never use either key on a real network.

CI (`.github/workflows/ci.yml`) typechecks, builds, tests and runs `pack:check` on every pull request and every push to `main`. `acceptance.yml` runs `acceptance:pool`, then `acceptance:per-call:fresh`, against testnet every night at 03:17 UTC; `acceptance:create-agent:fresh` every Monday at 04:41 UTC (it creates a new agent, about 1.5 LCAI a run); and all three on demand from the Actions tab. It pays from the wallet in the `TESTNET_WALLET_PRIVATE_KEY` secret, which needs testnet LCAI. `acceptance:per-call:fresh` (`scripts/fresh-wallet.ts`) runs `acceptance:per-call` with a wallet made for that run, which the secret's wallet funds and which sends what it has left back: `acceptance:per-call` needs a wallet that never authorized a delegate. Each run's log is kept as an artifact.
