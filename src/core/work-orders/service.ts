// Фаза 4, этап 2 — общий наряд смены: подготовка, передача, принятие конкретной версии.
// Права (решение D4.1, теневой режим): действует участник на позиции координатора в ростере смены,
// архитектор или совет. Прошла бы строгая проверка мандата и назначения, пишется в audit_log.
// Кандидат ID: C.0.44.02.

import { transaction } from '../../lib/db.js';
import { getEffectiveRoles } from '../../security/rbac.js';
import { logAction } from '../audit.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../errors.js';
import { Role, ROLE_HIERARCHY } from '../roles.js';
import type { UUID } from '../types.js';
import { getCurrentRoster, lockShiftRoster, type RosterVersion } from '../work-cells/roster.js';
import { requireText, requireUuid } from '../work-cells/shift-rules.js';
import { runner, type Run } from '../work-cells/tx.js';

import { reconcileShiftPlans } from './reconcile.js';
import { workOrderState, type StoredStatus, type WorkOrderState } from './rules.js';

export interface WorkOrderItem {
  taskId: UUID;
  participantId: UUID | null;
}

export interface WorkOrder {
  id: UUID;
  shiftId: UUID;
  versionId: UUID;
  version: number;
  state: WorkOrderState;
  rosterVersionId: UUID;
  reason: string;
  preparedBy: UUID;
  acceptedBy: UUID | null;
  acceptedAt: string | null;
  items: WorkOrderItem[];
}

type Action = 'prepare' | 'submit' | 'accept' | 'prepare_plan';
export type Client = NonNullable<Parameters<typeof runner>[0]>;

export const tx = <T>(fn: (run: Run, client: Client) => Promise<T>): Promise<T> =>
  transaction((client) => fn(runner(client), client));

interface Context {
  roster: RosterVersion;
  workCellId: UUID;
  directionId: UUID;
}

/** Блокирует ростер смены, проверяет смену и право действовать. */
export async function open(run: Run, client: Client, shiftId: UUID, actorId: UUID): Promise<Context> {
  await lockShiftRoster(run, shiftId);
  const shift = (await run<{ status: string; work_cell_id: string; direction_id: string }>(
    `SELECT s.status, s.work_cell_id, c.direction_id
       FROM shifts s JOIN work_cells c ON c.id = s.work_cell_id WHERE s.id = $1`,
    [shiftId],
  ))[0];
  if (!shift) { throw new NotFoundError('Shift', shiftId); }
  if (shift.status !== 'planned') {
    throw new ConflictError('Наряд меняется только для запланированной смены', { reason: 'shift_not_planned' });
  }
  const roster = await getCurrentRoster(shiftId, { client });
  const coordinator = roster.positions.find((p) => p.positionKey === 'coordinator')?.participantId;
  if (coordinator !== actorId) {
    const roles = await getEffectiveRoles(actorId);
    if (!roles.some((r) => ROLE_HIERARCHY[r]?.includes(Role.COORDINATOR))) {
      throw new ForbiddenError('Нарядом смены управляют её координатор, архитектор и совет', {
        reason: 'work_order_forbidden',
      });
    }
  }
  return { roster, workCellId: shift.work_cell_id, directionId: shift.direction_id };
}

/** Что ответила бы строгая проверка: приёмка требует мандата на позиции, остальное — назначения. */
export async function shadow(run: Run, ctx: Context, shiftId: UUID, actorId: UUID, action: Action, versionId: UUID): Promise<() => Promise<void>> {
  const position = ctx.roster.positions.find((p) => p.positionKey === 'coordinator');
  const found = action === 'accept'
    ? await run(
      `SELECT 1 FROM mandates WHERE id = $1 AND holder_id = $2 AND status = 'active' AND expires_at > now()`,
      [position?.participantId === actorId ? position.mandateId : null, actorId],
    )
    : await run(
      `SELECT 1 FROM coordinator_assignments a JOIN mandates m ON m.id = a.mandate_id
        WHERE a.participant_id = $1 AND a.shift_id = $2 AND a.kind = 'shift_preparation' AND a.status = 'active'
          AND m.status = 'active' AND m.expires_at > now()`,
      [actorId, shiftId],
    );
  const wouldAllow = found.length > 0;
  return async () => {
    await logAction({
      actorId, actorType: 'participant', action: 'work_orders.shadow_check',
      entityType: 'work_order_version', entityId: versionId,
      newValue: { shift_id: shiftId, operation: action, would_allow: wouldAllow },
    });
  };
}

interface VersionRow {
  id: string; work_order_id: string; version: number; status: StoredStatus; roster_version_id: string;
  reason: string; prepared_by: string; accepted_by: string | null; accepted_at: Date | null;
}

export async function latest(run: Run, shiftId: UUID): Promise<VersionRow | null> {
  return (await run<VersionRow>(
    `SELECT v.* FROM work_order_versions v JOIN work_orders w ON w.id = v.work_order_id
      WHERE w.shift_id = $1 ORDER BY v.version DESC LIMIT 1`,
    [shiftId],
  ))[0] ?? null;
}

async function view(run: Run, shiftId: UUID, row: VersionRow, roster: RosterVersion): Promise<WorkOrder> {
  const items = await run<{ task_id: string; participant_id: string | null }>(
    'SELECT task_id, participant_id FROM work_order_items WHERE version_id = $1 ORDER BY sort_order', [row.id],
  );
  return {
    id: row.work_order_id, shiftId, versionId: row.id, version: row.version,
    state: workOrderState(row.status, row.roster_version_id, roster.id),
    rosterVersionId: row.roster_version_id, reason: row.reason, preparedBy: row.prepared_by,
    acceptedBy: row.accepted_by, acceptedAt: row.accepted_at?.toISOString() ?? null,
    items: items.map((i) => ({ taskId: i.task_id, participantId: i.participant_id })),
  };
}

/** Последняя версия наряда смены или null. */
export async function getWorkOrder(shiftId: UUID): Promise<WorkOrder | null> {
  const id = requireUuid(shiftId, 'shiftId');
  return tx(async (run, client) => {
    const row = await latest(run, id);
    return row ? view(run, id, row, await getCurrentRoster(id, { client })) : null;
  });
}

async function checkItems(run: Run, ctx: Context, items: WorkOrderItem[]): Promise<void> {
  const ids = items.map((i) => requireUuid(i.taskId, 'items.taskId'));
  if (new Set(ids).size !== ids.length) { throw new ValidationError('Задача указана в наряде дважды'); }
  const inRoster = new Set(ctx.roster.positions.map((p) => p.participantId));
  for (const i of items) {
    if (i.participantId !== null && !inRoster.has(i.participantId)) {
      throw new ConflictError('Исполнитель должен быть в текущем ростере смены', { reason: 'participant_not_in_roster' });
    }
  }
  const tasks = await run<{ id: string }>(
    `SELECT id FROM tasks WHERE id = ANY($1) AND direction_id = $2 AND kind <> 'package'`,
    [ids, ctx.directionId],
  );
  if (tasks.length !== ids.length) {
    throw new ConflictError('Задачи наряда берутся из направления ячейки; пакеты не допускаются', {
      reason: 'task_not_allowed',
    });
  }
}

/** Новая версия наряда (черновик). expectedVersion: номер последней версии, 0 для первой. */
export async function saveWorkOrder(
  shiftId: UUID, input: { expectedVersion: number; reason: string; items: WorkOrderItem[] }, actorId: UUID,
): Promise<WorkOrder> {
  const id = requireUuid(shiftId, 'shiftId');
  const reason = requireText(input.reason, 'reason');
  if (input.items.length === 0) { throw new ValidationError('В наряде нужна хотя бы одна задача'); }
  const done = await tx(async (run, client) => {
    const ctx = await open(run, client, id, actorId);
    const prev = await latest(run, id);
    if ((prev?.version ?? 0) !== input.expectedVersion) {
      throw new ConflictError('Наряд уже изменён: обновите данные', { reason: 'work_order_version_conflict' });
    }
    await checkItems(run, ctx, input.items);
    const orderId = prev?.work_order_id ?? (await run<{ id: string }>(
      'INSERT INTO work_orders (shift_id, created_by) VALUES ($1, $2) RETURNING id', [id, actorId],
    ))[0]?.id as string;
    const row = (await run<VersionRow>(
      `INSERT INTO work_order_versions (work_order_id, version, roster_version_id, reason, prepared_by)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [orderId, input.expectedVersion + 1, ctx.roster.id, reason, actorId],
    ))[0] as VersionRow;
    for (const [n, item] of input.items.entries()) {
      await run('INSERT INTO work_order_items (version_id, task_id, participant_id, sort_order) VALUES ($1, $2, $3, $4)',
        [row.id, item.taskId, item.participantId, n]);
    }
    const note = await shadow(run, ctx, id, actorId, 'prepare', row.id);
    return { order: await view(run, id, row, ctx.roster), note };
  });
  await done.note();
  return done.order;
}

/**
 * Передача на принятие и принятие. Действуют только над последней версией и только пока ростер тот же,
 * на котором её готовили. Повтор того же действия не меняет запись.
 */
async function advance(shiftId: UUID, versionId: UUID, actorId: UUID, action: 'submit' | 'accept'): Promise<WorkOrder> {
  const id = requireUuid(shiftId, 'shiftId');
  const target = action === 'submit' ? 'submitted' : 'accepted';
  const done = await tx(async (run, client) => {
    const ctx = await open(run, client, id, actorId);
    const row = await latest(run, id);
    if (!row || row.id !== versionId) {
      throw new ConflictError('Это не последняя версия наряда', { reason: 'work_order_version_conflict' });
    }
    if (row.roster_version_id !== ctx.roster.id) {
      throw new ConflictError('Состав смены изменился: подготовьте новую версию наряда', { reason: 'roster_changed' });
    }
    if (row.status === target) { return { order: await view(run, id, row, ctx.roster), note: null }; }
    if (row.status !== (action === 'submit' ? 'draft' : 'submitted')) {
      throw new ConflictError('Действие не подходит к состоянию наряда', { reason: 'work_order_wrong_state' });
    }
    const column = action === 'submit' ? 'submitted' : 'accepted';
    const next = (await run<VersionRow>(
      `UPDATE work_order_versions SET status = $2, ${column}_by = $3, ${column}_at = now() WHERE id = $1 RETURNING *`,
      [row.id, target, actorId],
    ))[0] as VersionRow;
    if (action === 'accept') { await reconcileShiftPlans(run, id, actorId); }
    const note = await shadow(run, ctx, id, actorId, action, row.id);
    return { order: await view(run, id, next, ctx.roster), note };
  });
  await done.note?.();
  return done.order;
}

export const submitWorkOrder = (shiftId: UUID, versionId: UUID, actorId: UUID): Promise<WorkOrder> =>
  advance(shiftId, versionId, actorId, 'submit');

export const acceptWorkOrder = (shiftId: UUID, versionId: UUID, actorId: UUID): Promise<WorkOrder> =>
  advance(shiftId, versionId, actorId, 'accept');
