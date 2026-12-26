// Фаза 3, этап 4а — настоящая проверка пригодности координатора (phase-3-domain-decisions.md §3.6).
// Только чтение: собирает факты и отдаёт их чистым правилам. К выдаче и принятию подключается на этапе 4б;
// там же слой API обязан фиксировать доступ к чужому паспорту (как matchTask).
// Кандидат ID: C.0.05.11 (закрепить в реестре на этапе 7 плана Фазы 3).

import type { PoolClient } from 'pg';

import { transaction } from '../../lib/db.js';
import { buildCoordinatorCapabilityProfile } from '../passport/coordinator-capability-profile-loader.js';

import type {
  CoordinatorEligibilityGate,
  EligibilityDecision,
  EligibilityReason,
  EligibilityRequest,
} from './coordinator-eligibility-contract.js';
import { decideEligibility } from './coordinator-eligibility-rules.js';
import { COORDINATOR_TERM_HOURS } from './coordinator-mandate-rules.js';
import { latestDirectionDecision, type DirectionDecision } from './direction-decisions.js';
import { hasConflict } from './entity.js';

async function scopeProblems(
  client: PoolClient, request: EligibilityRequest, decision: DirectionDecision | null,
): Promise<EligibilityReason[]> {
  const { directionId, zoneId, cells } = request.scope;
  const problems: EligibilityReason[] = [];
  const direction = (await client.query<{ zone_exclusive: string[]; zone_shared: string[]; status: string }>(
    'SELECT zone_exclusive, zone_shared, status FROM directions WHERE id = $1', [directionId],
  )).rows[0];
  if (!direction || direction.status !== 'active') { problems.push({ code: 'direction_not_active' }); }
  if (!decision) {
    problems.push({ code: 'zone_decision_not_found', zoneId });
  } else if (direction) {
    const zone = decision.competenceKind === 'exclusive' ? direction.zone_exclusive : direction.zone_shared;
    if (!decision.zoneTopics.every((t) => zone.includes(t))) { problems.push({ code: 'zone_outside_zpo', zoneId }); }
  }
  const checks = [
    { ids: cells.legacyCellIds, code: 'legacy_cell_outside_scope', sql: 'SELECT id FROM cells WHERE id = ANY($1) AND direction_id = $2' },
    { ids: cells.workCellIds, code: 'work_cell_outside_scope', sql: `SELECT id FROM work_cells WHERE id = ANY($1) AND direction_id = $2 AND status = 'active'` },
  ];
  for (const check of checks) {
    if (check.ids.length === 0) { continue; }
    const found = new Set((await client.query<{ id: string }>(check.sql, [check.ids, directionId])).rows.map((r) => r.id));
    for (const cellId of check.ids) {
      if (!found.has(cellId)) { problems.push({ code: check.code, cellId }); }
    }
  }
  return problems;
}

async function evaluateWith(client: PoolClient, request: EligibilityRequest): Promise<EligibilityDecision> {
  const { participantId, scope, at } = request;
  const decision = await latestDirectionDecision(client, scope.directionId, scope.zoneId);
  const problems = await scopeProblems(client, request, decision);

  const active = (await client.query<{ function: string }>(
    `SELECT function FROM mandates WHERE holder_id = $1 AND status = 'active' AND expires_at > $2`,
    [participantId, at.toISOString()],
  )).rows;
  const conflicts = active
    .filter((m) => hasConflict(m.function, 'COORDINATOR'))
    .map((m) => ({ code: 'role_conflict', function: m.function }));

  const profile = decision
    ? await buildCoordinatorCapabilityProfile({
      zoneId: decision.zoneId,
      requirements: decision.requirements,
      permitIds: decision.permitIds,
      directionDecisionRefs: [decision.id],
    }, participantId, { client })
    : null;

  // Известная доступность: есть хотя бы один личный план на дни будущего срока мандата. Только факт наличия.
  const until = new Date(at.getTime() + COORDINATOR_TERM_HOURS * 3_600_000);
  const plan = (await client.query<{ date: string }>(
    `SELECT date::text AS date FROM participant_day_plans
      WHERE participant_id = $1 AND date >= $2::date AND date <= $3::date ORDER BY date LIMIT 1`,
    [participantId, at.toISOString().slice(0, 10), until.toISOString().slice(0, 10)],
  )).rows[0];

  const result = decideEligibility({ scopeProblems: problems, conflicts, profile, availabilityKnown: plan !== undefined });
  return {
    ...result,
    evaluatedAt: at.toISOString(),
    snapshot: {
      gate: 'coordinator-v1',
      decision: decision ? { id: decision.id, version: decision.version } : null,
      profile: profile ? { status: profile.status, sources: profile.sources } : null,
      availability: { state: plan ? 'known' : 'unknown', firstPlanDate: plan?.date ?? null },
    },
  };
}

export const coordinatorEligibilityGate: CoordinatorEligibilityGate = {
  evaluate(request) {
    return request.client
      ? evaluateWith(request.client, request)
      : transaction((client) => evaluateWith(client, request));
  },
};
