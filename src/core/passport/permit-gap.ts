// Кандидат ID: C.1.11.02 (закрепить в реестре на этапе 8 плана фазы 1).
//
// Единая (чистая, без БД) проверка Permit-ов для одного участника (A38, A39).
// Раньше те же правила были написаны дважды в matching.ts (matchTask и
// getCandidates). Теперь их вызывают matchTask, getCandidates и
// CoordinatorCapabilityProfile; расхождение правил между потребителями
// исключено. Загрузка строк из БД остаётся на стороне потребителя.
//
// Правила для каждого permit_id по порядку, возвращается ПЕРВЫЙ gap:
//   1. нет ни одной записи участника        → permitStatus 'absent'
//   2. есть active-запись                   → смотрим effective valid_until:
//        истёк                              → 'expired'
//        не истёк / бессрочный              → permit покрыт
//   3. нет active, но есть expired          → 'expired'
//   4. иначе (только revoked)               → 'revoked'
// Effective valid_until = min(participant_permits.valid_until, permits.valid_until).
// Строки ожидаются отсортированными от новых к старым (created_at DESC);
// при нескольких active берётся первая.

import type { MatchGap } from './types.js';

/** Строка participant_permits + valid_until самого справочника permits. */
export interface PermitGapRow {
  permit_id: string;
  status: string;
  valid_until: Date | null;
  permit_valid_until: Date | null;
}

export function pickEffectiveValidUntil(
  ppValidUntil: Date | null,
  permitValidUntil: Date | null,
): Date | null {
  if (ppValidUntil === null && permitValidUntil === null) {return null;}
  if (ppValidUntil === null) {return permitValidUntil;}
  if (permitValidUntil === null) {return ppValidUntil;}
  return ppValidUntil.getTime() < permitValidUntil.getTime()
    ? ppValidUntil
    : permitValidUntil;
}

function permitGap(
  permitId: string,
  permitStatus: 'absent' | 'expired' | 'revoked',
): MatchGap {
  return {
    atomId: null,
    permitId,
    role: 'executor',
    missingDimensions: [],
    critical: true,
    reason: 'missing_permit',
    permitStatus,
  };
}

/**
 * Первый не покрытый permit участника или null, если покрыты все.
 * `rows` — строки ТОЛЬКО этого участника; `nowMs` — Date.now() вызывающего.
 */
export function evaluatePermitGap(
  permitIds: readonly string[],
  rows: readonly PermitGapRow[],
  nowMs: number,
): MatchGap | null {
  for (const pid of permitIds) {
    const candidates = rows.filter((r) => r.permit_id === pid);

    if (candidates.length === 0) {
      return permitGap(pid, 'absent');
    }

    const active = candidates.find((c) => c.status === 'active');
    if (active) {
      const effective = pickEffectiveValidUntil(active.valid_until, active.permit_valid_until);
      if (effective !== null && effective.getTime() < nowMs) {
        return permitGap(pid, 'expired');
      }
      continue;
    }

    if (candidates.some((c) => c.status === 'expired')) {
      return permitGap(pid, 'expired');
    }

    return permitGap(pid, 'revoked');
  }

  return null;
}
