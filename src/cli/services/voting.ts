/**
 * Voting rules for hive-mind. The denominator is always everyone who was asked,
 * so a voter who never answers can block a decision but never help one pass.
 */

export const VOTING_RULES = ['majority', 'two-thirds', 'unanimous'] as const;
export type VotingRule = (typeof VOTING_RULES)[number];

/** Every other name, including the older algorithm names, has always meant a simple majority. */
export function toVotingRule(name: unknown): VotingRule {
  return VOTING_RULES.includes(name as VotingRule) ? (name as VotingRule) : 'majority';
}

export function votesNeeded(rule: VotingRule, voters: number): number {
  if (rule === 'unanimous') return voters;
  if (rule === 'two-thirds') return Math.ceil((voters * 2) / 3);
  return Math.floor(voters / 2) + 1;
}

export interface Decision {
  /** `no-decision` once no option can reach the number of votes needed. */
  status: 'decided' | 'no-decision' | 'pending';
  winner?: string;
}

export function decide(rule: VotingRule, tally: Record<string, number>, voters: number): Decision {
  const needed = votesNeeded(rule, voters);
  const winner = Object.keys(tally).find((option) => voters > 0 && tally[option] >= needed);
  if (winner !== undefined) return { status: 'decided', winner };
  const outstanding = voters - Object.values(tally).reduce((sum, n) => sum + n, 0);
  const reachable = Object.values(tally).some((n) => n + outstanding >= needed);
  return { status: voters > 0 && reachable ? 'pending' : 'no-decision' };
}
