// Фаза 3 — контракт проверки пригодности координатора (eligibility gate) и «закрытая» реализация по умолчанию.
// Контракт описан в phase-3-domain-decisions.md §3.6: результат оборачивает профиль Фазы 1 (три статуса)
// в семь статусов ТЗ §8.1. Настоящую проверку реализует этап 4; до него единственная боевая реализация
// «закрытая»: она никого не признаёт пригодным, поэтому мандат Coordinator нельзя выдать в обход проверки.
// Кандидат ID: C.0.05.04 (закрепить в реестре на этапе 7 плана Фазы 3).

import type { PoolClient } from 'pg';

import type { ISODateTime, UUID } from '../types.js';

import type { CoordinatorMandateScope } from './coordinator-mandate-scope.js';

/** Семь статусов результата (ТЗ §8.1). Только `eligible` разрешает выдачу и принятие мандата. */
export type EligibilityStatus =
  | 'eligible' | 'ineligible' | 'needs_review' | 'stale'
  | 'scope_mismatch' | 'conflict' | 'load_exceeded';

export interface EligibilityReason {
  code: string;
  [detail: string]: unknown;
}

export interface EligibilityDecision {
  status: EligibilityStatus;
  /** Все причины, а не только первая. */
  reasons: EligibilityReason[];
  evaluatedAt: ISODateTime;
  /** Снимок оснований решения (профиль, источники): пишется в историю мандата неизменяемо. */
  snapshot: Record<string, unknown>;
}

export interface EligibilityRequest {
  participantId: UUID;
  scope: CoordinatorMandateScope;
  at: Date;
  /** Транзакция вызывающего, если проверка идёт внутри неё. */
  client?: PoolClient;
}

export interface CoordinatorEligibilityGate {
  evaluate(request: EligibilityRequest): Promise<EligibilityDecision>;
}

/**
 * Закрытая проверка: всегда `needs_review` с причиной `eligibility_gate_not_implemented`.
 * Честный ответ вместо молчаливого допуска, пока этап 4 не подключил настоящий gate.
 */
export const closedEligibilityGate: CoordinatorEligibilityGate = {
  evaluate(request: EligibilityRequest): Promise<EligibilityDecision> {
    return Promise.resolve({
      status: 'needs_review',
      reasons: [{ code: 'eligibility_gate_not_implemented' }],
      evaluatedAt: request.at.toISOString(),
      snapshot: { gate: 'closed' },
    });
  },
};
