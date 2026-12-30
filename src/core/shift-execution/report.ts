// Фаза 5, этап 4 — отчёт конкретной смены (§8): воспроизводимый снимок фактов с версиями источников.
// Ничего не выводит из планового: фактические минуты только записанные; статусы задач не меняются.
// Из личных планов берутся только блоки этой смены.
// Кандидат ID: C.0.48.05.

import { getEffectiveRoles } from '../../security/rbac.js';
import { logAction } from '../audit.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../errors.js';
import { Role, ROLE_HIERARCHY } from '../roles.js';
import type { UUID } from '../types.js';
import { getCurrentRoster, lockShiftRoster } from '../work-cells/roster.js';
import { requireUuid } from '../work-cells/shift-rules.js';
import type { Run } from '../work-cells/tx.js';
import { tx, type Client } from '../work-orders/service.js';

export interface ShiftReport {
  id: UUID;
  shiftId: UUID;
  version: number;
  reason: string;
  builtBy: UUID;
  builtAt: string;
  snapshot: Record<string, unknown>;
}

const FINAL = ['closed', 'stopped', 'cancelled'];

interface Row { id: string; shift_id: string; version: number; reason: string; built_by: string; built_at: Date; snapshot: Record<string, unknown> }

const toReport = (r: Row): ShiftReport => ({
  id: r.id as UUID, shiftId: r.shift_id as UUID, version: r.version, reason: r.reason,
  builtBy: r.built_by as UUID, builtAt: r.built_at.toISOString(), snapshot: r.snapshot,
});

async function assertMay(client: Client, shiftId: string, actorId: string): Promise<void> {
  const roster = await getCurrentRoster(shiftId, { client });
  if (roster.positions.find((p) => p.positionKey === 'coordinator')?.participantId === actorId) { return; }
  const roles = await getEffectiveRoles(actorId);
  if (roles.some((r) => ROLE_HIERARCHY[r]?.includes(Role.COORDINATOR))) { return; }
  throw new ForbiddenError('Отчёт смены формируют и читают её координатор, архитектор и совет', {
    reason: 'shift_report_forbidden',
  });
}

/** Снимок без времени формирования и автора: одинаковые факты дают одинаковое содержимое. */
async function collect(run: Run, client: Client, shiftId: string): Promise<Record<string, unknown>> {
  const shift = (await run<{ status: string; work_cell_id: string; direction_id: string; starts_at: Date; ends_at: Date }>(
    `SELECT s.status, s.work_cell_id, c.direction_id, s.starts_at, s.ends_at
       FROM shifts s JOIN work_cells c ON c.id = s.work_cell_id WHERE s.id = $1`,
    [shiftId],
  ))[0];
  if (!shift) { throw new NotFoundError('Shift', shiftId); }
  if (!FINAL.includes(shift.status)) {
    throw new ConflictError('Отчёт формируется после закрытия, остановки или отмены смены', { reason: 'shift_not_finished' });
  }
  const events = await run<{ event_type: string; actor_id: string; reason: string | null; created_at: Date }>(
    'SELECT event_type, actor_id, reason, created_at FROM shift_events WHERE shift_id = $1 ORDER BY created_at, id',
    [shiftId],
  );
  const started = events.find((e) => e.event_type === 'started');
  const ended = events.find((e) => ['closed', 'stopped', 'cancelled'].includes(e.event_type));

  const roster = await getCurrentRoster(shiftId, { client });
  const confirmation = (await run<{ confirmed_by: string; confirmed_at: Date }>(
    'SELECT confirmed_by, confirmed_at FROM roster_confirmations WHERE roster_version_id = $1', [roster.id],
  ))[0];
  // Проверка готовности, с которой смена началась (та же транзакция, что и событие старта).
  const check = started ? (await run<{ id: string; work_order_version_id: string | null }>(
    `SELECT id, work_order_version_id FROM shift_readiness_checks
      WHERE shift_id = $1 AND verdict = 'ready' AND checked_at <= (
        SELECT created_at FROM shift_events WHERE shift_id = $1 AND event_type = 'started')
      ORDER BY seq DESC LIMIT 1`,
    [shiftId],
  ))[0] : undefined;
  const order = (await run<{ id: string; version: number; status: string; accepted_by: string | null; accepted_at: Date | null }>(
    `SELECT v.id, v.version, v.status, v.accepted_by, v.accepted_at FROM work_order_versions v
       JOIN work_orders w ON w.id = v.work_order_id
      WHERE w.shift_id = $1 AND ($2::uuid IS NULL OR v.id = $2)
      ORDER BY v.version DESC LIMIT 1`,
    [shiftId, check?.work_order_version_id ?? null],
  ))[0];

  const tasks = order ? await run<{
    task_id: string; participant_id: string | null; status: string; planned: number | null; actual: number | null;
    open: string[];
  }>(
    `SELECT i.task_id, i.participant_id, t.status::text AS status,
            (SELECT sum(b.planned_minutes)::int FROM participant_day_blocks b
              WHERE b.shift_id = $2 AND b.task_id = i.task_id) AS planned,
            (SELECT sum(b.actual_minutes)::int FROM participant_day_blocks b
              WHERE b.shift_id = $2 AND b.task_id = i.task_id) AS actual,
            ARRAY(SELECT d.depends_on_task_id::text FROM task_dependencies d JOIN tasks x ON x.id = d.depends_on_task_id
                   WHERE d.task_id = i.task_id AND x.status <> 'accepted' ORDER BY 1) AS open
       FROM work_order_items i JOIN tasks t ON t.id = i.task_id
      WHERE i.version_id = $1 ORDER BY i.sort_order`,
    [order.id, shiftId],
  ) : [];

  const plans = await run<{ participant_id: string; plan_id: string; status: string; version: number | null }>(
    `SELECT DISTINCT p.participant_id, p.id AS plan_id, p.status,
            (SELECT max(v.version) FROM participant_day_plan_versions v
              WHERE v.day_plan_id = p.id AND v.created_at <= coalesce($2::timestamptz, now())) AS version
       FROM participant_day_plans p JOIN participant_day_blocks b ON b.day_plan_id = p.id
      WHERE b.shift_id = $1 ORDER BY p.participant_id`,
    [shiftId, started?.created_at ?? null],
  );
  const signals = await run<{ signal_id: string; participant_id: string; status: string; plan_version: number }>(
    `SELECT l.signal_id, l.participant_id, s.status::text AS status, l.plan_version
       FROM day_plan_signals l JOIN signals s ON s.id = l.signal_id
      WHERE l.shift_id = $1 ORDER BY l.created_at, l.signal_id`,
    [shiftId],
  );

  return {
    schema: 1,
    identification: {
      shiftId, workCellId: shift.work_cell_id, directionId: shift.direction_id,
      planned: { startsAt: shift.starts_at.toISOString(), endsAt: shift.ends_at.toISOString() },
      actual: { startedAt: started?.created_at.toISOString() ?? null, endedAt: ended?.created_at.toISOString() ?? null },
    },
    outcome: { status: shift.status, reason: ended?.reason ?? null },
    events: events.map((e) => ({ type: e.event_type, actorId: e.actor_id, reason: e.reason, at: e.created_at.toISOString() })),
    roster: {
      versionId: roster.id, version: roster.version,
      positions: roster.positions.map((p) => ({ position: p.positionKey, participantId: p.participantId, mandateId: p.mandateId })),
      confirmedBy: confirmation?.confirmed_by ?? null, confirmedAt: confirmation?.confirmed_at.toISOString() ?? null,
    },
    readinessCheckId: check?.id ?? null,
    workOrder: order ? {
      versionId: order.id, version: order.version, status: order.status,
      acceptedBy: order.accepted_by, acceptedAt: order.accepted_at?.toISOString() ?? null,
    } : null,
    tasks: tasks.map((t) => ({
      taskId: t.task_id, participantId: t.participant_id, statusAtReport: t.status, done: t.status === 'accepted',
      plannedMinutes: t.planned, actualMinutes: t.actual, openDependencies: t.open,
    })),
    dayPlans: plans.map((p) => ({ participantId: p.participant_id, planId: p.plan_id, versionAtStart: p.version, statusAtReport: p.status })),
    signals: signals.map((s) => ({ signalId: s.signal_id, participantId: s.participant_id, statusAtReport: s.status, planVersion: s.plan_version })),
    // Механизмов, записывающих это по смене, пока нет: отсутствие не означает «ничего не было».
    notRecorded: ['decisions', 'obligations', 'problems'],
  };
}

async function latestRow(run: Run, shiftId: string): Promise<Row | undefined> {
  return (await run<Row>('SELECT * FROM shift_reports WHERE shift_id = $1 ORDER BY version DESC LIMIT 1', [shiftId]))[0];
}

/** Те же факты возвращают прежнюю версию. Изменившиеся дают новую и требуют причину. */
export async function buildShiftReport(shiftId: UUID, actorId: UUID, reason?: string): Promise<ShiftReport> {
  const id = requireUuid(shiftId, 'shiftId');
  const done = await tx(async (run, client) => {
    await lockShiftRoster(run, id);
    await run('SELECT 1 FROM shifts WHERE id = $1 FOR UPDATE', [id]);
    const snapshot = JSON.stringify(await collect(run, client, id));
    await assertMay(client, id, actorId);
    const prev = await latestRow(run, id);
    if (prev && (await run('SELECT 1 FROM shift_reports WHERE id = $1 AND snapshot = $2::jsonb', [prev.id, snapshot])).length > 0) {
      return { row: prev, created: false };
    }
    const why = reason?.trim() ?? '';
    if (prev && why === '') { throw new ValidationError('Для новой версии отчёта нужна причина'); }
    const row = (await run<Row>(
      'INSERT INTO shift_reports (shift_id, version, reason, snapshot, built_by) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [id, (prev?.version ?? 0) + 1, why === '' ? 'Первый отчёт смены' : why, snapshot, actorId],
    ))[0] as Row;
    return { row, created: true };
  });
  if (done.created) {
    await logAction({
      actorId, actorType: 'participant', action: 'shifts.report.build', entityType: 'shift_report',
      entityId: done.row.id as UUID, newValue: { shift_id: id, version: done.row.version },
    });
  }
  return toReport(done.row);
}

/** Все версии отчёта смены, новые первыми. */
export async function listShiftReports(shiftId: UUID, actorId: UUID): Promise<ShiftReport[]> {
  const id = requireUuid(shiftId, 'shiftId');
  return tx(async (run, client) => {
    await assertMay(client, id, actorId);
    return (await run<Row>('SELECT * FROM shift_reports WHERE shift_id = $1 ORDER BY version DESC', [id])).map(toReport);
  });
}
