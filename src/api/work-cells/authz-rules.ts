// Фаза 2, этап 6′-а — чистые правила временной авторизации для API рабочих ячеек.
//
// ВРЕМЕННЫЙ АДАПТЕР до мандатов Фазы 3 (решение владельца, 2026-12-16):
//   * запись (рабочая ячейка, смены) — только FIRST_ARCHITECT и COUNCIL_MEMBER;
//   * состав смены (changeRoster) — те же роли ИЛИ координатор этой версии ростера, но
//     координатор меняет только рабочие позиции worker_1…worker_5: позицию координатора
//     (в том числе замену самого себя) меняют только архитектор и совет;
//   * чтение — архитектор, совет и участник, занимающий позицию в любой версии ростера смены;
//   * подтверждение версии — любой авторизованный: ядро пропускает только координатора версии.
// Роль `cell_members.role_in_cell` нигде не используется и в мандат не превращается.
// Файл не обращается к БД: решение принимается по фактам, которые собирает authz.ts.

import { Role } from '../../core/roles.js';
import type { PositionKey } from '../../core/work-cells/roster-rules.js';

/** Роли, которым разрешена запись и любое чтение (временный адаптер до Фазы 3). */
export const WORK_CELL_ADMIN_ROLES: readonly Role[] = [Role.FIRST_ARCHITECT, Role.COUNCIL_MEMBER];

export function hasAdminRole(roles: readonly Role[]): boolean {
  return roles.some((r) => WORK_CELL_ADMIN_ROLES.includes(r));
}

export type RosterChangeVerdict =
  | { allowed: true; via: 'admin' | 'coordinator' }
  | { allowed: false; reason: 'not_authorized' | 'coordinator_position_requires_admin' };

export interface RosterChangeFacts {
  /** Участник — архитектор или член совета. */
  isAdmin: boolean;
  /** Участник стоит на позиции координатора той версии, на основе которой вносится изменение. */
  isCoordinator: boolean;
  /** Позиции, которые затрагивает запрос. */
  changedPositions: readonly PositionKey[];
}

export function decideRosterChange(facts: RosterChangeFacts): RosterChangeVerdict {
  if (facts.isAdmin) { return { allowed: true, via: 'admin' }; }
  if (!facts.isCoordinator) { return { allowed: false, reason: 'not_authorized' }; }
  if (facts.changedPositions.includes('coordinator')) {
    return { allowed: false, reason: 'coordinator_position_requires_admin' };
  }
  return { allowed: true, via: 'coordinator' };
}
