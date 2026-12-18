// Фаза 2, этап 6′-а — временный адаптер авторизации API рабочих ячеек (см. authz-rules.ts).
// Единственное место, которое Фаза 3 заменит мандатами. Роли читаются из БД при каждом запросе
// (а не из токена), чтобы отозванный мандат не действовал до истечения токена.

import type { FastifyRequest } from 'fastify';

import { ForbiddenError } from '../../core/errors.js';
import type { PositionKey } from '../../core/work-cells/roster-rules.js';
import { query } from '../../lib/db.js';
import { getEffectiveRoles } from '../../security/rbac.js';
import { getAuthContext } from '../middleware/auth.js';
import { logAccessDenied } from '../middleware/rights.js';

import { decideRosterChange, hasAdminRole } from './authz-rules.js';

const RESOURCE = 'work_cell';

export async function isWorkCellAdmin(participantId: string): Promise<boolean> {
  return hasAdminRole(await getEffectiveRoles(participantId));
}

async function deny(req: FastifyRequest, action: 'V' | 'C' | 'E', targetId: string | null, reason: string): Promise<never> {
  const auth = getAuthContext(req);
  await logAccessDenied({
    participantId: auth.participantId,
    resource: RESOURCE,
    action,
    targetId,
    reason,
    ip: req.ip,
  });
  throw new ForbiddenError(reason, { resource: RESOURCE, action, ...(targetId ? { targetId } : {}) });
}

/** Запись (создание ячейки и смен, перенос, отмена): только архитектор и совет. */
export async function requireAdmin(req: FastifyRequest, action: 'C' | 'E', targetId: string | null): Promise<void> {
  const auth = getAuthContext(req);
  if (!(await isWorkCellAdmin(auth.participantId))) {
    await deny(req, action, targetId, 'work_cell_write_requires_architect_or_council');
  }
}

async function holdsPositionInShift(participantId: string, shiftId: string): Promise<boolean> {
  const rows = await query(
    `SELECT 1 FROM roster_positions p
       JOIN roster_versions v ON v.id = p.roster_version_id
      WHERE v.shift_id = $1 AND p.participant_id = $2
      LIMIT 1`,
    [shiftId, participantId],
  );
  return rows.length > 0;
}

/** Чтение смены и её ростера: архитектор, совет или участник, занимавший позицию в любой версии. */
export async function requireShiftRead(req: FastifyRequest, shiftId: string): Promise<void> {
  const auth = getAuthContext(req);
  if (await isWorkCellAdmin(auth.participantId)) { return; }
  if (await holdsPositionInShift(auth.participantId, shiftId)) { return; }
  await deny(req, 'V', shiftId, 'shift_read_requires_roster_membership');
}

/** Идентификаторы смен ячейки, в ростере которых (в любой версии) стоял участник. */
export async function participantShiftIds(participantId: string, workCellId: string): Promise<Set<string>> {
  const rows = await query<{ shift_id: string }>(
    `SELECT DISTINCT v.shift_id
       FROM roster_positions p
       JOIN roster_versions v ON v.id = p.roster_version_id
       JOIN shifts s ON s.id = v.shift_id
      WHERE s.work_cell_id = $1 AND p.participant_id = $2`,
    [workCellId, participantId],
  );
  return new Set(rows.map((r) => r.shift_id));
}

/** Идентификаторы ячеек задачи, в ростере смен которых (в любой версии) стоял участник. */
export async function participantWorkCellIds(participantId: string, taskId: string): Promise<Set<string>> {
  const rows = await query<{ work_cell_id: string }>(
    `SELECT DISTINCT s.work_cell_id
       FROM roster_positions p
       JOIN roster_versions v ON v.id = p.roster_version_id
       JOIN shifts s ON s.id = v.shift_id
       JOIN work_cells w ON w.id = s.work_cell_id
      WHERE w.task_id = $1 AND p.participant_id = $2`,
    [taskId, participantId],
  );
  return new Set(rows.map((r) => r.work_cell_id));
}

/** Чтение рабочей ячейки: архитектор, совет или участник, занимавший позицию в любой её смене. */
export async function requireWorkCellRead(req: FastifyRequest, workCellId: string): Promise<{ admin: boolean }> {
  const auth = getAuthContext(req);
  if (await isWorkCellAdmin(auth.participantId)) { return { admin: true }; }
  if ((await participantShiftIds(auth.participantId, workCellId)).size > 0) { return { admin: false }; }
  return deny(req, 'V', workCellId, 'work_cell_read_requires_roster_membership');
}

async function isCoordinatorOfVersion(participantId: string, shiftId: string, version: number): Promise<boolean> {
  const rows = await query(
    `SELECT 1 FROM roster_versions v
       JOIN roster_positions p ON p.roster_version_id = v.id AND p.position_key = 'coordinator'
      WHERE v.shift_id = $1 AND v.version = $2 AND p.participant_id = $3`,
    [shiftId, version, participantId],
  );
  return rows.length > 0;
}

/**
 * Изменение состава: архитектор, совет или координатор версии, на основе которой вносится изменение
 * (expectedVersion). Координатор проверяется по ИМЕННО этой версии: ядро отвергнет запрос, если она
 * перестала быть текущей, поэтому гонка «координатора сняли, пока шёл запрос» невозможна.
 */
export async function requireRosterChange(
  req: FastifyRequest,
  shiftId: string,
  expectedVersion: number,
  changedPositions: readonly PositionKey[],
): Promise<void> {
  const auth = getAuthContext(req);
  const isAdmin = await isWorkCellAdmin(auth.participantId);
  const isCoordinator = isAdmin ? false : await isCoordinatorOfVersion(auth.participantId, shiftId, expectedVersion);
  const verdict = decideRosterChange({ isAdmin, isCoordinator, changedPositions });
  if (!verdict.allowed) {
    await deny(req, 'E', shiftId, verdict.reason);
  }
}
