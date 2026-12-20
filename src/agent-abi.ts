import { parseAbi } from 'viem';

export const agentRegistryAbi = parseAbi([
  'function resolve(string label) view returns (address owner, address agent)',
  'function priceOf(string label) view returns (uint256)',
  'function available(string label) view returns (bool)',
]);

/** The AgentFactory calls `createAgent` makes and reads (AgentFactory.sol). */
export const agentFactoryAbi = parseAbi([
  'struct Policy { uint128 dailyCap; uint96 deliveryBounty; uint32 tickInterval; uint96 tickBounty; }',
  'struct CreateParams { address owner; address guardian; bytes32 modelId; Policy policy; bytes profile; string label; uint256 version; uint8 tier; }',
  'function createAgent(CreateParams p, bytes32 salt) payable returns (address agent)',
  'function agentTier(uint8 tier) view returns ((uint128 activationFee, uint8 minModelTier, bool enabled))',
  'function modelTierOf(bytes32 modelId) view returns (uint8)',
  'function predictAgentAddress(address creator, bytes32 salt, uint256 version) view returns (address)',
  'event AgentCreated(address indexed agent, address indexed owner, uint256 indexed version, bytes32 salt, string label, uint256 funded, uint8 tier, uint256 activationFee)',
]);

/** The owner calls `enableGateway` sends to an agent (IAgent.sol). */
export const agentOwnerAbi = parseAbi([
  'struct DelegateBudget { uint128 perPeriod; uint64 period; uint64 periodStart; }',
  'function setDelegate(address delegate, bool authorized, uint256 allowance, DelegateBudget budget)',
  'function fundRegistry(uint256 amount)',
]);

export const agentContractAbi = parseAbi([
  'function manifest() view returns (bytes profileBytes, (address owner, address guardian, bytes32 modelId, uint256 balance, uint256 registryBalance, bool paused, bool retired, uint32 profileVersion, bytes32 profileHash, (uint128 dailyCap, uint96 deliveryBounty, uint32 tickInterval, uint96 tickBounty) policy, uint64 lastTick, uint256 spentToday) live)',
]);

export const jobRegistryReadAbi = parseAbi([
  'function getJob(uint256 jobId) view returns ((uint256 sessionId, address worker, uint8 state, uint256 escrowedFee, bytes32 promptBlobHash, bytes32 responseBlobHash, uint256 submittedAt, uint256 ackTimestamp, uint256 completedAt, uint256 deadline, address disputeFiler, uint256 disputeBond, bytes32 reExecutionBlobHash, uint256 similarityScore, uint256 disputeCreatedAt, bytes32 responseCiphertextHash, uint256 submitBlockNumber, uint256 completionBlockNumber) job)',
  'function getSession(uint256 sessionId) view returns ((address user, bytes32 modelId, address worker, uint8 status, bytes encWorkerKey, bytes encDisputerKey, uint256 jobCount, uint256 lastActivityAt, uint256 reassignCount, uint256 deposit, address[] excludedWorkers) session)',
]);
