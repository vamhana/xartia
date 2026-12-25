import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ValidationError } from '../errors.js';
import { Role, ROLE_CONFLICTS, ROLE_HIERARCHY, ROLE_MAX_TERMS, ROLE_PRIORITY } from '../roles.js';

import { closedEligibilityGate } from './coordinator-eligibility-contract.js';
import { COORDINATOR_TERM_HOURS, coordinatorTermEnd } from './coordinator-mandate-rules.js';
import { parseCoordinatorMandateScope } from './coordinator-mandate-scope.js';
import { calculateCooldown, getTermPolicy, hasConflict, validateTerm, type Mandate } from './entity.js';
import { isCoordinatorFunction, MANDATE_EVENT_TYPES } from './lifecycle.js';

const D = '11111111-1111-4111-8111-111111111111';
const C1 = '22222222-2222-4222-8222-222222222222';
const C2 = '33333333-3333-4333-8333-333333333333';
const goodScope = { version: 1, directionId: D, zoneId: 'zone-1', cells: { legacyCellIds: [C1], workCellIds: [] } };

function mandate(over: Partial<Mandate> = {}): Mandate {
  return {
    id: 'm', function: 'COORDINATOR', directionId: D, holderId: C1, grantedBy: C2,
    grantedAt: '2098-01-01T00:00:00.000Z', expiresAt: '2098-01-08T00:00:00.000Z', status: 'active',
    conditions: {}, scope: {}, validFrom: null, acceptedAt: null, offerExpiresAt: null, ...over,
  };
}

describe('роль COORDINATOR и её политика', () => {
  it('роль есть во всех четырёх таблицах политик', () => {
    expect(Role.COORDINATOR).toBe('COORDINATOR');
    expect(ROLE_HIERARCHY[Role.COORDINATOR]).toEqual([]);
    expect(ROLE_CONFLICTS[Role.COORDINATOR]).toEqual([]);
    expect(ROLE_PRIORITY[Role.COORDINATOR]).toBeLessThan(ROLE_PRIORITY[Role.COUNCIL_MEMBER]);
    expect(ROLE_PRIORITY[Role.COORDINATOR]).toBeLessThan(ROLE_PRIORITY[Role.FIRST_ARCHITECT]);
    expect(ROLE_MAX_TERMS[Role.COORDINATOR]).toEqual({ termDays: 7, maxTerms: null, cooldownDays: null });
  });

  it('выдавать вправе архитектор и совет, и только они', () => {
    expect(ROLE_HIERARCHY[Role.FIRST_ARCHITECT]).toContain(Role.COORDINATOR);
    expect(ROLE_HIERARCHY[Role.COUNCIL_MEMBER]).toContain(Role.COORDINATOR);
    const others = Object.values(Role).filter((r) => r !== Role.FIRST_ARCHITECT && r !== Role.COUNCIL_MEMBER);
    for (const r of others) { expect(ROLE_HIERARCHY[r], r).not.toContain(Role.COORDINATOR); }
  });

  it('новых запретов на совмещение нет и ни одна роль не конфликтует с Coordinator', () => {
    expect(hasConflict('COORDINATOR', 'OTC')).toBe(false);
    expect(hasConflict('OTC', 'COORDINATOR')).toBe(false);
    for (const r of Object.values(Role)) { expect(ROLE_CONFLICTS[r], r).not.toContain(Role.COORDINATOR); }
  });

  it('лимита сроков нет, cooldown отключён явным null, а не fallback на 365 дней', () => {
    expect(validateTerm('COORDINATOR', 50).valid).toBe(true);
    expect(getTermPolicy('COORDINATOR')?.cooldownDays).toBeNull();
    expect(calculateCooldown(mandate({ status: 'expired' }))).toBeNull();
    expect(calculateCooldown(mandate({ status: 'revoked' }))).toBeNull();
    // Контрольный пример: у роли с политикой cooldown он создаётся, значит null выше выбран осознанно.
    expect(calculateCooldown(mandate({ function: 'OTC', status: 'expired' }))).not.toBeNull();
  });

  it('функция распознаётся независимо от регистра и пробелов', () => {
    for (const f of ['COORDINATOR', 'coordinator', '  Coordinator ']) { expect(isCoordinatorFunction(f), f).toBe(true); }
    for (const f of ['COORDINATORS', 'OTC', '', 'COORD']) { expect(isCoordinatorFunction(f), f).toBe(false); }
  });
});

describe('срок недельного мандата', () => {
  it('ровно 168 часов от принятия, без дрейфа и без зависимости от пояса', () => {
    expect(COORDINATOR_TERM_HOURS).toBe(168);
    const at = new Date('2098-03-28T23:30:15.250Z');
    expect(coordinatorTermEnd(at).toISOString()).toBe('2098-04-04T23:30:15.250Z');
    expect(coordinatorTermEnd(at).getTime() - at.getTime()).toBe(7 * 24 * 3_600_000);
  });
});

describe('область мандата parseCoordinatorMandateScope', () => {
  it('принимает корректную область и приводит идентификаторы к нижнему регистру', () => {
    const s = parseCoordinatorMandateScope({ ...goodScope, directionId: D.toUpperCase(), zoneId: '  z  ' });
    expect(s.directionId).toBe(D);
    expect(s.zoneId).toBe('z');
    expect(parseCoordinatorMandateScope({ ...goodScope, cells: { legacyCellIds: [], workCellIds: [C2] } }).cells.workCellIds).toEqual([C2]);
  });

  it('пустая область не означает «всё»: отвергается', () => {
    expect(() => parseCoordinatorMandateScope({ ...goodScope, cells: { legacyCellIds: [], workCellIds: [] } })).toThrowError(ValidationError);
    expect(() => parseCoordinatorMandateScope({ ...goodScope, cells: {} })).toThrowError(ValidationError);
    expect(() => parseCoordinatorMandateScope({})).toThrowError(ValidationError);
  });

  it('отвергает чужую версию, неизвестные поля, повторы, не UUID, пустую и слишком длинную зону', () => {
    const bad: unknown[] = [
      null, 'x', [], { ...goodScope, version: 2 }, { ...goodScope, extra: 1 },
      { ...goodScope, cells: { ...goodScope.cells, extra: [] } },
      { ...goodScope, directionId: 'not-uuid' }, { ...goodScope, zoneId: '   ' }, { ...goodScope, zoneId: 'z'.repeat(201) },
      { ...goodScope, cells: { legacyCellIds: [C1, C1.toUpperCase()], workCellIds: [] } },
      { ...goodScope, cells: { legacyCellIds: ['x'], workCellIds: [] } },
      { ...goodScope, cells: { legacyCellIds: 'nope', workCellIds: [] } },
    ];
    for (const b of bad) { expect(() => parseCoordinatorMandateScope(b), JSON.stringify(b)).toThrowError(ValidationError); }
  });
});

describe('закрытая проверка пригодности', () => {
  it('никого не признаёт пригодным и честно называет причину', async () => {
    const d = await closedEligibilityGate.evaluate({ participantId: C1, scope: parseCoordinatorMandateScope(goodScope), at: new Date('2098-01-01T00:00:00Z') });
    expect(d.status).toBe('needs_review');
    expect(d.reasons).toEqual([{ code: 'eligibility_gate_not_implemented' }]);
    expect(d.evaluatedAt).toBe('2098-01-01T00:00:00.000Z');
  });
});

describe('правила идут в ногу с миграциями 081 и 082', () => {
  const read = (n: string): string => readFileSync(fileURLToPath(new URL(`../../../db/migrations/${n}`, import.meta.url)), 'utf8').replace(/--.*$/gm, '');
  const m81 = read('081_mandate_proposals.sql');
  const m82 = read('082_mandate_events_and_coordinator_guards.sql');

  it('081 добавляет статус proposed и три отметки времени', () => {
    expect(m81).toContain("ALTER TYPE mandate_status_enum ADD VALUE IF NOT EXISTS 'proposed'");
    for (const col of ['valid_from', 'accepted_at', 'offer_expires_at']) { expect(m81, col).toMatch(new RegExp(`ADD COLUMN IF NOT EXISTS ${col}\\s+TIMESTAMPTZ`)); }
    expect(m81).not.toMatch(/\bproposed\b[^']*CHECK|CREATE (UNIQUE )?INDEX/);
  });

  it('082: список типов событий совпадает с TypeScript', () => {
    const list = /event_type IN \(([^)]*)\)/.exec(m82)?.[1]?.split(',').map((x) => x.trim().replace(/'/g, '')) ?? [];
    expect(list).toEqual([...MANDATE_EVENT_TYPES]);
  });

  it('082: срок принятого мандата в ограничении равен COORDINATOR_TERM_HOURS', () => {
    expect(m82).toContain(`expires_at - accepted_at = INTERVAL '${COORDINATOR_TERM_HOURS} hours'`);
    expect(m82).toMatch(/ADD CONSTRAINT mandates_coordinator_shape CHECK/);
    expect(m82).toMatch(/valid_from = accepted_at/);
  });

  it('082: один открытый мандат COORDINATOR на участника', () => {
    expect(m82).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS uq_mandates_coordinator_open\s+ON mandates \(holder_id\)\s+WHERE function = 'COORDINATOR' AND status IN \('active', 'proposed'\)/);
  });

  it('082: историю нельзя править и удалять по одному событию, очищать нельзя, уходит она только вместе с мандатом', () => {
    expect(m82).toMatch(/mandate_id UUID NOT NULL REFERENCES mandates\(id\) ON DELETE CASCADE/);
    expect(m82).toMatch(/BEFORE UPDATE OR DELETE ON mandate_events\s+FOR EACH ROW EXECUTE FUNCTION mandate_events_row_guard\(\)/);
    expect(m82).toMatch(/BEFORE TRUNCATE ON mandate_events[\s\S]*work_append_only_guard/);
    // Удаление события допустимо только когда мандата уже нет (каскад); обновление запрещено всегда.
    expect(m82).toMatch(/TG_OP = 'DELETE' AND NOT EXISTS \(SELECT 1 FROM mandates WHERE id = OLD\.mandate_id\)/);
  });

  it('082: автор события без внешнего ключа (как журнал аудита), системное действие это NULL', () => {
    expect(m82).toMatch(/actor_id\s+UUID,/);
    expect(m82).not.toMatch(/actor_id\s+UUID REFERENCES/);
  });

  it('082 отзывает прежние активные мандаты COORDINATOR без принятия, а не удаляет их', () => {
    expect(m82).toMatch(/WHERE function = 'COORDINATOR' AND status = 'active' AND accepted_at IS NULL/);
    expect(m82).not.toMatch(/DELETE FROM mandates/);
  });
});
