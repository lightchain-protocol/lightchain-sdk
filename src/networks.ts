import type { Address } from 'viem';

/** Where one LightChain network's Developer API and contracts live. */
export type Network = {
  chainId: number;
  /** The Developer API's origin: key routes under /api, the OpenAI surface under /v1. */
  apiUrl: string;
  rpcUrl: string;
  /** The JobRegistry proxy: prepaid balances and delegate authorizations live there. */
  jobRegistry: Address;
  /** The AgentRegistry: resolves an agent label to its contract. */
  agentRegistry: Address;
  /** The domain agents are served under: `<label>.<agentsDomain>`. */
  agentsDomain: string;
};

export const networks = {
  mainnet: {
    chainId: 9200,
    apiUrl: 'https://chat-api.mainnet.lightchain.ai',
    rpcUrl: 'https://rpc.mainnet.lightchain.ai',
    jobRegistry: '0xfB15F90298e4CcD7106E76fFB5e520315cC42B0b',
    // TODO: mainnet AgentRegistry
    agentRegistry: '0x0000000000000000000000000000000000000000',
    agentsDomain: 'agents.lightchain.ai',
  },
  testnet: {
    chainId: 8200,
    apiUrl: 'https://chat-api.testnet.lightchain.ai',
    rpcUrl: 'https://rpc.testnet.lightchain.ai',
    jobRegistry: '0xD09482621a7D7df81E69fDB8F14961c0BfbaF63D',
    agentRegistry: '0x7c57CaB39Ec3b415f8ECCd5C097D0dbd82e37E54',
    agentsDomain: 'agents.testnet.lightchain.ai',
  },
} as const satisfies Record<string, Network>;
