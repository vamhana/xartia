import { describe, expect, it } from 'vitest';

import { Role } from '../../core/roles.js';

import { decideRosterChange, hasAdminRole, WORK_CELL_ADMIN_ROLES } from './authz-rules.js';
import {
  atQuery,
  cancelShiftBody,
  createShiftBody,
  createWorkCellBody,
  rescheduleShiftBody,
  rosterChangeBody,
  taskQuery,
  versionParams,
  windowQuery,
} from './schemas.js';

const U1 = '11111111-1111-4111-8111-111111111111';

describe('hasAdminRole', () => {
  it('роли записи: только архитектор и совет', () => {
    expect([...WORK_CELL_ADMIN_ROLES].sort()).toEqual([Role.COUNCIL_MEMBER, Role.FIRST_ARCHITECT].sort());
  });
  it('архитектор и член совета проходят, в том числе среди других ролей', () => {
    expect(hasAdminRole([Role.FIRST_ARCHITECT])).toBe(true);
    expect(hasAdminRole([Role.OTC, Role.COUNCIL_MEMBER])).toBe(true);
  });
  it('прочие роли и пустой набор не проходят', () => {
    expect(hasAdminRole([])).toBe(false);
    expect(hasAdminRole([Role.OTC, Role.PIONEER, Role.OPERATOR, Role.ASSOCIATED])).toBe(false);
  });
});

describe('decideRosterChange', () => {
  it('архитектор и совет меняют любые позиции, включая координатора', () => {
    expect(decideRosterChange({ isAdmin: true, isCoordinator: false, changedPositions: ['coordinator', 'worker_1'] }))
      .toEqual({ allowed: true, via: 'admin' });
  });
  it('если участник и админ, и координатор, действует путь админа', () => {
    expect(decideRosterChange({ isAdmin: true, isCoordinator: true, changedPositions: ['coordinator'] }))
      .toEqual({ allowed: true, via: 'admin' });
  });
  it('координатор меняет рабочие позиции', () => {
    expect(decideRosterChange({ isAdmin: false, isCoordinator: true, changedPositions: ['worker_1', 'worker_5'] }))
      .toEqual({ allowed: true, via: 'coordinator' });
  });
  it('координатор не меняет позицию координатора, даже вместе с рабочими', () => {
    expect(decideRosterChange({ isAdmin: false, isCoordinator: true, changedPositions: ['worker_2', 'coordinator'] }))
      .toEqual({ allowed: false, reason: 'coordinator_position_requires_admin' });
  });
  it('посторонний не меняет ничего', () => {
    expect(decideRosterChange({ isAdmin: false, isCoordinator: false, changedPositions: ['worker_1'] }))
      .toEqual({ allowed: false, reason: 'not_authorized' });
  });
});

describe('схемы входа', () => {
  const iv = { starts_at: '2098-01-01T00:00:00Z', ends_at: '2098-01-01T04:00:00+02:00' };
  it('время только с явным смещением', () => {
    expect(createShiftBody.safeParse({ ...iv, basis: 'x' }).success).toBe(true);
    expect(createShiftBody.safeParse({ starts_at: '2098-01-01T00:00:00', ends_at: iv.ends_at, basis: 'x' }).success).toBe(false);
    expect(rescheduleShiftBody.safeParse({ ...iv, reason: 'x' }).success).toBe(true);
    expect(atQuery.safeParse({ at: '2098-01-01' }).success).toBe(false);
  });
  it('основание и причина обязательны и не пустые', () => {
    expect(createShiftBody.safeParse({ ...iv, basis: '   ' }).success).toBe(false);
    expect(cancelShiftBody.safeParse({ reason: '' }).success).toBe(false);
    expect(cancelShiftBody.safeParse({ reason: 'болезнь' }).success).toBe(true);
  });
  it('лишние поля отвергаются', () => {
    expect(createWorkCellBody.safeParse({ task_id: U1, extra: 1 }).success).toBe(false);
    expect(createWorkCellBody.safeParse({ task_id: 'not-uuid' }).success).toBe(false);
  });
  it('изменение состава: позиции, участник или null, версия', () => {
    const ok = { expected_version: 1, reason: 'болезнь', changes: [{ position: 'worker_1', participant_id: null, vacancy_reason: 'болен' }] };
    expect(rosterChangeBody.safeParse(ok).success).toBe(true);
    expect(rosterChangeBody.safeParse({ ...ok, expected_version: 0 }).success).toBe(false);
    expect(rosterChangeBody.safeParse({ ...ok, changes: [] }).success).toBe(false);
    expect(rosterChangeBody.safeParse({ ...ok, changes: [{ position: 'worker_6', participant_id: U1 }] }).success).toBe(false);
    expect(rosterChangeBody.safeParse({ ...ok, changes: [{ position: 'worker_1' }] }).success).toBe(false);
  });
  it('список ячеек: task_id обязателен и должен быть UUID', () => {
    expect(taskQuery.safeParse({ task_id: U1 }).success).toBe(true);
    expect(taskQuery.safeParse({}).success).toBe(false);
    expect(taskQuery.safeParse({ task_id: 'x' }).success).toBe(false);
  });
  it('номер версии и окно запроса', () => {
    expect(versionParams.safeParse({ id: U1, n: '3' }).success).toBe(true);
    expect(versionParams.safeParse({ id: U1, n: '0' }).success).toBe(false);
    expect(windowQuery.safeParse({ include_cancelled: 'true' }).success).toBe(true);
    expect(windowQuery.safeParse({ include_cancelled: 'yes' }).success).toBe(false);
  });
});
