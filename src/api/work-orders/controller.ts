// Фаза 4, этап 5 — API наряда смены, плана участнику по наряду, пометок и сигнала по своему плану.
// Права на изменение проверяет ядро (теневой режим D4.1), чтение наряда проверяется здесь.
// Кандидат ID: A.1.44.01.

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { ForbiddenError } from '../../core/errors.js';
import { canReadWorkOrder, listPlanIssues } from '../../core/work-orders/access.js';
import { prepareParticipantPlan } from '../../core/work-orders/participant-plan.js';
import { acceptWorkOrder, getWorkOrder, saveWorkOrder, submitWorkOrder } from '../../core/work-orders/service.js';
import { raiseDayPlanSignal } from '../../core/work-orders/signal.js';
import { uuidSchema, uuidIdParams } from '../../lib/validators.js';
import { mustGetLimit } from '../../security/rate-limit.js';
import { authMiddleware, getAuthContext } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rate-limit.js';
import { logAccessDenied } from '../middleware/rights.js';
import { validateBody, validateParams, validateQuery } from '../middleware/validation.js';

const versionParams = z.object({ id: uuidSchema, versionId: uuidSchema });
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const dateQuery = z.object({ date: dateSchema });

const orderBody = z.object({
  expected_version: z.number().int().min(0),
  reason: z.string().min(1).max(500),
  items: z.array(z.object({ task_id: uuidSchema, participant_id: uuidSchema.nullable() }).strict()).min(1).max(100),
}).strict();

const planBody = z.object({
  participant_id: uuidSchema,
  timezone: z.string().min(1).max(64),
  available_minutes: z.number().int().min(1).max(1440),
  blocks: z.array(z.object({ task_id: uuidSchema, planned_minutes: z.number().int().min(1).max(1440) }).strict()).min(1).max(50),
}).strict();

const signalBody = z.object({
  date: dateSchema,
  shift_id: uuidSchema.optional(),
  description: z.string().min(1).max(4000),
  justification: z.string().min(1).max(4000),
  priority: z.enum(['critical', 'high', 'standard', 'background']),
}).strict();

const write = rateLimit({ config: mustGetLimit('api.write') });

export async function registerWorkOrderRoutes(app: FastifyInstance): Promise<void> {
  app.get('/shifts/:id/work-order', { preHandler: [authMiddleware, validateParams(uuidIdParams)] }, async (req, reply) => {
    const p = req.params as z.infer<typeof uuidIdParams>;
    const auth = getAuthContext(req);
    if (!(await canReadWorkOrder(p.id, auth.participantId))) {
      const reason = 'work_order_forbidden';
      await logAccessDenied({ participantId: auth.participantId, resource: 'work_order', action: 'V', targetId: p.id, reason, ip: req.ip });
      throw new ForbiddenError(reason, { reason });
    }
    reply.send({ data: await getWorkOrder(p.id), audit_id: req.auditId });
  });

  app.put('/shifts/:id/work-order', { preHandler: [authMiddleware, write, validateParams(uuidIdParams), validateBody(orderBody)] }, async (req, reply) => {
    const p = req.params as z.infer<typeof uuidIdParams>;
    const b = req.body as z.infer<typeof orderBody>;
    const data = await saveWorkOrder(p.id, {
      expectedVersion: b.expected_version, reason: b.reason,
      items: b.items.map((i) => ({ taskId: i.task_id, participantId: i.participant_id })),
    }, getAuthContext(req).participantId);
    reply.send({ data, audit_id: req.auditId });
  });

  for (const [verb, act] of [['submit', submitWorkOrder], ['accept', acceptWorkOrder]] as const) {
    app.post(`/shifts/:id/work-order/:versionId/${verb}`, { preHandler: [authMiddleware, write, validateParams(versionParams)] }, async (req, reply) => {
      const p = req.params as z.infer<typeof versionParams>;
      reply.send({ data: await act(p.id, p.versionId, getAuthContext(req).participantId), audit_id: req.auditId });
    });
  }

  app.post('/shifts/:id/participant-plans', { preHandler: [authMiddleware, write, validateParams(uuidIdParams), validateBody(planBody)] }, async (req, reply) => {
    const p = req.params as z.infer<typeof uuidIdParams>;
    const b = req.body as z.infer<typeof planBody>;
    const data = await prepareParticipantPlan({
      shiftId: p.id, participantId: b.participant_id, timezone: b.timezone, availableMinutes: b.available_minutes,
      blocks: b.blocks.map((x) => ({ taskId: x.task_id, plannedMinutes: x.planned_minutes })),
    }, getAuthContext(req).participantId);
    reply.status(201).send({ data, audit_id: req.auditId });
  });

  // Только свой план: участник берётся из сессии, а не из запроса.
  app.get('/day-plan-issues', { preHandler: [authMiddleware, validateQuery(dateQuery)] }, async (req, reply) => {
    const q = req.query as z.infer<typeof dateQuery>;
    reply.send({ data: await listPlanIssues(getAuthContext(req).participantId, q.date), audit_id: req.auditId });
  });

  app.post('/day-plan-signals', { preHandler: [authMiddleware, write, validateBody(signalBody)] }, async (req, reply) => {
    const b = req.body as z.infer<typeof signalBody>;
    const data = await raiseDayPlanSignal({
      date: b.date, description: b.description, justification: b.justification, priority: b.priority,
      ...(b.shift_id ? { shiftId: b.shift_id } : {}),
    }, getAuthContext(req).participantId);
    reply.status(201).send({ data, audit_id: req.auditId });
  });
}
