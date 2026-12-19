import { parseAbi } from 'viem';

export const agentRegistryAbi = parseAbi([
  'function resolve(string label) view returns (address owner, address agent)',
]);

export const agentContractAbi = parseAbi([
  'function manifest() view returns (bytes profileBytes, (address owner, address guardian, bytes32 modelId, uint256 balance, uint256 registryBalance, bool paused, bool retired, uint32 profileVersion, bytes32 profileHash, (uint128 dailyCap, uint96 deliveryBounty, uint32 tickInterval, uint96 tickBounty) policy, uint64 lastTick, uint256 spentToday) live)',
]);
