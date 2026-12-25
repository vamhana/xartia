// Фаза 3 — область недельного мандата Coordinator (phase-3-domain-decisions.md §3.7).
// Область никогда не бывает «глобальной по умолчанию»: направление, зона и хотя бы одна ячейка
// (прежняя или рабочая) называются явно. Чистый модуль без БД.
// Кандидат ID: C.0.05.05 (закрепить в реестре на этапе 7 плана Фазы 3).

import { ValidationError } from '../errors.js';
import type { UUID } from '../types.js';

export interface CoordinatorMandateScope {
  version: 1;
  directionId: UUID;
  /** Идентификатор зоны из действующего решения о требованиях в ЗПО направления. */
  zoneId: string;
  cells: { legacyCellIds: UUID[]; workCellIds: UUID[] };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ZONE_ID_LENGTH = 200;

function fail(path: string, message: string): never {
  throw new ValidationError(`Некорректная область мандата Coordinator: ${message}`, [{ path, message }]);
}

function uuidList(value: unknown, path: string): UUID[] {
  if (!Array.isArray(value)) { return fail(path, 'ожидается список идентификаторов'); }
  const out: UUID[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !UUID_RE.test(item)) { return fail(path, 'идентификатор должен быть UUID'); }
    const id = item.toLowerCase();
    if (out.includes(id)) { return fail(path, 'идентификаторы не должны повторяться'); }
    out.push(id);
  }
  return out;
}

/** Разбор и проверка области. Неизвестные поля отвергаются, пустая область отвергается. */
export function parseCoordinatorMandateScope(raw: unknown): CoordinatorMandateScope {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) { return fail('scope', 'ожидается объект'); }
  const obj = raw as Record<string, unknown>;
  const extra = Object.keys(obj).filter((k) => !['version', 'directionId', 'zoneId', 'cells'].includes(k));
  if (extra.length > 0) { return fail('scope', `неизвестные поля: ${extra.join(', ')}`); }
  if (obj['version'] !== 1) { return fail('scope.version', 'поддерживается только версия 1'); }

  const directionId = obj['directionId'];
  if (typeof directionId !== 'string' || !UUID_RE.test(directionId)) { return fail('scope.directionId', 'направление должно быть UUID'); }

  const zone = typeof obj['zoneId'] === 'string' ? obj['zoneId'].trim() : '';
  if (zone === '' || zone.length > MAX_ZONE_ID_LENGTH) { return fail('scope.zoneId', `зона обязательна, не длиннее ${MAX_ZONE_ID_LENGTH} знаков`); }

  const cells = obj['cells'];
  if (typeof cells !== 'object' || cells === null || Array.isArray(cells)) { return fail('scope.cells', 'ожидается объект с двумя списками'); }
  const c = cells as Record<string, unknown>;
  const extraCells = Object.keys(c).filter((k) => !['legacyCellIds', 'workCellIds'].includes(k));
  if (extraCells.length > 0) { return fail('scope.cells', `неизвестные поля: ${extraCells.join(', ')}`); }
  const legacyCellIds = uuidList(c['legacyCellIds'], 'scope.cells.legacyCellIds');
  const workCellIds = uuidList(c['workCellIds'], 'scope.cells.workCellIds');
  if (legacyCellIds.length + workCellIds.length === 0) {
    return fail('scope.cells', 'область не может быть пустой: нужна хотя бы одна ячейка (пустая область не означает «всё»)');
  }

  return { version: 1, directionId: directionId.toLowerCase(), zoneId: zone, cells: { legacyCellIds, workCellIds } };
}
