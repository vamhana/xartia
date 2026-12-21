// Фаза 2, этап 2 — Smoke: рабочие ячейки и смены (миграция 077).
//
// Прямой DB-скрипт (без API). Настоящий код сервиса и настоящие транзакции;
// параллельные сценарии ДОЛЖНЫ фиксироваться (иначе блокировка и исключающее
// ограничение не проверить), поэтому в отличие от смоука crosswalk здесь нет
// общего отката. Следы (задача, рабочие ячейки, смены, события) помечены
// описанием задачи «smoke-work-cells» и в конце удаляются best-effort: удаление
// требует суперпользователя БД (история и смены неизменяемы триггерами, смоук
// отключает их только на время очистки через session_replication_role).
// Если прав нет, очистка пропускается с сообщением, на работу БД это не влияет.
//
// Проверяет на реальном Postgres:
//   * сетка из четырёх слотов суток UTC (00–04, 06–10, 12–16, 18–22; миграция 080):
//     любой другой интервал отвергнут и сервисом, и самой БД; пятой смены в сутках нет;
//   * повтор слота отклонён, соседние слоты разрешены (два часа перехода), отменённые
//     смены не занимают слот;
//   * перенос (только в свободный слот) и отмена пишут историю, повторы идемпотентны;
//   * участники в разных часовых поясах = один и тот же абсолютный интервал,
//     «наивное» время отвергается, смена не пересекает полночь UTC;
//   * параллельность: 8 одновременных вставок в 4 слота дают ровно 4 смены,
//     6 одинаковых слотов ровно 1;
//   * прямой SQL не обходит гарантии (удаление, правка ячейки, снятие отмены,
//     правка истории, смена без события, неверная форма события, смена вне сетки);
//   * (в откатываемой транзакции) резервный триггер лимита суток работает без сетки,
//     а старую смену вне сетки при ограничении NOT VALID можно отменить;
//   * прежние cells, cell_members и participants.cell_id не затронуты.
//
// Запуск: pnpm tsx scripts/test-work-cells-shifts.ts
// Требует применённые миграции (включая 077) и хотя бы одного участника и одно направление
// (после seed-base и ensure-architect).

import 'dotenv/config';

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ConflictError, NotFoundError, ValidationError } from '../src/core/errors.js';
import {
  cancelShift,
  createShift,
  createWorkCell,
  getShift,
  getShiftHistory,
  listShifts,
  rescheduleShift,
} from '../src/core/work-cells/service.js';
import { slotInterval, type ShiftSlot } from '../src/core/work-cells/shift-rules.js';
import { query, transaction } from '../src/lib/db.js';
import { gracefulShutdown } from '../src/lib/shutdown.js';

import { refuseProduction } from './lib/refuse-production.js';

const MARKER = 'smoke-work-cells';

let failed = 0;
function pass(label: string): void { console.log(`PASS  ${label}`); }
function fail(label: string, detail: unknown): void {
  failed++;
  console.log(`FAIL  ${label}  ${JSON.stringify(detail)}`);
}
function eq(label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { pass(label); } else { fail(label, { actual, expected }); }
}

async function outcome(p: Promise<unknown>): Promise<{ ok: true } | { ok: false; error: unknown }> {
  try { await p; return { ok: true }; } catch (error) { return { ok: false, error }; }
}
async function expectConflict(label: string, p: Promise<unknown>, reason: string): Promise<void> {
  const r = await outcome(p);
  if (r.ok) { fail(label, 'no error thrown'); return; }
  const got = r.error instanceof ConflictError ? (r.error.details as { reason?: string } | undefined)?.reason : String(r.error);
  eq(label, got, reason);
}
async function expectError(label: string, p: Promise<unknown>, cls: new (...a: never[]) => Error): Promise<void> {
  const r = await outcome(p);
  if (r.ok) { fail(label, 'no error thrown'); return; }
  if (r.error instanceof cls) { pass(label); } else { fail(label, String(r.error)); }
}
/** Прямой SQL в отдельной транзакции; возвращает сообщение ошибки или null. */
async function rawError(sql: string, params: unknown[] = []): Promise<string | null> {
  try {
    await transaction(async (c) => { await c.query(sql, params); });
    return null;
  } catch (e) { return e instanceof Error ? e.message : String(e); }
}
const q = async (sql: string, p: unknown[] = []): Promise<any[]> => query(sql, p);

const DAY = '2098-03-10';
const at = (day: string, hhmm: string): string => `${day}T${hhmm}:00Z`;
/** Слот суток UTC (1–4) как пара startsAt и endsAt в ISO. */
const sl = (day: string, n: ShiftSlot): { startsAt: string; endsAt: string } => {
  const i = slotInterval(day, n);
  return { startsAt: i.startsAt.toISOString(), endsAt: i.endsAt.toISOString() };
};
const nextDay = (day: string, n = 1): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [k, sql] of [
    ['cells', 'SELECT count(*)::int AS n FROM cells'],
    ['cell_members', 'SELECT count(*)::int AS n FROM cell_members'],
    ['participants_with_cell', 'SELECT count(*)::int AS n FROM participants WHERE cell_id IS NOT NULL'],
  ] as const) { out[k] = ((await q(sql))[0] as { n: number }).n; }
  return out;
}

async function scenario(): Promise<void> {
  const actor = (await q('SELECT id FROM participants WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1'))[0]?.id as string | undefined;
  const direction = (await q('SELECT id FROM directions LIMIT 1'))[0]?.id as string | undefined;
  if (!actor || !direction) { fail('0. есть участник и направление (seed-base, ensure-architect)', { actor, direction }); return; }

  let taskId = '';
  for (let i = 0; i < 40 && !taskId; i++) {
    const ext = `СМК-2098-${String(1 + (Math.random() * 12 | 0)).padStart(2, '0')}-${String(1 + (Math.random() * 28 | 0)).padStart(2, '0')}-${String(Math.random() * 1000 | 0).padStart(3, '0')}`;
    try {
      taskId = (await q(
        `INSERT INTO tasks (external_id, direction_id, description, priority)
         VALUES ($1, $2, $3, (enum_range(NULL::priority_enum))[1]) RETURNING id`, [ext, direction, MARKER],
      ))[0].id as string;
    } catch { /* занятый external_id, пробуем другой */ }
  }
  if (!taskId) { fail('0. тестовая задача создана', 'не удалось подобрать external_id'); return; }
  const legacyBefore = await counts();
  pass('0. подготовка: актёр, направление, тестовая задача');

  // ── 1. Рабочая ячейка ────────────────────────────────────────────────
  const cell = await createWorkCell(actor, { taskId });
  eq('1a. рабочая ячейка создана под задачу, направление взято из задачи', [cell.taskId === taskId, cell.directionId === direction, cell.status], [true, true, 'active']);
  await expectError('1b. неизвестная задача → NotFound', createWorkCell(actor, { taskId: '00000000-0000-4000-8000-000000000000' }), NotFoundError);
  await expectError('1c. не UUID → ValidationError', createWorkCell(actor, { taskId: 'abc' }), ValidationError);
  await expectError('1d. неизвестный актёр → NotFound', createWorkCell('00000000-0000-4000-8000-000000000000', { taskId }), NotFoundError);

  // ── 2. Четыре слота суток UTC ────────────────────────────────────────
  const four = [];
  for (const n of [1, 2, 3, 4] as const) { four.push(await createShift(actor, { workCellId: cell.id, ...sl(DAY, n), basis: 'смена по плану' })); }
  eq('2a. четыре слота суток 00–04, 06–10, 12–16, 18–22 UTC заняты', four.map((x) => x.startsAt.slice(11, 16)), ['00:00', '06:00', '12:00', '18:00']);
  eq('2b. список смен ячейки по возрастанию начала', (await listShifts(cell.id)).map((x) => x.id), four.map((x) => x.id));
  await expectError('2c. пятой смены в сутках нет: интервал вне сетки отвергнут (ValidationError)', createShift(actor, { workCellId: cell.id, startsAt: at(DAY, '22:00'), endsAt: at(DAY, '23:00'), basis: 'лишняя' }), ValidationError);
  await expectConflict('2d. все слоты суток заняты: повтор слота отклонён (триггер лимита срабатывает раньше EXCLUDE): shift_day_limit', createShift(actor, { workCellId: cell.id, ...sl(DAY, 4), basis: 'лишняя' }), 'shift_day_limit');
  const d2 = nextDay(DAY);
  const nextDayShift = await createShift(actor, { workCellId: cell.id, ...sl(d2, 1), basis: 'следующие сутки' });
  eq('2e. на следующие сутки слот свободен', nextDayShift.status, 'planned');

  // ── 3. Пересечения и соседние слоты ──────────────────────────────────
  const cellB = await createWorkCell(actor, { taskId });
  const b1 = await createShift(actor, { workCellId: cellB.id, ...sl(DAY, 3), basis: 'b1' });
  await expectConflict('3a. тот же слот отклонён: shift_overlap', createShift(actor, { workCellId: cellB.id, ...sl(DAY, 3), basis: 'x' }), 'shift_overlap');
  await expectError('3b. интервал вне сетки, захватывающий занятый слот, отвергнут как вне сетки (ValidationError)', createShift(actor, { workCellId: cellB.id, startsAt: at(DAY, '11:00'), endsAt: at(DAY, '15:00'), basis: 'x' }), ValidationError);
  const adj = await createShift(actor, { workCellId: cellB.id, ...sl(DAY, 4), basis: 'соседний слот справа' });
  const adjBefore = await createShift(actor, { workCellId: cellB.id, ...sl(DAY, 2), basis: 'соседний слот слева' });
  eq('3c. соседние слоты 06–10, 12–16 и 18–22 одной ячейки разрешены (между ними два часа перехода)', [adj.status, adjBefore.status], ['planned', 'planned']);
  const cellC = await createWorkCell(actor, { taskId });
  const c1 = await createShift(actor, { workCellId: cellC.id, ...sl(DAY, 3), basis: 'в другой ячейке' });
  eq('3d. тот же слот в другой рабочей ячейке разрешён', c1.status, 'planned');

  // ── 4. Отменённые не занимают слот ───────────────────────────────────
  const cancelled = await cancelShift(actor, b1.id, 'не нужна');
  eq('4a. отмена: статус cancelled', cancelled.status, 'cancelled');
  const reuse = await createShift(actor, { workCellId: cellB.id, ...sl(DAY, 3), basis: 'на месте отменённой' });
  eq('4b. на месте отменённой смены можно создать новую', reuse.status, 'planned');
  const cancelFirst = await cancelShift(actor, four[0]!.id, 'сняли с плана');
  const refill = await createShift(actor, { workCellId: cell.id, ...sl(DAY, 1), basis: 'замена в слоте' });
  eq('4c. отменённая смена не занимает слот', [cancelFirst.status, refill.status], ['cancelled', 'planned']);
  eq('4d. по умолчанию список без отменённых, с флагом показывает все', [(await listShifts(cell.id, { from: at(DAY, '00:00'), to: at(d2, '00:00') })).length, (await listShifts(cell.id, { from: at(DAY, '00:00'), to: at(d2, '00:00'), includeCancelled: true })).length], [4, 5]);

  // ── 5. Перенос, история, идемпотентность ─────────────────────────────
  const cellD = await createWorkCell(actor, { taskId });
  const s1 = await createShift(actor, { workCellId: cellD.id, ...sl(DAY, 2), basis: 'исходное' });
  await createShift(actor, { workCellId: cellD.id, ...sl(DAY, 4), basis: 'соседняя' });
  await expectError('5a. перенос вне сетки отвергнут (ValidationError): сдвиг на час невозможен', rescheduleShift(actor, s1.id, { startsAt: at(DAY, '07:00'), endsAt: at(DAY, '11:00'), reason: 'сдвиг на час' }), ValidationError);
  const moved = await rescheduleShift(actor, s1.id, { ...sl(DAY, 3), reason: 'перенос в слот 3' });
  eq('5b. перенос в свободный слот меняет интервал', [moved.startsAt, moved.endsAt], [sl(DAY, 3).startsAt, sl(DAY, 3).endsAt]);
  await expectConflict('5c. перенос в занятый слот отклонён: shift_overlap', rescheduleShift(actor, s1.id, { ...sl(DAY, 4), reason: 'x' }), 'shift_overlap');
  eq('5d. после отклонённого переноса смена не изменилась', (await getShift(s1.id)).startsAt, moved.startsAt);
  const again = await rescheduleShift(actor, s1.id, { ...sl(DAY, 3), reason: 'повтор' });
  eq('5e. повторный перенос в тот же слот ничего не меняет', again.startsAt, moved.startsAt);
  await cancelShift(actor, s1.id, 'отмена после переноса');
  const cancelAgain = await cancelShift(actor, s1.id, 'повторная отмена');
  eq('5f. повторная отмена идемпотентна', cancelAgain.status, 'cancelled');
  await expectConflict('5g. отменённую смену перенести нельзя: shift_cancelled_final', rescheduleShift(actor, s1.id, { ...sl(DAY, 1), reason: 'x' }), 'shift_cancelled_final');
  const hist = await getShiftHistory(s1.id);
  eq('5h. история: created → rescheduled → cancelled, без лишних событий от повторов и отклонённых попыток', hist.map((h) => h.eventType), ['created', 'rescheduled', 'cancelled']);
  eq('5i. событие переноса хранит старый и новый интервал и причину', [hist[1]?.oldStartsAt, hist[1]?.newStartsAt, hist[1]?.reason], [s1.startsAt, moved.startsAt, 'перенос в слот 3']);
  eq('5j. порядок событий устойчив (seq возрастает)', hist.every((h, i) => i === 0 || h.seq > hist[i - 1]!.seq), true);

  // ── 6. Время: пояса, наивное время, сетка ────────────────────────────
  const cellE = await createWorkCell(actor, { taskId });
  const e1 = await createShift(actor, { workCellId: cellE.id, startsAt: '2098-03-10T02:00:00+02:00', endsAt: '2098-03-10T06:00:00+02:00', basis: 'в поясе +2' });
  eq('6a. 02:00–06:00 при +02:00 хранится как слот 00:00–04:00 UTC', [e1.startsAt.slice(0, 16), e1.endsAt.slice(0, 16)], ['2098-03-10T00:00', '2098-03-10T04:00']);
  await expectConflict('6b. тот же слот, записанный в UTC, это пересечение', createShift(actor, { workCellId: cellE.id, ...sl(DAY, 1), basis: 'x' }), 'shift_overlap');
  await expectError('6c. время без смещения отвергнуто (ValidationError)', createShift(actor, { workCellId: cellE.id, startsAt: '2098-03-10T06:00:00', endsAt: '2098-03-10T10:00:00', basis: 'x' }), ValidationError);
  await expectError('6d. начало не раньше конца отвергнуто', createShift(actor, { workCellId: cellE.id, startsAt: at(DAY, '08:00'), endsAt: at(DAY, '08:00'), basis: 'x' }), ValidationError);
  await expectError('6e. пустое основание отвергнуто', createShift(actor, { workCellId: cellE.id, ...sl(DAY, 2), basis: '  ' }), ValidationError);
  eq('6f. смена не пересекает полночь UTC: слот 4 заканчивается в 22:00 того же дня', [four[3]!.startsAt.slice(0, 10), four[3]!.endsAt.slice(0, 16)], [DAY, `${DAY}T22:00`]);
  const offGrid: Array<[string, string]> = [
    [at(DAY, '22:00'), at(d2, '02:00')], [at(DAY, '01:00'), at(DAY, '05:00')], [at(DAY, '04:00'), at(DAY, '08:00')],
    [at(DAY, '00:00'), at(DAY, '06:00')], [at(DAY, '06:00'), at(DAY, '09:00')], [at(DAY, '06:30'), at(DAY, '10:30')],
    [at(DAY, '00:00'), at(DAY, '08:00')], [`${DAY}T06:00:00.500Z`, `${DAY}T10:00:00.500Z`],
  ];
  const rejected = await Promise.all(offGrid.map(async ([st, en]) => {
    const r = await outcome(createShift(actor, { workCellId: cellE.id, startsAt: st, endsAt: en, basis: 'вне сетки' }));
    return !r.ok && r.error instanceof ValidationError;
  }));
  eq('6g. восемь интервалов вне сетки (через полночь, сдвиг на час, не та длина, не целые часы, доли секунды) отвергнуты', rejected, offGrid.map(() => true));
  eq('6h. отвергнутые интервалы ничего не создали: в ячейке одна смена', (await listShifts(cellE.id, { includeCancelled: true })).length, 1);

  // ── 7. Параллельность ────────────────────────────────────────────────
  const cellG = await createWorkCell(actor, { taskId });
  const par = await Promise.allSettled(([1, 2, 3, 4, 1, 2, 3, 4] as const).map((n, i) => createShift(actor, {
    workCellId: cellG.id, ...sl(DAY, n), basis: `гонка ${i}`,
  })));
  const okN = par.filter((r) => r.status === 'fulfilled').length;
  const refused = par.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictError
    && ['shift_overlap', 'shift_day_limit'].includes((r.reason.details as { reason?: string })?.reason ?? '')).length;
  eq('7a. 8 параллельных вставок в 4 слота (по две на слот): ровно 4 успешны, 4 отклонены как shift_overlap или shift_day_limit', [okN, refused], [4, 4]);
  eq('7b. в БД ровно 4 неотменённые смены, по одной на слот', ((await q(`SELECT count(DISTINCT starts_at)::int AS n FROM shifts WHERE work_cell_id = $1 AND status <> 'cancelled'`, [cellG.id]))[0] as { n: number }).n, 4);
  const cellH = await createWorkCell(actor, { taskId });
  const dup = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => createShift(actor, { workCellId: cellH.id, ...sl(DAY, 3), basis: `одинаковая ${i}` })));
  eq('7c. 6 одинаковых слотов одновременно: ровно 1 успешна, 5 с ConflictError',
    [dup.filter((r) => r.status === 'fulfilled').length, dup.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictError).length], [1, 5]);
  const cellI = await createWorkCell(actor, { taskId });
  const i1 = await createShift(actor, { workCellId: cellI.id, ...sl(DAY, 1), basis: 'i1' });
  const i2 = await createShift(actor, { workCellId: cellI.id, ...sl(DAY, 2), basis: 'i2' });
  const mv = await Promise.allSettled([
    rescheduleShift(actor, i1.id, { ...sl(DAY, 3), reason: 'в общий слот' }),
    rescheduleShift(actor, i2.id, { ...sl(DAY, 3), reason: 'в общий слот' }),
  ]);
  eq('7d. два параллельных переноса в один слот: выигрывает ровно один', mv.filter((r) => r.status === 'fulfilled').length, 1);

  // Параллельные операции над ОДНОЙ сменой: строка блокируется, повторы не дублируют историю.
  const cellJ = await createWorkCell(actor, { taskId });
  const j1 = await createShift(actor, { workCellId: cellJ.id, ...sl(DAY, 1), basis: 'j1' });
  const cancels = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => cancelShift(actor, j1.id, `параллельная отмена ${i}`)));
  eq('7e. 6 параллельных отмен одной смены: все успешны, событие «cancelled» ровно одно',
    [cancels.every((r) => r.status === 'fulfilled'), (await getShiftHistory(j1.id)).filter((h) => h.eventType === 'cancelled').length], [true, 1]);
  const j2 = await createShift(actor, { workCellId: cellJ.id, ...sl(DAY, 2), basis: 'j2' });
  const moves = await Promise.allSettled([
    rescheduleShift(actor, j2.id, { ...sl(DAY, 3), reason: 'вариант A' }),
    rescheduleShift(actor, j2.id, { ...sl(DAY, 4), reason: 'вариант B' }),
  ]);
  const jh = await getShiftHistory(j2.id);
  eq('7f. два параллельных переноса одной смены выстраиваются в цепочку: старый интервал второго события = новому первого',
    [moves.every((r) => r.status === 'fulfilled'), jh.length, jh[2]?.oldStartsAt === jh[1]?.newStartsAt], [true, 3, true]);

  // ── 8. Прямой SQL не обходит гарантии ────────────────────────────────
  const msg = async (label: string, sql: string, params: unknown[], prefix: string): Promise<void> => {
    const m = await rawError(sql, params);
    if (m?.startsWith(prefix)) { pass(label); } else { fail(label, { получено: m }); }
  };
  const GRID = 'new row for relation "shifts" violates check constraint "shifts_slot_grid"';
  await msg('8a. удалить смену нельзя: shift_immutable', 'DELETE FROM shifts WHERE id = $1', [adj.id], 'shift_immutable');
  await msg('8b. перенести смену в другую ячейку нельзя: shift_immutable', 'UPDATE shifts SET work_cell_id = $2 WHERE id = $1', [adj.id, cellC.id], 'shift_immutable');
  await msg('8c. править основание нельзя: shift_immutable', "UPDATE shifts SET basis = 'другое' WHERE id = $1", [adj.id], 'shift_immutable');
  await msg('8d. снять отмену нельзя: shift_cancelled_final', "UPDATE shifts SET status = 'planned' WHERE id = $1", [cancelled.id], 'shift_cancelled_final');
  await msg('8e. править историю нельзя: work_append_only', "UPDATE shift_events SET reason = 'x' WHERE shift_id = $1", [s1.id], 'work_append_only');
  await msg('8f. удалять историю нельзя: work_append_only', 'DELETE FROM shift_events WHERE shift_id = $1', [s1.id], 'work_append_only');
  await msg('8g. очищать историю нельзя: work_append_only', 'TRUNCATE shift_events', [], 'work_append_only');
  await msg('8h. TRUNCATE shifts CASCADE нельзя: work_append_only', 'TRUNCATE shifts CASCADE', [], 'work_append_only');
  eq('8h2. TRUNCATE shifts, shift_events отклоняется (ссылки из ростера и истории)', (await rawError('TRUNCATE shifts, shift_events')) !== null, true);
  eq('8h3. обычный TRUNCATE shifts отклоняется (ссылка из истории)', (await rawError('TRUNCATE shifts')) !== null, true);
  const free1 = sl(DAY, 1);
  await msg('8i. смена без события истории не фиксируется: shift_history_missing',
    "INSERT INTO shifts (work_cell_id, starts_at, ends_at, basis, created_by) VALUES ($1, $3, $4, 'без истории', $2)", [cellC.id, actor, free1.startsAt, free1.endsAt], 'shift_history_missing');
  await msg('8j. прямой перенос без события не фиксируется: shift_history_missing',
    'UPDATE shifts SET starts_at = $2, ends_at = $3 WHERE id = $1', [adj.id, sl(DAY, 1).startsAt, sl(DAY, 1).endsAt], 'shift_history_missing');
  await msg('8k. событие неверной формы отвергнуто (shift_events_shape)',
    "INSERT INTO shift_events (shift_id, event_type, actor_id, reason, old_starts_at, old_ends_at, new_starts_at, new_ends_at) VALUES ($1, 'created', $2, 'x', now(), now(), now(), now())", [adj.id, actor], 'new row for relation "shift_events" violates check constraint "shift_events_shape"');
  await msg('8l. начало не раньше конца отвергнуто (shifts_interval_check)',
    "INSERT INTO shifts (work_cell_id, starts_at, ends_at, basis, created_by) VALUES ($1, '2098-06-01T06:00:00Z', '2098-06-01T06:00:00Z', 'x', $2)", [cellC.id, actor], 'new row for relation "shifts" violates check constraint "shifts_interval_check"');
  await msg('8m. смена вне сетки не вставляется прямым SQL: shifts_slot_grid',
    "INSERT INTO shifts (work_cell_id, starts_at, ends_at, basis, created_by) VALUES ($1, '2098-06-02T01:00:00Z', '2098-06-02T05:00:00Z', 'x', $2)", [cellC.id, actor], GRID);
  await msg('8n. слот неверной длины не вставляется прямым SQL: shifts_slot_grid',
    "INSERT INTO shifts (work_cell_id, starts_at, ends_at, basis, created_by) VALUES ($1, '2098-06-02T06:00:00Z', '2098-06-02T09:00:00Z', 'x', $2)", [cellC.id, actor], GRID);
  await msg('8o. начало не на целом часе слота не вставляется: shifts_slot_grid',
    "INSERT INTO shifts (work_cell_id, starts_at, ends_at, basis, created_by) VALUES ($1, '2098-06-02T06:30:00Z', '2098-06-02T10:30:00Z', 'x', $2)", [cellC.id, actor], GRID);
  await msg('8p. запланированную смену нельзя сдвинуть с сетки прямым SQL: shifts_slot_grid',
    "UPDATE shifts SET starts_at = starts_at + INTERVAL '1 hour', ends_at = ends_at + INTERVAL '1 hour' WHERE id = $1", [reuse.id], GRID);
  eq('8q. отклонённые обходы ничего не оставили: смена adj без изменений',
    (await getShift(adj.id)).startsAt, adj.startsAt);
  await q("UPDATE work_cells SET status = 'closed' WHERE id = $1", [cellC.id]);
  await expectConflict('8r. в закрытую рабочую ячейку смены не добавляются: work_cell_closed', createShift(actor, { workCellId: cellC.id, ...sl(DAY, 2), basis: 'x' }), 'work_cell_closed');

  // ── 8s. DDL в откатываемых транзакциях ───────────────────────────────
  // Резервный триггер лимита суток при сетке недостижим обычным путём, а «старая смена вне сетки»
  // возможна только на данных, созданных до миграции 080. Оба случая проверяются на настоящей БД
  // внутри транзакций, которые в конце откатываются (ограничение возвращается на место).
  const migration = readFileSync(fileURLToPath(new URL('../db/migrations/080_shift_slot_grid.sql', import.meta.url)), 'utf8');
  const addGrid = /ALTER TABLE shifts\s+ADD CONSTRAINT shifts_slot_grid[\s\S]*?NOT VALID;/.exec(migration)?.[0];
  if (!addGrid) { fail('8s. в миграции 080 найден оператор ADD CONSTRAINT', null); }
  else {
    const ROLLBACK = new Error('smoke-rollback');
    let skipped: string | null = null;
    const inRolledBackTx = async (label: string, body: (c: import('pg').PoolClient) => Promise<void>): Promise<void> => {
      try {
        await transaction(async (c) => {
          try { await c.query('ALTER TABLE shifts DROP CONSTRAINT shifts_slot_grid'); } catch (e) { skipped = e instanceof Error ? e.message : String(e); throw ROLLBACK; }
          await body(c);
          throw ROLLBACK;
        });
      } catch (e) { if (e !== ROLLBACK) { fail(label, String(e)); } }
    };

    let dayLimit: string | undefined;
    await inRolledBackTx('8s. транзакция без ограничения сетки (лимит суток)', async (c) => {
      const cellL = await createWorkCell(actor, { taskId }, { client: c });
      const day3 = nextDay(DAY, 2);
      for (const n of [1, 2, 3, 4] as const) {
        const i = sl(day3, n);
        await c.query('INSERT INTO shifts (work_cell_id, starts_at, ends_at, basis, created_by) VALUES ($1, $2, $3, $4, $5)', [cellL.id, i.startsAt, i.endsAt, `слот ${n}`, actor]);
      }
      await c.query('SAVEPOINT fifth');
      try {
        await c.query("INSERT INTO shifts (work_cell_id, starts_at, ends_at, basis, created_by) VALUES ($1, $2, $3, 'пятая', $4)", [cellL.id, `${day3}T22:00:00Z`, `${day3}T23:00:00Z`, actor]);
        dayLimit = 'no error';
      } catch (e) { dayLimit = e instanceof Error ? e.message.split(':')[0] : String(e); }
      await c.query('ROLLBACK TO fifth');
    });

    let legacyCancelled: string | undefined;
    await inRolledBackTx('8t. транзакция со старой сменой вне сетки', async (c) => {
      const cellL = await createWorkCell(actor, { taskId }, { client: c });
      const day4 = nextDay(DAY, 3);
      const legacy = (await c.query(
        "INSERT INTO shifts (work_cell_id, starts_at, ends_at, basis, created_by) VALUES ($1, $2, $3, 'старая смена вне сетки', $4) RETURNING id",
        [cellL.id, `${day4}T01:00:00Z`, `${day4}T05:00:00Z`, actor],
      )).rows[0] as { id: string };
      await c.query("INSERT INTO shift_events (shift_id, event_type, actor_id, reason, new_starts_at, new_ends_at) VALUES ($1, 'created', $2, 'старая смена', $3, $4)",
        [legacy.id, actor, `${day4}T01:00:00Z`, `${day4}T05:00:00Z`]);
      // ALTER TABLE невозможен, пока в очереди отложенные проверки: «проигрываем» их (история есть, проверка пройдёт).
      await c.query('SET CONSTRAINTS ALL IMMEDIATE');
      await c.query(addGrid);
      await c.query('SET CONSTRAINTS ALL DEFERRED');
      legacyCancelled = (await cancelShift(actor, legacy.id, 'отмена старой смены', { client: c })).status;
    });

    if (skipped !== null) {
      console.log(`SKIP  8s–8u. нужны права владельца таблицы shifts (ALTER TABLE): ${skipped}`);
    } else {
      eq('8s. без сетки пятую смену суток останавливает резервный триггер: shift_day_limit', dayLimit, 'shift_day_limit');
      eq('8t. старая смена вне сетки при ограничении NOT VALID отменяется (отменённые из проверки исключены)', legacyCancelled, 'cancelled');
    }
    const restored = ((await q("SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'shifts_slot_grid' AND conrelid = 'shifts'::regclass"))[0] as { n: number }).n;
    eq('8u. после откатов ограничение shifts_slot_grid на месте', restored, 1);
  }

  // ── 9. Прежняя модель не затронута ───────────────────────────────────
  eq('9. прежние cells, cell_members и participants.cell_id не изменились', await counts(), legacyBefore);
}

/**
 * Удаляет все следы смоука (по маркеру в описании задачи), в том числе от прошлых
 * аварийно прерванных запусков. Нужны права суперпользователя; без них пропуск.
 */
async function cleanup(): Promise<void> {
  try {
    await transaction(async (c) => {
      await c.query("SET LOCAL session_replication_role = 'replica'");
      const tasks = (await c.query('SELECT id FROM tasks WHERE description = $1', [MARKER])).rows.map((r: { id: string }) => r.id);
      const cells = (await c.query('SELECT id FROM work_cells WHERE task_id = ANY($1::uuid[])', [tasks])).rows.map((r: { id: string }) => r.id);
      const versions = (await c.query('SELECT rv.id FROM roster_versions rv JOIN shifts s ON s.id = rv.shift_id WHERE s.work_cell_id = ANY($1::uuid[])', [cells])).rows.map((r: { id: string }) => r.id);
      await c.query('DELETE FROM roster_confirmations WHERE roster_version_id = ANY($1::uuid[])', [versions]);
      await c.query('DELETE FROM roster_positions WHERE roster_version_id = ANY($1::uuid[])', [versions]);
      await c.query('DELETE FROM roster_versions WHERE id = ANY($1::uuid[])', [versions]);
      await c.query('DELETE FROM shift_events WHERE shift_id IN (SELECT id FROM shifts WHERE work_cell_id = ANY($1::uuid[]))', [cells]);
      await c.query('DELETE FROM shifts WHERE work_cell_id = ANY($1::uuid[])', [cells]);
      await c.query('DELETE FROM work_cells WHERE id = ANY($1::uuid[])', [cells]);
      await c.query('DELETE FROM tasks WHERE id = ANY($1::uuid[])', [tasks]);
    });
    pass('Z. тестовые данные удалены');
  } catch (e) {
    console.log(`INFO  очистка пропущена (${e instanceof Error ? e.message : String(e)}); следы помечены описанием задачи «${MARKER}»`);
  }
}

async function main(): Promise<void> {
  refuseProduction('test-work-cells-shifts.ts');
  try {
    await scenario();
  } finally {
    await cleanup();
  }
}

main()
  .catch((error: unknown) => { failed++; console.error(error); })
  .finally(async () => {
    await gracefulShutdown();
    if (failed > 0) { console.error(`FAILED: ${failed}`); process.exit(1); }
    console.log('OK: 0 failed');
  });
