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
//   * четыре смены в сутки (0–4, 6–10, 12–16, 18–22 UTC), пятая отклонена;
//   * пересечения отклонены, смежные [start, end) разрешены, отменённые не
//     считаются ни в пересечениях, ни в лимите;
//   * перенос и отмена пишут историю, повторы идемпотентны;
//   * смена через полночь учитывается в день начала, участники в разных
//     часовых поясах = один и тот же абсолютный интервал, «наивное» время
//     отвергается;
//   * параллельность: 8 одновременных вставок на сутки дают ровно 4 смены,
//     6 одинаковых интервалов ровно 1;
//   * прямой SQL не обходит гарантии (удаление, правка ячейки, снятие отмены,
//     правка истории, смена без события, неверная форма события);
//   * прежние cells, cell_members и participants.cell_id не затронуты.
//
// Запуск: pnpm tsx scripts/test-work-cells-shifts.ts
// Требует применённые миграции (включая 077) и хотя бы одного участника и одно направление
// (после seed-base и ensure-architect).

import 'dotenv/config';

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

  // ── 2. Пример владельца: 4 смены в сутки ─────────────────────────────
  const slots: Array<[string, string]> = [['00:00', '04:00'], ['06:00', '10:00'], ['12:00', '16:00'], ['18:00', '22:00']];
  const four = [];
  for (const [s, e] of slots) { four.push(await createShift(actor, { workCellId: cell.id, startsAt: at(DAY, s), endsAt: at(DAY, e), basis: 'смена по плану' })); }
  eq('2a. четыре смены 0–4, 6–10, 12–16, 18–22 созданы', four.map((s) => s.startsAt.slice(11, 16)), ['00:00', '06:00', '12:00', '18:00']);
  eq('2b. список смен ячейки по возрастанию начала', (await listShifts(cell.id)).map((s) => s.id), four.map((s) => s.id));
  await expectConflict('2c. пятая смена за те же сутки отклонена: shift_day_limit', createShift(actor, { workCellId: cell.id, startsAt: at(DAY, '22:00'), endsAt: at(DAY, '23:00'), basis: 'лишняя' }), 'shift_day_limit');
  const d2 = nextDay(DAY);
  const nextDayShift = await createShift(actor, { workCellId: cell.id, startsAt: at(d2, '00:00'), endsAt: at(d2, '04:00'), basis: 'следующие сутки' });
  eq('2d. на следующие сутки смена создаётся', nextDayShift.status, 'planned');

  // ── 3. Пересечения и смежность ───────────────────────────────────────
  const cellB = await createWorkCell(actor, { taskId });
  const b1 = await createShift(actor, { workCellId: cellB.id, startsAt: at(DAY, '10:00'), endsAt: at(DAY, '12:00'), basis: 'b1' });
  await expectConflict('3a. пересечение отклонено: shift_overlap', createShift(actor, { workCellId: cellB.id, startsAt: at(DAY, '11:00'), endsAt: at(DAY, '13:00'), basis: 'x' }), 'shift_overlap');
  await expectConflict('3b. вложенная смена отклонена: shift_overlap', createShift(actor, { workCellId: cellB.id, startsAt: at(DAY, '10:30'), endsAt: at(DAY, '11:00'), basis: 'x' }), 'shift_overlap');
  const adj = await createShift(actor, { workCellId: cellB.id, startsAt: at(DAY, '12:00'), endsAt: at(DAY, '14:00'), basis: 'смежная' });
  const adjBefore = await createShift(actor, { workCellId: cellB.id, startsAt: at(DAY, '08:00'), endsAt: at(DAY, '10:00'), basis: 'смежная слева' });
  eq('3c. смежные [10:00,12:00) и [12:00,14:00) не пересекаются (полуинтервал)', [adj.status, adjBefore.status], ['planned', 'planned']);
  const cellC = await createWorkCell(actor, { taskId });
  const c1 = await createShift(actor, { workCellId: cellC.id, startsAt: at(DAY, '10:00'), endsAt: at(DAY, '12:00'), basis: 'в другой ячейке' });
  eq('3d. то же время в другой рабочей ячейке разрешено', c1.status, 'planned');

  // ── 4. Отменённые не учитываются ─────────────────────────────────────
  const cancelled = await cancelShift(actor, b1.id, 'не нужна');
  eq('4a. отмена: статус cancelled', cancelled.status, 'cancelled');
  const reuse = await createShift(actor, { workCellId: cellB.id, startsAt: at(DAY, '10:00'), endsAt: at(DAY, '12:00'), basis: 'на месте отменённой' });
  eq('4b. на месте отменённой смены можно создать новую', reuse.status, 'planned');
  const cancelFirst = await cancelShift(actor, four[0]!.id, 'сняли с плана');
  const refill = await createShift(actor, { workCellId: cell.id, startsAt: at(DAY, '00:00'), endsAt: at(DAY, '04:00'), basis: 'замена в слоте' });
  eq('4c. отменённая смена не занимает лимит суток и интервал', [cancelFirst.status, refill.status], ['cancelled', 'planned']);
  eq('4d. по умолчанию список без отменённых, с флагом показывает все', [(await listShifts(cell.id, { from: at(DAY, '00:00'), to: at(d2, '00:00') })).length, (await listShifts(cell.id, { from: at(DAY, '00:00'), to: at(d2, '00:00'), includeCancelled: true })).length], [4, 5]);

  // ── 5. Перенос, история, идемпотентность ─────────────────────────────
  const cellD = await createWorkCell(actor, { taskId });
  const s1 = await createShift(actor, { workCellId: cellD.id, startsAt: at(DAY, '06:00'), endsAt: at(DAY, '10:00'), basis: 'исходное' });
  await createShift(actor, { workCellId: cellD.id, startsAt: at(DAY, '12:00'), endsAt: at(DAY, '16:00'), basis: 'соседняя' });
  const moved = await rescheduleShift(actor, s1.id, { startsAt: at(DAY, '07:00'), endsAt: at(DAY, '11:00'), reason: 'сдвиг на час' });
  eq('5a. перенос меняет интервал', [moved.startsAt, moved.endsAt], [at(DAY, '07:00').replace('Z', '.000Z'), at(DAY, '11:00').replace('Z', '.000Z')]);
  await expectConflict('5b. перенос в занятое время отклонён: shift_overlap', rescheduleShift(actor, s1.id, { startsAt: at(DAY, '11:00'), endsAt: at(DAY, '13:00'), reason: 'x' }), 'shift_overlap');
  eq('5c. после отклонённого переноса смена не изменилась', (await getShift(s1.id)).startsAt, moved.startsAt);
  const again = await rescheduleShift(actor, s1.id, { startsAt: at(DAY, '07:00'), endsAt: at(DAY, '11:00'), reason: 'повтор' });
  eq('5d. повторный перенос на тот же интервал ничего не меняет', again.startsAt, moved.startsAt);
  await cancelShift(actor, s1.id, 'отмена после переноса');
  const cancelAgain = await cancelShift(actor, s1.id, 'повторная отмена');
  eq('5e. повторная отмена идемпотентна', cancelAgain.status, 'cancelled');
  await expectConflict('5f. отменённую смену перенести нельзя: shift_cancelled_final', rescheduleShift(actor, s1.id, { startsAt: at(DAY, '20:00'), endsAt: at(DAY, '21:00'), reason: 'x' }), 'shift_cancelled_final');
  const hist = await getShiftHistory(s1.id);
  eq('5g. история: created → rescheduled → cancelled, без лишних событий от повторов', hist.map((h) => h.eventType), ['created', 'rescheduled', 'cancelled']);
  eq('5h. событие переноса хранит старый и новый интервал и причину', [hist[1]?.oldStartsAt, hist[1]?.newStartsAt, hist[1]?.reason], [s1.startsAt, moved.startsAt, 'сдвиг на час']);
  eq('5i. порядок событий устойчив (seq возрастает)', hist.every((h, i) => i === 0 || h.seq > hist[i - 1]!.seq), true);

  // ── 6. Время: пояса, полночь, наивное время ─────────────────────────
  const cellE = await createWorkCell(actor, { taskId });
  const e1 = await createShift(actor, { workCellId: cellE.id, startsAt: '2098-03-10T02:00:00+02:00', endsAt: '2098-03-10T06:00:00+02:00', basis: 'в поясе +2' });
  eq('6a. 02:00–06:00 при +02:00 хранится как 00:00–04:00 UTC', [e1.startsAt.slice(0, 16), e1.endsAt.slice(0, 16)], ['2098-03-10T00:00', '2098-03-10T04:00']);
  await expectConflict('6b. тот же момент в другом поясе это пересечение', createShift(actor, { workCellId: cellE.id, startsAt: at(DAY, '00:00'), endsAt: at(DAY, '04:00'), basis: 'x' }), 'shift_overlap');
  await expectError('6c. время без смещения отвергнуто (ValidationError)', createShift(actor, { workCellId: cellE.id, startsAt: '2098-03-10T06:00:00', endsAt: '2098-03-10T08:00:00', basis: 'x' }), ValidationError);
  await expectError('6d. начало не раньше конца отвергнуто', createShift(actor, { workCellId: cellE.id, startsAt: at(DAY, '08:00'), endsAt: at(DAY, '08:00'), basis: 'x' }), ValidationError);
  await expectError('6e. пустое основание отвергнуто', createShift(actor, { workCellId: cellE.id, startsAt: at(DAY, '08:00'), endsAt: at(DAY, '09:00'), basis: '  ' }), ValidationError);
  const cellF = await createWorkCell(actor, { taskId });
  const night = await createShift(actor, { workCellId: cellF.id, startsAt: at(DAY, '22:00'), endsAt: at(d2, '02:00'), basis: 'через полночь' });
  eq('6f. смена через полночь создана', [night.startsAt.slice(0, 16), night.endsAt.slice(0, 16)], ['2098-03-10T22:00', '2098-03-11T02:00']);
  await expectConflict('6g. пересечение через полночь отклонено', createShift(actor, { workCellId: cellF.id, startsAt: at(d2, '01:00'), endsAt: at(d2, '03:00'), basis: 'x' }), 'shift_overlap');
  // Ночная смена 22:00–02:00 считается в сутки НАЧАЛА (d1): на сутки d2 она лимит не занимает.
  for (const [s, e] of [['06:00', '10:00'], ['12:00', '16:00'], ['17:00', '18:00']]) {
    await createShift(actor, { workCellId: cellF.id, startsAt: at(d2, s!), endsAt: at(d2, e!), basis: 'сутки 2' });
  }
  const fourthOnD2 = await createShift(actor, { workCellId: cellF.id, startsAt: at(d2, '19:00'), endsAt: at(d2, '20:00'), basis: 'четвёртая за сутки 2' });
  eq('6h. смена, начатая в предыдущие сутки, не занимает лимит следующих: на d2 проходит 4-я смена', fourthOnD2.status, 'planned');
  await expectConflict('6i. пятая смена суток d2 отклонена по дню начала', createShift(actor, { workCellId: cellF.id, startsAt: at(d2, '21:00'), endsAt: at(d2, '22:00'), basis: 'пятая' }), 'shift_day_limit');

  // ── 7. Параллельность ────────────────────────────────────────────────
  const cellG = await createWorkCell(actor, { taskId });
  const par = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => createShift(actor, {
    workCellId: cellG.id, startsAt: at(DAY, `${String(i * 2).padStart(2, '0')}:00`), endsAt: at(DAY, `${String(i * 2 + 1).padStart(2, '0')}:00`), basis: `гонка ${i}`,
  })));
  const okN = par.filter((r) => r.status === 'fulfilled').length;
  const limited = par.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictError && (r.reason.details as { reason?: string })?.reason === 'shift_day_limit').length;
  eq('7a. 8 параллельных вставок на сутки: ровно 4 успешны, 4 с shift_day_limit', [okN, limited], [4, 4]);
  eq('7b. в БД ровно 4 неотменённые смены этих суток', ((await q(`SELECT count(*)::int AS n FROM shifts WHERE work_cell_id = $1 AND status <> 'cancelled'`, [cellG.id]))[0] as { n: number }).n, 4);
  const cellH = await createWorkCell(actor, { taskId });
  const dup = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => createShift(actor, { workCellId: cellH.id, startsAt: at(DAY, '10:00'), endsAt: at(DAY, '12:00'), basis: `одинаковая ${i}` })));
  eq('7c. 6 одинаковых интервалов одновременно: ровно 1 успешна, 5 с shift_overlap или лимит-блокировкой',
    [dup.filter((r) => r.status === 'fulfilled').length, dup.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictError).length], [1, 5]);
  const cellI = await createWorkCell(actor, { taskId });
  const i1 = await createShift(actor, { workCellId: cellI.id, startsAt: at(DAY, '01:00'), endsAt: at(DAY, '02:00'), basis: 'i1' });
  const i2 = await createShift(actor, { workCellId: cellI.id, startsAt: at(DAY, '03:00'), endsAt: at(DAY, '04:00'), basis: 'i2' });
  const mv = await Promise.allSettled([
    rescheduleShift(actor, i1.id, { startsAt: at(DAY, '08:00'), endsAt: at(DAY, '09:00'), reason: 'в общий слот' }),
    rescheduleShift(actor, i2.id, { startsAt: at(DAY, '08:00'), endsAt: at(DAY, '09:00'), reason: 'в общий слот' }),
  ]);
  eq('7d. два параллельных переноса в один слот: выигрывает ровно один', mv.filter((r) => r.status === 'fulfilled').length, 1);

  // Параллельные операции над ОДНОЙ сменой: строка блокируется, повторы не дублируют историю.
  const cellJ = await createWorkCell(actor, { taskId });
  const j1 = await createShift(actor, { workCellId: cellJ.id, startsAt: at(DAY, '01:00'), endsAt: at(DAY, '02:00'), basis: 'j1' });
  const cancels = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => cancelShift(actor, j1.id, `параллельная отмена ${i}`)));
  eq('7e. 6 параллельных отмен одной смены: все успешны, событие «cancelled» ровно одно',
    [cancels.every((r) => r.status === 'fulfilled'), (await getShiftHistory(j1.id)).filter((h) => h.eventType === 'cancelled').length], [true, 1]);
  const j2 = await createShift(actor, { workCellId: cellJ.id, startsAt: at(DAY, '05:00'), endsAt: at(DAY, '06:00'), basis: 'j2' });
  const moves = await Promise.allSettled([
    rescheduleShift(actor, j2.id, { startsAt: at(DAY, '08:00'), endsAt: at(DAY, '09:00'), reason: 'вариант A' }),
    rescheduleShift(actor, j2.id, { startsAt: at(DAY, '10:00'), endsAt: at(DAY, '11:00'), reason: 'вариант B' }),
  ]);
  const jh = await getShiftHistory(j2.id);
  eq('7f. два параллельных переноса одной смены выстраиваются в цепочку: старый интервал второго события = новому первого',
    [moves.every((r) => r.status === 'fulfilled'), jh.length, jh[2]?.oldStartsAt === jh[1]?.newStartsAt], [true, 3, true]);

  // ── 8. Прямой SQL не обходит гарантии ────────────────────────────────
  const msg = async (label: string, sql: string, params: unknown[], prefix: string): Promise<void> => {
    const m = await rawError(sql, params);
    if (m?.startsWith(prefix)) { pass(label); } else { fail(label, { получено: m }); }
  };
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
  await msg('8i. смена без события истории не фиксируется: shift_history_missing',
    "INSERT INTO shifts (work_cell_id, starts_at, ends_at, basis, created_by) VALUES ($1, '2098-05-01T00:00:00Z', '2098-05-01T02:00:00Z', 'без истории', $2)", [cellC.id, actor], 'shift_history_missing');
  await msg('8j. прямой перенос без события не фиксируется: shift_history_missing',
    "UPDATE shifts SET starts_at = '2098-03-10T20:00:00Z', ends_at = '2098-03-10T21:00:00Z' WHERE id = $1", [adj.id], 'shift_history_missing');
  await msg('8k. событие неверной формы отвергнуто (shift_events_shape)',
    "INSERT INTO shift_events (shift_id, event_type, actor_id, reason, old_starts_at, old_ends_at, new_starts_at, new_ends_at) VALUES ($1, 'created', $2, 'x', now(), now(), now(), now())", [adj.id, actor], 'new row for relation "shift_events" violates check constraint "shift_events_shape"');
  await msg('8l. начало не раньше конца отвергнуто (shifts_interval_check)',
    "INSERT INTO shifts (work_cell_id, starts_at, ends_at, basis, created_by) VALUES ($1, '2098-06-01T05:00:00Z', '2098-06-01T05:00:00Z', 'x', $2)", [cellC.id, actor], 'new row for relation "shifts" violates check constraint "shifts_interval_check"');
  eq('8m. отклонённые обходы ничего не оставили: смена adj без изменений',
    (await getShift(adj.id)).startsAt, adj.startsAt);
  await q("UPDATE work_cells SET status = 'closed' WHERE id = $1", [cellC.id]);
  await expectConflict('8n. в закрытую рабочую ячейку смены не добавляются: work_cell_closed', createShift(actor, { workCellId: cellC.id, startsAt: at(DAY, '20:00'), endsAt: at(DAY, '21:00'), basis: 'x' }), 'work_cell_closed');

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
