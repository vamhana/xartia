// Фаза 2, этап 6′-а — API рабочих ячеек, смен и ростеров.
//
// Тонкий слой над src/core/work-cells/: правил здесь нет (пересечения смен, лимит четырёх смен в
// сутки, версии ростера, подтверждение координатором обеспечивают ядро и БД). Контроллер проверяет
// вход, права (временный адаптер authz.ts до Фазы 3) и вызывает ядро. Решений о назначении и
// автоподбора по паспорту нет: это Фаза 3.
//
// Права: запись — архитектор и совет; состав смены — они же и координатор версии (только рабочие
// позиции); чтение — они же и участники ростера смены; подтверждение — любой авторизованный,
// пропускает ядро (только координатор версии).

import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';

import { NotFoundError } from '../../core/errors.js';
import {
  changeRoster,
  confirmRoster,
  evaluateRosterAgainstTaskPlan,
  getCurrentRoster,
  getRosterAt,
  getRosterHistory,
  getRosterVersion,
  listParticipantAssignments,
} from '../../core/work-cells/roster.js';
import {
  cancelShift,
  createShift,
  createWorkCell,
  getShift,
  getShiftHistory,
  getWorkCell,
  listShifts,
  listWorkCells,
  rescheduleShift,
} from '../../core/work-cells/service.js';
import { mustGetLimit } from '../../security/rate-limit.js';
import { authMiddleware, getAuthContext } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rate-limit.js';
import { validateBody, validateParams, validateQuery } from '../middleware/validation.js';

import {
  isWorkCellAdmin,
  participantShiftIds,
  participantWorkCellIds,
  requireAdmin,
  requireRosterChange,
  requireShiftRead,
  requireWorkCellRead,
} from './authz.js';
import {
  atQuery,
  cancelShiftBody,
  createShiftBody,
  createWorkCellBody,
  idParams,
  rescheduleShiftBody,
  rosterChangeBody,
  taskQuery,
  versionParams,
  windowQuery,
} from './schemas.js';

const writeLimit = rateLimit({ config: mustGetLimit('api.write') });

type Id = z.infer<typeof idParams>;
type Version = z.infer<typeof versionParams>;
type Window = z.infer<typeof windowQuery>;

function windowOptions(q: Window): { from?: string; to?: string; includeCancelled?: boolean } {
  return {
    ...(q.from ? { from: q.from } : {}),
    ...(q.to ? { to: q.to } : {}),
    ...(q.include_cancelled !== undefined ? { includeCancelled: q.include_cancelled === 'true' } : {}),
  };
}

export async function registerWorkCellsRoutes(app: FastifyInstance): Promise<void> {
  // ── Чтение ────────────────────────────────────────────────────────────────

  // Список ячеек задачи: архитектор и совет видят все, остальные только те, где стояли в ростере смены.
  app.get('/work-cells', { preHandler: [authMiddleware, validateQuery(taskQuery)] }, async (req, reply) => {
    const q = req.query as z.infer<typeof taskQuery>;
    const me = getAuthContext(req).participantId;
    let cells = await listWorkCells(q.task_id);
    if (!(await isWorkCellAdmin(me))) {
      const mine = await participantWorkCellIds(me, q.task_id);
      cells = cells.filter((c) => mine.has(c.id));
    }
    reply.send({ data: cells, audit_id: req.auditId });
  });

  app.get('/work-cells/:id', { preHandler: [authMiddleware, validateParams(idParams)] }, async (req, reply) => {
    const p = req.params as Id;
    await requireWorkCellRead(req, p.id);
    reply.send({ ...(await getWorkCell(p.id)), audit_id: req.auditId });
  });

  app.get(
    '/work-cells/:id/shifts',
    { preHandler: [authMiddleware, validateParams(idParams), validateQuery(windowQuery)] },
    async (req, reply) => {
      const p = req.params as Id;
      const q = req.query as Window;
      const { admin } = await requireWorkCellRead(req, p.id);
      let shifts = await listShifts(p.id, windowOptions(q));
      if (!admin) {
        // Участник видит только смены, в ростере которых стоял.
        const mine = await participantShiftIds(getAuthContext(req).participantId, p.id);
        shifts = shifts.filter((s) => mine.has(s.id));
      }
      reply.send({ data: shifts, audit_id: req.auditId });
    },
  );

  app.get('/shifts/:id', { preHandler: [authMiddleware, validateParams(idParams)] }, async (req, reply) => {
    const p = req.params as Id;
    await requireShiftRead(req, p.id);
    reply.send({ ...(await getShift(p.id)), audit_id: req.auditId });
  });

  app.get('/shifts/:id/history', { preHandler: [authMiddleware, validateParams(idParams)] }, async (req, reply) => {
    const p = req.params as Id;
    await requireShiftRead(req, p.id);
    reply.send({ data: await getShiftHistory(p.id), audit_id: req.auditId });
  });

  app.get('/shifts/:id/roster', { preHandler: [authMiddleware, validateParams(idParams)] }, async (req, reply) => {
    const p = req.params as Id;
    await requireShiftRead(req, p.id);
    reply.send({ ...(await getCurrentRoster(p.id)), audit_id: req.auditId });
  });

  app.get(
    '/shifts/:id/roster/versions/:n',
    { preHandler: [authMiddleware, validateParams(versionParams)] },
    async (req, reply) => {
      const p = req.params as Version;
      await requireShiftRead(req, p.id);
      reply.send({ ...(await getRosterVersion(p.id, p.n)), audit_id: req.auditId });
    },
  );

  app.get('/shifts/:id/roster/history', { preHandler: [authMiddleware, validateParams(idParams)] }, async (req, reply) => {
    const p = req.params as Id;
    await requireShiftRead(req, p.id);
    reply.send({ data: await getRosterHistory(p.id), audit_id: req.auditId });
  });

  app.get(
    '/shifts/:id/roster/at',
    { preHandler: [authMiddleware, validateParams(idParams), validateQuery(atQuery)] },
    async (req, reply) => {
      const p = req.params as Id;
      const q = req.query as z.infer<typeof atQuery>;
      await requireShiftRead(req, p.id);
      const roster = await getRosterAt(p.id, q.at);
      if (!roster) { throw new NotFoundError('Roster at the requested instant', p.id); }
      reply.send({ ...roster, audit_id: req.auditId });
    },
  );

  app.get(
    '/shifts/:id/roster/plan-coverage',
    { preHandler: [authMiddleware, validateParams(idParams)] },
    async (req, reply) => {
      const p = req.params as Id;
      await requireShiftRead(req, p.id);
      reply.send({ ...(await evaluateRosterAgainstTaskPlan(p.id)), audit_id: req.auditId });
    },
  );

  app.get('/me/assignments', { preHandler: [authMiddleware, validateQuery(windowQuery)] }, async (req, reply) => {
    const q = req.query as Window;
    const auth = getAuthContext(req);
    reply.send({ data: await listParticipantAssignments(auth.participantId, windowOptions(q)), audit_id: req.auditId });
  });

  // ── Запись: архитектор и совет ───────────────────────────────────────────

  app.post(
    '/work-cells',
    { preHandler: [authMiddleware, writeLimit, validateBody(createWorkCellBody)] },
    async (req, reply) => {
      const b = req.body as z.infer<typeof createWorkCellBody>;
      await requireAdmin(req, 'C', null);
      const cell = await createWorkCell(getAuthContext(req).participantId, { taskId: b.task_id });
      reply.status(201).send({ ...cell, audit_id: req.auditId });
    },
  );

  app.post(
    '/work-cells/:id/shifts',
    { preHandler: [authMiddleware, writeLimit, validateParams(idParams), validateBody(createShiftBody)] },
    async (req, reply) => {
      const p = req.params as Id;
      const b = req.body as z.infer<typeof createShiftBody>;
      await requireAdmin(req, 'C', p.id);
      const shift = await createShift(getAuthContext(req).participantId, {
        workCellId: p.id,
        startsAt: b.starts_at,
        endsAt: b.ends_at,
        basis: b.basis,
      });
      reply.status(201).send({ ...shift, audit_id: req.auditId });
    },
  );

  app.patch(
    '/shifts/:id',
    { preHandler: [authMiddleware, writeLimit, validateParams(idParams), validateBody(rescheduleShiftBody)] },
    async (req, reply) => {
      const p = req.params as Id;
      const b = req.body as z.infer<typeof rescheduleShiftBody>;
      await requireAdmin(req, 'E', p.id);
      const shift = await rescheduleShift(getAuthContext(req).participantId, p.id, {
        startsAt: b.starts_at,
        endsAt: b.ends_at,
        reason: b.reason,
      });
      reply.send({ ...shift, audit_id: req.auditId });
    },
  );

  app.post(
    '/shifts/:id/cancel',
    { preHandler: [authMiddleware, writeLimit, validateParams(idParams), validateBody(cancelShiftBody)] },
    async (req, reply) => {
      const p = req.params as Id;
      const b = req.body as z.infer<typeof cancelShiftBody>;
      await requireAdmin(req, 'E', p.id);
      reply.send({ ...(await cancelShift(getAuthContext(req).participantId, p.id, b.reason)), audit_id: req.auditId });
    },
  );

  // ── Состав смены: архитектор, совет, координатор версии (только рабочие позиции) ──

  app.post(
    '/shifts/:id/roster/changes',
    { preHandler: [authMiddleware, writeLimit, validateParams(idParams), validateBody(rosterChangeBody)] },
    async (req, reply) => {
      const p = req.params as Id;
      const b = req.body as z.infer<typeof rosterChangeBody>;
      await requireRosterChange(req, p.id, b.expected_version, b.changes.map((c) => c.position));
      const roster = await changeRoster(getAuthContext(req).participantId, p.id, {
        expectedVersion: b.expected_version,
        reason: b.reason,
        changes: b.changes.map((c) => ({
          position: c.position,
          participantId: c.participant_id,
          ...(c.vacancy_reason !== undefined ? { vacancyReason: c.vacancy_reason } : {}),
        })),
      });
      reply.send({ ...roster, audit_id: req.auditId });
    },
  );

  // ── Подтверждение: любой авторизованный, пропускает ядро (только координатор версии) ──

  app.post(
    '/shifts/:id/roster/versions/:n/confirm',
    { preHandler: [authMiddleware, writeLimit, validateParams(versionParams)] },
    async (req, reply) => {
      const p = req.params as Version;
      reply.send({ ...(await confirmRoster(getAuthContext(req).participantId, p.id, p.n)), audit_id: req.auditId });
    },
  );
}
