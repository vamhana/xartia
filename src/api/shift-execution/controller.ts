// Фаза 5, этап 6а — API готовности, действий со сменой, отчётов и связей смен.
// Права на действия, отчёты и связи проверяет ядро; право запросить готовность проверяется здесь,
// потому что ответ раскрывает пробелы квалификации других участников.
// Кандидат ID: A.1.45.01.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { ForbiddenError } from '../../core/errors.js';
import { addChildShift, buildAggregateReport, listAggregateReports, removeChildShift } from '../../core/shift-execution/aggregate.js';
import { closeShift, pauseShift, resumeShift, startShift, stopShift } from '../../core/shift-execution/execution.js';
import { checkShiftReadiness } from '../../core/shift-execution/readiness.js';
import { buildShiftReport, listShiftReports } from '../../core/shift-execution/report.js';
import { canManageShift } from '../../core/work-orders/access.js';
import { uuidSchema, uuidIdParams } from '../../lib/validators.js';
import { mustGetLimit } from '../../security/rate-limit.js';
import { authMiddleware, getAuthContext } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rate-limit.js';
import { logAccessDenied } from '../middleware/rights.js';
import { validateBody, validateParams } from '../middleware/validation.js';

const reasonBody = z.object({ reason: z.string().min(1).max(500) }).strict();
const reportBody = z.object({ reason: z.string().max(500).optional() }).strict();
const childBody = z.object({ child_shift_id: uuidSchema, required: z.boolean().default(true) }).strict();
const childParams = z.object({ id: uuidSchema, childId: uuidSchema });

const write = rateLimit({ config: mustGetLimit('api.write') });
const shiftId = (req: FastifyRequest): string => (req.params as z.infer<typeof uuidIdParams>).id;
const actor = (req: FastifyRequest): string => getAuthContext(req).participantId;

export async function registerShiftExecutionRoutes(app: FastifyInstance): Promise<void> {
  const byId = [authMiddleware, write, validateParams(uuidIdParams)];

  app.post('/shifts/:id/readiness-checks', { preHandler: byId }, async (req, reply) => {
    if (!(await canManageShift(shiftId(req), actor(req)))) {
      const reason = 'shift_readiness_forbidden';
      await logAccessDenied({ participantId: actor(req), resource: 'shift', action: 'V', targetId: shiftId(req), reason, ip: req.ip });
      throw new ForbiddenError(reason, { reason });
    }
    reply.send({ data: await checkShiftReadiness(shiftId(req), actor(req)), audit_id: req.auditId });
  });

  const actions = [['start', startShift], ['pause', pauseShift], ['resume', resumeShift], ['stop', stopShift], ['close', closeShift]] as const;
  for (const [verb, act] of actions) {
    app.post(`/shifts/:id/${verb}`, { preHandler: [...byId, validateBody(reasonBody)] }, async (req, reply) => {
      const b = req.body as z.infer<typeof reasonBody>;
      reply.send({ data: await act(shiftId(req), actor(req), b.reason), audit_id: req.auditId });
    });
  }

  app.post('/shifts/:id/reports', { preHandler: [...byId, validateBody(reportBody)] }, async (req, reply) => {
    const b = req.body as z.infer<typeof reportBody>;
    reply.status(201).send({ data: await buildShiftReport(shiftId(req), actor(req), b.reason), audit_id: req.auditId });
  });
  app.get('/shifts/:id/reports', { preHandler: [authMiddleware, validateParams(uuidIdParams)] }, async (req, reply) => {
    reply.send({ data: await listShiftReports(shiftId(req), actor(req)), audit_id: req.auditId });
  });

  app.post('/shifts/:id/children', { preHandler: [...byId, validateBody(childBody)] }, async (req, reply) => {
    const b = req.body as z.infer<typeof childBody>;
    await addChildShift(shiftId(req), b.child_shift_id, b.required, actor(req));
    reply.status(201).send({ data: { childShiftId: b.child_shift_id, required: b.required }, audit_id: req.auditId });
  });
  app.delete('/shifts/:id/children/:childId', { preHandler: [authMiddleware, write, validateParams(childParams)] }, async (req, reply) => {
    const p = req.params as z.infer<typeof childParams>;
    await removeChildShift(p.id, p.childId, actor(req));
    reply.send({ data: { childShiftId: p.childId }, audit_id: req.auditId });
  });

  app.post('/shifts/:id/aggregate-reports', { preHandler: [...byId, validateBody(reportBody)] }, async (req, reply) => {
    const b = req.body as z.infer<typeof reportBody>;
    reply.status(201).send({ data: await buildAggregateReport(shiftId(req), actor(req), b.reason), audit_id: req.auditId });
  });
  app.get('/shifts/:id/aggregate-reports', { preHandler: [authMiddleware, validateParams(uuidIdParams)] }, async (req, reply) => {
    reply.send({ data: await listAggregateReports(shiftId(req), actor(req)), audit_id: req.auditId });
  });
}
