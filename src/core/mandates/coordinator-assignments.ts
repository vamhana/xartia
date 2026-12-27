// Фаза 3, этап 5 — назначения координатора на подготовку смены и покрытие сигналов, и читающий
// интерфейс обязанностей (phase-3-domain-decisions.md §3.7). Назначение не расширяет мандат.
// Права на создание и отмену проверяет слой API.
// Кандидат ID: C.0.05.16 (закрепить в реестре на этапе 7 плана Фазы 3).

import { query, transaction } from '../../lib/db.js';
import { logAction } from '../audit.js';
import { ConflictError, NotFoundError, ValidationError } from '../errors.js';
import { recordAccess } from '../passport/visibility.js';
import type { UUID } from '../types.js';
import { parseInstant, requireText, requireUuid } from '../work-cells/shift-rules.js';

import { ASSIGNMENT_KINDS, windowProblem, type AssignmentKind } from './coordinator-assignment-rules.js';
import type { CoordinatorEligibilityGate } from './coordinator-eligibility-contract.js';
import { coordinatorEligibilityGate } from './coordinator-eligibility.js';
import { parseCoordinatorMandateScope } from './coordinator-mandate-scope.js';

export interface CoordinatorAssignmentInput {
  mandateId: UUID;
  shiftId: UUID;
  kind: AssignmentKind;
  startsAt: string;
  endsAt: string;
  reason: string;
}

export interface CoordinatorObligation {
  kind: AssignmentKind | 'roster_position';
  shiftId: UUID;
  startsAt: string;
  endsAt: string;
  mandateId: UUID | null;
  assignmentId: UUID | null;
  /** Для roster_position: coordinator или worker_N. */
  positionKey: string | null;
}

export interface AssignmentDeps { gate: CoordinatorEligibilityGate }

interface ObligationRow {
  kind: CoordinatorObligation['kind']; shift_id: string; starts_at: Date; ends_at: Date;
  mandate_id: string | null; assignment_id: string | null; position_key: string | null;
}

// Действующие назначения (только при действующем мандате) и позиции в текущих ростерах смен.
const OBLIGATIONS_SQL = `
  SELECT a.kind, a.shift_id, a.starts_at, a.ends_at, a.mandate_id, a.id AS assignment_id, NULL AS position_key
    FROM coordinator_assignments a
    JOIN mandates m ON m.id = a.mandate_id AND m.status = 'active' AND m.expires_at > now()
    JOIN shifts s ON s.id = a.shift_id AND s.status <> 'cancelled'
   WHERE a.participant_id = $1 AND a.status = 'active' AND a.starts_at < $3 AND a.ends_at > $2
  UNION ALL
  SELECT 'roster_position', s.id, s.starts_at, s.ends_at, rp.mandate_id, NULL, rp.position_key
    FROM roster_positions rp
    JOIN roster_versions rv ON rv.id = rp.roster_version_id
    JOIN shifts s ON s.id = rv.shift_id AND s.status <> 'cancelled'
   WHERE rp.participant_id = $1 AND s.starts_at < $3 AND s.ends_at > $2
     AND rv.version = (SELECT max(v.version) FROM roster_versions v WHERE v.shift_id = s.id)
  ORDER BY 3, 4`;

function toObligation(r: ObligationRow): CoordinatorObligation {
  return {
    kind: r.kind, shiftId: r.shift_id, startsAt: r.starts_at.toISOString(), endsAt: r.ends_at.toISOString(),
    mandateId: r.mandate_id, assignmentId: r.assignment_id, positionKey: r.position_key,
  };
}

/** Известные обязанности участника, пересекающие интервал. Только факты, без оценки нагрузки. */
export async function listCoordinatorObligations(
  participantId: UUID, from: string, to: string,
): Promise<CoordinatorObligation[]> {
  const pid = requireUuid(participantId, 'participantId');
  const a = parseInstant(from, 'from');
  const b = parseInstant(to, 'to');
  if (b.getTime() <= a.getTime()) { throw new ValidationError('to должно быть позже from'); }
  return transaction(async (client) =>
    (await client.query<ObligationRow>(OBLIGATIONS_SQL, [pid, a.toISOString(), b.toISOString()])).rows.map(toObligation));
}

/** Держатель мандата или назначения: нужен слою API для проверки прав. */
export async function coordinatorHolderOf(source: 'mandate' | 'assignment', id: UUID): Promise<UUID | null> {
  const sql = source === 'mandate'
    ? `SELECT holder_id AS holder FROM mandates WHERE id = $1 AND function = 'COORDINATOR'`
    : 'SELECT participant_id AS holder FROM coordinator_assignments WHERE id = $1';
  return (await query<{ holder: string }>(sql, [id]))[0]?.holder ?? null;
}

export async function createCoordinatorAssignment(
  input: CoordinatorAssignmentInput, actorId: UUID,
  deps: AssignmentDeps = { gate: coordinatorEligibilityGate },
): Promise<{ id: UUID }> {
  const mandateId = requireUuid(input.mandateId, 'mandateId');
  const shiftId = requireUuid(input.shiftId, 'shiftId');
  const reason = requireText(input.reason, 'reason');
  if (!(ASSIGNMENT_KINDS as readonly string[]).includes(input.kind)) {
    throw new ValidationError(`kind: ${ASSIGNMENT_KINDS.join(' или ')}`);
  }
  const window = { startsAt: parseInstant(input.startsAt, 'startsAt'), endsAt: parseInstant(input.endsAt, 'endsAt') };

  const created = await transaction(async (client) => {
    const mandate = (await client.query<{ holder_id: string; scope: unknown }>(
      `SELECT holder_id, scope FROM mandates
        WHERE id = $1 AND function = 'COORDINATOR' AND status = 'active' AND expires_at > now() FOR SHARE`,
      [mandateId],
    )).rows[0];
    if (!mandate) { throw new NotFoundError('Действующий мандат Coordinator', mandateId); }
    // Та же блокировка участника, что у ростера: пересечения проверяются без гонок.
    await client.query('SELECT roster_lock_participants(ARRAY[$1]::uuid[])', [mandate.holder_id]);
    const shift = (await client.query<{ starts_at: Date; ends_at: Date }>(
      'SELECT starts_at, ends_at FROM shifts WHERE id = $1 FOR SHARE', [shiftId],
    )).rows[0];
    if (!shift) { throw new NotFoundError('Shift', shiftId); }
    const problem = windowProblem(input.kind, window, { startsAt: shift.starts_at, endsAt: shift.ends_at });
    if (problem) { throw new ConflictError(problem, { reason: problem }); }

    const busy = (await client.query<ObligationRow>(
      OBLIGATIONS_SQL, [mandate.holder_id, window.startsAt.toISOString(), window.endsAt.toISOString()],
    )).rows.map(toObligation)
      // Покрытие сигналов совместимо с собственной позицией координатора в той же смене.
      .filter((o) => !(input.kind === 'signal_coverage' && o.kind === 'roster_position'
        && o.shiftId === shiftId && o.positionKey === 'coordinator'));
    if (busy.length > 0) {
      throw new ConflictError('Окно пересекается с известными обязанностями участника', {
        reason: 'assignment_interval_overlap', obligations: busy,
      });
    }

    const decision = await deps.gate.evaluate({
      participantId: mandate.holder_id, scope: parseCoordinatorMandateScope(mandate.scope), at: new Date(), client,
    });
    await recordAccess(mandate.holder_id, actorId, 'task', 'coordinator_eligibility');
    if (decision.status !== 'eligible') {
      throw new ConflictError('Участник не прошёл проверку пригодности', {
        reason: 'coordinator_not_eligible', eligibility: { status: decision.status, reasons: decision.reasons },
      });
    }
    const row = (await client.query<{ id: string }>(
      `INSERT INTO coordinator_assignments (mandate_id, participant_id, kind, shift_id, starts_at, ends_at, reason, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [mandateId, mandate.holder_id, input.kind, shiftId, window.startsAt.toISOString(), window.endsAt.toISOString(), reason, actorId],
    ).catch((e: unknown) => {
      if (e instanceof Error && e.message.includes('coordinator_assignment_outside_mandate')) {
        throw new ConflictError('Смена и окно должны лежать внутри области и срока мандата', {
          reason: 'coordinator_assignment_outside_mandate',
        });
      }
      throw e;
    })).rows[0];
    if (!row) { throw new Error('assignment row missing after insert'); }
    return { id: row.id };
  });
  await logAction({
    actorId, actorType: 'participant', action: 'coordinator.assignment.create',
    entityType: 'coordinator_assignment', entityId: created.id,
    newValue: { mandate_id: mandateId, shift_id: shiftId, kind: input.kind },
  });
  return created;
}

export async function cancelCoordinatorAssignment(assignmentId: UUID, actorId: UUID, reason: string): Promise<void> {
  const id = requireUuid(assignmentId, 'assignmentId');
  const why = requireText(reason, 'reason');
  await transaction(async (client) => {
    const res = await client.query(
      `UPDATE coordinator_assignments
          SET status = 'cancelled', cancelled_by = $2, cancelled_at = now(), cancel_reason = $3
        WHERE id = $1 AND status = 'active'`,
      [id, actorId, why],
    );
    if (res.rowCount !== 1) { throw new NotFoundError('Действующее назначение координатора', id); }
  });
  await logAction({
    actorId, actorType: 'participant', action: 'coordinator.assignment.cancel',
    entityType: 'coordinator_assignment', entityId: id, newValue: { status: 'cancelled' },
  });
}
