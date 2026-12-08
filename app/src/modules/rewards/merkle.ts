// The reward tree lives in shared/merkle.ts (also used by the site); this module re-exports it for the engine.
export {
  buildRewardTree,
  REWARD_TREE_TYPES,
  type RewardMerkleTree,
  type RewardRow,
  rewardLeafHash,
  rewardProof,
} from '../../shared/merkle';
