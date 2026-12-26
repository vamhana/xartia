// Фаза 3, этап 4б — API предложений мандата Coordinator и решений о требованиях в ЗПО.
// Предложить могут те, кто вправе выдавать роль COORDINATOR (ROLE_HIERARCHY); принять или отклонить
// только адресат (проверяет ядро). Права на решения по зонам тоже проверяет ядро.
// Кандидат ID: A.1.05.02 (закрепить в реестре на этапе 7 плана Фазы 3).

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { ForbiddenError } from '../../core/errors.js';
import {
  acceptCoordinatorMandate,
  declineCoordinatorMandate,
  proposeCoordinatorMandate,
} from '../../core/mandates/coordinator-mandate.js';
import { recordDirectionDecision } from '../../core/mandates/direction-decisions.js';
import { Role, ROLE_HIERARCHY } from '../../core/roles.js';
import { uuidSchema, uuidIdParams } from '../../lib/validators.js';
import { mustGetLimit } from '../../security/rate-limit.js';
import { getEffectiveRoles } from '../../security/rbac.js';
import { authMiddleware, getAuthContext } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rate-limit.js';
import { logAccessDenied } from '../middleware/rights.js';
import { validateBody, validateParams } from '../middleware/validation.js';

const offerBody = z.object({
  holder_id: uuidSchema,
  scope: z.record(z.unknown()),
  offer_expires_at: z.string().datetime({ offset: true }),
}).strict();

const declineBody = z.object({ reason: z.string().min(1).max(500).optional() }).strict();

const decisionBody = z.object({
  direction_id: uuidSchema,
  zone_id: z.string().min(1).max(200),
  competence_kind: z.enum(['exclusive', 'shared']),
  zone_topics: z.array(z.string().min(1).max(512)).min(1),
  title: z.string().min(1).max(256),
  document_ref: z.string().min(1).max(512),
  requirements: z.object({
    subject: z.array(z.unknown()).optional(),
    coordination: z.array(z.unknown()).optional(),
    otk: z.array(z.unknown()).optional(),
  }).strict(),
  permit_ids: z.array(z.string()).optional(),
}).strict();

const writeLimit = rateLimit({ config: mustGetLimit('api.write') });

export async function registerCoordinatorRoutes(app: FastifyInstance): Promise<void> {
  app.post('/coordinator-offers', { preHandler: [authMiddleware, writeLimit, validateBody(offerBody)] }, async (req, reply) => {
    const auth = getAuthContext(req);
    const roles = await getEffectiveRoles(auth.participantId);
    if (!roles.some((r) => ROLE_HIERARCHY[r]?.includes(Role.COORDINATOR))) {
      await logAccessDenied({
        participantId: auth.participantId, resource: 'mandate', action: 'C', targetId: null,
        reason: 'coordinator_offer_requires_architect_or_council', ip: req.ip,
      });
      throw new ForbiddenError('coordinator_offer_requires_architect_or_council', { reason: 'coordinator_offer_requires_architect_or_council' });
    }
    const b = req.body as z.infer<typeof offerBody>;
    const m = await proposeCoordinatorMandate(
      { holderId: b.holder_id, scope: b.scope, offerExpiresAt: b.offer_expires_at }, auth.participantId,
    );
    reply.status(201).send({ ...m, audit_id: req.auditId });
  });

  app.post('/coordinator-offers/:id/accept', { preHandler: [authMiddleware, writeLimit, validateParams(uuidIdParams)] }, async (req, reply) => {
    const p = req.params as z.infer<typeof uuidIdParams>;
    const m = await acceptCoordinatorMandate(p.id, getAuthContext(req).participantId);
    reply.send({ ...m, audit_id: req.auditId });
  });

  app.post('/coordinator-offers/:id/decline', { preHandler: [authMiddleware, writeLimit, validateParams(uuidIdParams), validateBody(declineBody)] }, async (req, reply) => {
    const p = req.params as z.infer<typeof uuidIdParams>;
    const b = req.body as z.infer<typeof declineBody>;
    const m = await declineCoordinatorMandate(p.id, getAuthContext(req).participantId, b.reason);
    reply.send({ ...m, audit_id: req.auditId });
  });

  app.post('/direction-decisions', { preHandler: [authMiddleware, writeLimit, validateBody(decisionBody)] }, async (req, reply) => {
    const b = req.body as z.infer<typeof decisionBody>;
    const d = await recordDirectionDecision({
      directionId: b.direction_id, zoneId: b.zone_id, competenceKind: b.competence_kind,
      zoneTopics: b.zone_topics, title: b.title, documentRef: b.document_ref,
      requirements: b.requirements as Parameters<typeof recordDirectionDecision>[0]['requirements'],
      ...(b.permit_ids ? { permitIds: b.permit_ids } : {}),
    }, getAuthContext(req).participantId);
    reply.status(201).send({ ...d, audit_id: req.auditId });
  });
}
