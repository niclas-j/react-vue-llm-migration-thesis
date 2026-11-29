export interface Budgets {
  n: number;
  m: number;
  usedN: number;
  usedM: number;
}

export type RoundClass = "statisch" | "assertion";

export interface RoundInput {
  typecheckOk: boolean;
  missingCount: number;
  execError: boolean;
  assertionPass: boolean;
}

export interface RoundClassification {
  klasse: RoundClass;
  assertionPhaseReached: boolean;
  pass: boolean;
}

export function initBudgets(capN: number, capM: number): Budgets {
  return { n: capN, m: capM, usedN: 0, usedM: 0 };
}

export function canContinue(budget: Budgets): boolean {
  return budget.n > 0 && budget.m > 0;
}

export function spendCall(budget: Budgets): Budgets {
  return { ...budget, n: budget.n - 1, usedN: budget.usedN + 1 };
}

export function spendTest(budget: Budgets): Budgets {
  return { ...budget, m: budget.m - 1, usedM: budget.usedM + 1 };
}

export function nSaturated(budget: Budgets): boolean {
  return budget.n <= 0;
}

export function mSaturated(budget: Budgets): boolean {
  return budget.m <= 0;
}

export function classifyRound(input: RoundInput): RoundClassification {
  if (!input.typecheckOk || input.missingCount > 0 || input.execError)
    return { klasse: "statisch", assertionPhaseReached: false, pass: false };
  return { klasse: "assertion", assertionPhaseReached: true, pass: input.assertionPass };
}
