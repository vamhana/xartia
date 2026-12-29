// Фаза 4, этап 5 — Smoke по HTTP: права и путь «наряд -> принятие -> план участнику -> подтверждение».
// Запуск: pnpm tsx scripts/test-work-order-api.ts (нужны API, миграции до 087, seed-base).
// Кандидат ID: I.9.09.71.

import 'dotenv/config';

import { Role } from '../src/core/roles.js';
import { changeRoster, getCurrentRoster } from '../src/core/work-cells/roster.js';
import { createShift, createWorkCell } from '../src/core/work-cells/service.js';
import { query } from '../src/lib/db.js';
import { newUUID } from '../src/lib/id.js';
import { gracefulShutdown } from '../src/lib/shutdown.js';
import { issueTokens } from '../src/security/jwt.js';

import { refuseProduction } from './lib/refuse-production.js';
import { insertSmokeParticipant } from './lib/smoke-participant.js';

const BASE = process.env['API_URL'] ?? 'http://localhost:3000';
const RUN = Date.now().toString(36);
let failed = 0;
function eq(label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { console.log(`PASS  ${label}`); return; }
  failed++;
  console.log(`FAIL  ${label}  ${JSON.stringify({ actual, expected })}`);
}
interface Res { status: number; body: any }
async function api(token: string | null, method: string, path: string, body?: unknown): Promise<Res> {
  const headers: Record<string, string> = {};
  if (token) { headers['Authorization'] = `Bearer ${token}`; }
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; }
  const res = await fetch(`${BASE}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}
const rand = (n: number): number => Math.floor(Math.random() * n);

async function main(): Promise<void> {
  refuseProduction('test-work-order-api.ts');
  const arch = (await query<{ id: string }>(`SELECT id FROM participants WHERE external_id = 'А00001-1'`))[0]?.id;
  const direction = (await query<{ id: string }>(`SELECT id FROM directions WHERE status = 'active' ORDER BY number LIMIT 1`))[0]?.id;
  if (!arch || !direction) { throw new Error('нужны архитектор и направление (seed-base)'); }
  const person = async (label: string): Promise<{ id: string; token: string }> => {
    const { id, externalId } = await insertSmokeParticipant(direction, `smoke-woapi-${label}-${RUN}`);
    const { accessToken } = await issueTokens({ sub: id, externalId, role: Role.ASSOCIATED, directionId: direction, sessionId: newUUID() });
    return { id, token: accessToken };
  };
  const coordinator = await person('c');
  const worker = await person('w');
  const outsider = await person('o');
  const task = (await query<{ id: string }>(
    `INSERT INTO tasks (external_id, direction_id, description, priority)
     VALUES ($1, $2, 'smoke-woapi', (enum_range(NULL::priority_enum))[1]) RETURNING id`,
    [`СМР-2092-${String(1 + rand(12)).padStart(2, '0')}-${String(1 + rand(28)).padStart(2, '0')}-${String(rand(1000)).padStart(3, '0')}`, direction],
  ))[0]?.id as string;
  const cell = await createWorkCell(arch, { taskId: task });
  const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const shift = (await createShift(arch, { workCellId: cell.id, startsAt: `${day}T06:00:00Z`, endsAt: `${day}T10:00:00Z`, basis: 'smoke' })).id;
  const roster = await getCurrentRoster(shift);
  await changeRoster(arch, shift, {
    expectedVersion: roster.version, reason: 'smoke',
    changes: [{ position: 'coordinator', participantId: coordinator.id }, { position: 'worker_1', participantId: worker.id }],
  });

  const path = `/shifts/${shift}/work-order`;
  const order = { expected_version: 0, reason: 'smoke', items: [{ task_id: task, participant_id: worker.id }] };
  eq('1a. без токена: 401', (await api(null, 'GET', path)).status, 401);
  eq('1b. постороннему наряд не виден: 403', (await api(outsider.token, 'GET', path)).status, 403);
  eq('1c. участник смены читает: 200, наряда нет', [(await api(worker.token, 'GET', path)).body.data], [null]);
  eq('1d. исполнитель не меняет наряд: 403', (await api(worker.token, 'PUT', path, order)).status, 403);
  eq('1e. лишнее поле: 422', (await api(coordinator.token, 'PUT', path, { ...order, status: 'accepted' })).status, 422);
  const saved = await api(coordinator.token, 'PUT', path, order);
  eq('2a. координатор сохраняет черновик', [saved.status, saved.body.data?.state], [200, 'draft']);
  const step = `${path}/${saved.body.data.versionId}`;
  eq('2b. принять черновик: 409', (await api(coordinator.token, 'POST', `${step}/accept`)).status, 409);
  eq('2c. передача', (await api(coordinator.token, 'POST', `${step}/submit`)).body.data?.state, 'submitted');
  eq('2d. принятие', (await api(coordinator.token, 'POST', `${step}/accept`)).body.data?.state, 'accepted');

  const plan = { participant_id: worker.id, timezone: 'UTC', available_minutes: 240, blocks: [{ task_id: task, planned_minutes: 60 }] };
  eq('3a. исполнитель не готовит план по наряду: 403', (await api(worker.token, 'POST', `/shifts/${shift}/participant-plans`, plan)).status, 403);
  eq('3b. координатор готовит: 201', (await api(coordinator.token, 'POST', `/shifts/${shift}/participant-plans`, plan)).status, 201);
  const own = await api(worker.token, 'GET', `/learning/day-plans/me/${day}`);
  eq('3c. участник видит связь со сменой', [own.body.status, own.body.blocks?.[0]?.shiftId], ['draft', shift]);
  eq('3d. участник подтверждает сам', (await api(worker.token, 'POST', `/learning/day-plans/me/${day}/confirm`)).body.status, 'confirmed');

  const current = await getCurrentRoster(shift);
  await changeRoster(arch, shift, { expectedVersion: current.version, reason: 'smoke', changes: [{ position: 'worker_2', participantId: outsider.id }] });
  const issues = await api(worker.token, 'GET', `/day-plan-issues?date=${day}`);
  eq('4a. участник видит причину', issues.body.data, [{ shiftId: shift, reasons: ['roster_changed'] }]);
  eq('4b. чужие пометки не видны', (await api(coordinator.token, 'GET', `/day-plan-issues?date=${day}`)).body.data, []);
  eq('4c. подтвердить нельзя: 409', (await api(worker.token, 'POST', `/learning/day-plans/me/${day}/confirm`)).status, 409);

  const signal = { date: day, shift_id: shift, description: 'smoke', justification: 'smoke', priority: 'standard' };
  eq('5a. сигнал по своему плану: 201', (await api(worker.token, 'POST', '/day-plan-signals', signal)).status, 201);
  eq('5b. без своего плана: 404', (await api(coordinator.token, 'POST', '/day-plan-signals', signal)).status, 404);
  eq('5c. чужого участника подставить нельзя: 422',
    (await api(coordinator.token, 'POST', '/day-plan-signals', { ...signal, participant_id: worker.id })).status, 422);
}

main()
  .then(() => { console.log(failed === 0 ? '\nOK: 0 failed' : `\n${failed} failed`); })
  .catch((e) => { failed++; console.error(e); })
  .finally(async () => { await gracefulShutdown(); process.exit(failed === 0 ? 0 : 1); });
