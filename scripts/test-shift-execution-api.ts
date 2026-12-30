// Фаза 5, этап 6а — Smoke по HTTP: права и формат ответов исполнения смены. Успешный старт через HTTP
// недостижим без утверждённых атомов, поэтому смена переводится в работу напрямую.
// Запуск: pnpm tsx scripts/test-shift-execution-api.ts (нужны API, миграции до 090, seed-base).
// Кандидат ID: I.9.09.74.

import 'dotenv/config';

import { Role } from '../src/core/roles.js';
import { changeRoster, getCurrentRoster } from '../src/core/work-cells/roster.js';
import { createShift, createWorkCell } from '../src/core/work-cells/service.js';
import { query, transaction } from '../src/lib/db.js';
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
  refuseProduction('test-shift-execution-api.ts');
  const arch = (await query<{ id: string }>(`SELECT id FROM participants WHERE external_id = 'А00001-1'`))[0]?.id;
  const direction = (await query<{ id: string }>(`SELECT id FROM directions WHERE status = 'active' ORDER BY number LIMIT 1`))[0]?.id;
  if (!arch || !direction) { throw new Error('нужны архитектор и направление (seed-base)'); }
  const person = async (label: string): Promise<{ id: string; token: string }> => {
    const { id, externalId } = await insertSmokeParticipant(direction, `smoke-seapi-${label}-${RUN}`);
    const { accessToken } = await issueTokens({ sub: id, externalId, role: Role.ASSOCIATED, directionId: direction, sessionId: newUUID() });
    return { id, token: accessToken };
  };
  const coordinator = await person('c');
  const worker = await person('w');
  const task = (await query<{ id: string }>(
    `INSERT INTO tasks (external_id, direction_id, description, priority)
     VALUES ($1, $2, 'smoke-seapi', (enum_range(NULL::priority_enum))[1]) RETURNING id`,
    [`СМР-2089-${String(1 + rand(12)).padStart(2, '0')}-${String(1 + rand(28)).padStart(2, '0')}-${String(rand(1000)).padStart(3, '0')}`, direction],
  ))[0]?.id as string;
  const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const mk = async (): Promise<string> => {
    const cell = await createWorkCell(arch, { taskId: task });
    return (await createShift(arch, { workCellId: cell.id, startsAt: `${day}T06:00:00Z`, endsAt: `${day}T10:00:00Z`, basis: 'smoke' })).id;
  };
  const shift = await mk();
  const child = await mk();
  const roster = await getCurrentRoster(shift);
  await changeRoster(arch, shift, {
    expectedVersion: roster.version, reason: 'smoke',
    changes: [{ position: 'coordinator', participantId: coordinator.id }, { position: 'worker_1', participantId: worker.id }],
  });
  const base = `/shifts/${shift}`;
  const why = { reason: 'smoke' };

  eq('1a. без токена: 401', (await api(null, 'POST', `${base}/start`, why)).status, 401);
  eq('1b. готовность исполнителю не видна: 403', (await api(worker.token, 'POST', `${base}/readiness-checks`)).status, 403);
  const ready = await api(coordinator.token, 'POST', `${base}/readiness-checks`);
  eq('1c. координатор видит блокеры', [ready.status, ready.body.data?.verdict, ready.body.data?.blockers.some((b: { code: string }) => b.code === 'work_order_not_accepted')], [200, 'not_ready', true]);
  eq('2a. старт исполнителем: 403', (await api(worker.token, 'POST', `${base}/start`, why)).status, 403);
  const early = await api(coordinator.token, 'POST', `${base}/start`, why);
  eq('2b. старт раньше расписания: 409', [early.status, early.body.details?.reason], [409, 'shift_too_early']);
  eq('2c. без причины: 422', (await api(coordinator.token, 'POST', `${base}/start`, {})).status, 422);

  eq('3a. связь исполнителем: 403', (await api(worker.token, 'POST', `${base}/children`, { child_shift_id: child })).status, 403);
  eq('3b. связь координатором: 201', (await api(coordinator.token, 'POST', `${base}/children`, { child_shift_id: child })).status, 201);
  eq('3c. снятие связи: 200', (await api(coordinator.token, 'DELETE', `${base}/children/${child}`)).status, 200);
  eq('3d. повторное снятие: 404', (await api(coordinator.token, 'DELETE', `${base}/children/${child}`)).status, 404);
  await api(coordinator.token, 'POST', `${base}/children`, { child_shift_id: child });

  eq('4a. отчёт до окончания: 409', (await api(coordinator.token, 'POST', `${base}/reports`, {})).status, 409);
  await transaction(async (c) => {
    await c.query(`UPDATE shifts SET status = 'in_progress' WHERE id = $1`, [shift]);
    await c.query(`INSERT INTO shift_events (shift_id, event_type, actor_id, reason) VALUES ($1, 'started', $2, 'smoke')`, [shift, arch]);
  });
  eq('5a. пауза исполнителем: 403', (await api(worker.token, 'POST', `${base}/pause`, why)).status, 403);
  eq('5b. пауза координатором', (await api(coordinator.token, 'POST', `${base}/pause`, why)).body.data?.status, 'paused');
  eq('5c. закрытие', (await api(coordinator.token, 'POST', `${base}/close`, why)).body.data?.status, 'closed');
  eq('6a. отчёт: 201, версия 1', (await api(coordinator.token, 'POST', `${base}/reports`, {})).body.data?.version, 1);
  eq('6b. исполнитель отчёт не читает: 403', (await api(worker.token, 'GET', `${base}/reports`)).status, 403);
  eq('6c. координатор читает', (await api(coordinator.token, 'GET', `${base}/reports`)).body.data?.length, 1);
  const agg = await api(coordinator.token, 'POST', `${base}/aggregate-reports`, {});
  eq('6d. сводка неполная', [agg.status, agg.body.data?.state, agg.body.data?.snapshot.missing], [201, 'partial', [child]]);
  eq('6e. список сводок', (await api(coordinator.token, 'GET', `${base}/aggregate-reports`)).body.data?.length, 1);
  eq('6f. после старта связь не снять: 409', (await api(coordinator.token, 'DELETE', `${base}/children/${child}`)).status, 409);
}

main()
  .then(() => { console.log(failed === 0 ? '\nOK: 0 failed' : `\n${failed} failed`); })
  .catch((e) => { failed++; console.error(e); })
  .finally(async () => { await gracefulShutdown(); process.exit(failed === 0 ? 0 : 1); });
