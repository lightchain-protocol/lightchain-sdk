import type { Address } from 'viem';

/** Where one LightChain network's Developer API and contracts live. */
export type Network = {
  chainId: number;
  /** The Developer API's origin: key routes under /api, the OpenAI surface under /v1. */
  apiUrl: string;
  rpcUrl: string;
  /** The JobRegistry proxy: prepaid balances and delegate authorizations live there. */
  jobRegistry: Address;
  /** The AgentRegistry: resolves an agent label to its contract. Absent where agents are not deployed. */
  agentRegistry?: Address;
  /** The domain agents are served under: `<label>.<agentsDomain>`. */
  agentsDomain?: string;
  /** The AgentFactory: creates an agent, its `.lcai` name and its pointer in one transaction. */
  agentFactory?: Address;
  /**
   * The agent gateway's two on-chain identities, which an agent's owner authorizes as its
   * delegates in the JobRegistry (`enableGateway`): `submitKey` submits the agent's MCP jobs from
   * its prepaid balance, up to the allowance the owner gives it; `facilitator` settles x402
   * payments, debiting the payer, and is given allowance 0 over the agent's own balance.
   */
  agentsGateway?: { submitKey: Address; facilitator: Address };
};

export const networks = {
  mainnet: {
    chainId: 9200,
    apiUrl: 'https://chat-api.mainnet.lightchain.ai',
    rpcUrl: 'https://rpc.mainnet.lightchain.ai',
    jobRegistry: '0xfB15F90298e4CcD7106E76fFB5e520315cC42B0b',
  },
  testnet: {
    chainId: 8200,
    apiUrl: 'https://chat-api.testnet.lightchain.ai',
    rpcUrl: 'https://rpc.testnet.lightchain.ai',
    jobRegistry: '0xD09482621a7D7df81E69fDB8F14961c0BfbaF63D',
    agentRegistry: '0x7c57CaB39Ec3b415f8ECCd5C097D0dbd82e37E54',
    agentsDomain: 'agents.testnet.lightchain.ai',
    agentFactory: '0xC199C2983D8963e9739857658b8680F64dbe7a17',
    agentsGateway: {
      submitKey: '0xa2C01b661F9a87e9e270f4ADcF7042A800bcd58d',
      facilitator: '0xa45CdF29b021c6c5687Ef6A15CB4049b550130E1',
    },
  },
} as const satisfies Record<string, Network>;
