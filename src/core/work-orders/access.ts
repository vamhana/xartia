// Фаза 4, этап 5 — кто читает наряд смены и пометки своего плана.
// Кандидат ID: C.0.44.08.

import { query } from '../../lib/db.js';
import { getEffectiveRoles } from '../../security/rbac.js';
import { Role, ROLE_HIERARCHY } from '../roles.js';
import type { UUID } from '../types.js';
import { runner } from '../work-cells/tx.js';

import type { ReconfirmReason } from './rules.js';
import { openReasons } from './sources.js';

/** Координатор текущего ростера смены, архитектор или совет. */
export async function canManageShift(shiftId: UUID, actorId: UUID): Promise<boolean> {
  const roles = await getEffectiveRoles(actorId);
  if (roles.some((r) => ROLE_HIERARCHY[r]?.includes(Role.COORDINATOR))) { return true; }
  return (await query(
    `SELECT 1 FROM roster_positions rp JOIN roster_versions v ON v.id = rp.roster_version_id
      WHERE v.shift_id = $1 AND rp.participant_id = $2 AND rp.position_key = 'coordinator'
        AND v.version = (SELECT max(x.version) FROM roster_versions x WHERE x.shift_id = $1)
      LIMIT 1`,
    [shiftId, actorId],
  )).length > 0;
}

/** Участник текущего ростера смены, архитектор или совет. */
export async function canReadWorkOrder(shiftId: UUID, actorId: UUID): Promise<boolean> {
  const roles = await getEffectiveRoles(actorId);
  if (roles.some((r) => ROLE_HIERARCHY[r]?.includes(Role.COORDINATOR))) { return true; }
  return (await query(
    `SELECT 1 FROM roster_positions rp JOIN roster_versions v ON v.id = rp.roster_version_id
      WHERE v.shift_id = $1 AND rp.participant_id = $2
        AND v.version = (SELECT max(x.version) FROM roster_versions x WHERE x.shift_id = $1)
      LIMIT 1`,
    [shiftId, actorId],
  )).length > 0;
}

export interface PlanIssue { shiftId: UUID; reasons: ReconfirmReason[] }

/** Почему собственный план на дату нельзя подтвердить. Пусто: расхождений с источниками нет. */
export async function listPlanIssues(participantId: UUID, date: string): Promise<PlanIssue[]> {
  const rows = await query<{ plan_id: string; shift_id: string }>(
    `SELECT DISTINCT p.id AS plan_id, b.shift_id FROM participant_day_plans p
       JOIN participant_day_blocks b ON b.day_plan_id = p.id AND b.shift_id IS NOT NULL
      WHERE p.participant_id = $1 AND p.date = $2::date AND p.status <> 'closed' ORDER BY 2`,
    [participantId, date],
  );
  const issues: PlanIssue[] = [];
  for (const r of rows) {
    const reasons = await openReasons(runner(), r.plan_id, r.shift_id);
    if (reasons.length > 0) { issues.push({ shiftId: r.shift_id as UUID, reasons }); }
  }
  return issues;
}
