// Фаза 2, этап 6′-б — серверный рендер экранов рабочих ячеек с заранее заполненным кэшем запросов.
// Проверяет, какие элементы управления видит координатор, архитектор и посторонний. Это подсказки
// интерфейса: настоящие права проверяет API (смоук scripts/test-work-cell-api.ts).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Assignment, RosterVersion, Shift } from '../lib/work-cells';

import { MyShiftsPage } from './MyShifts';
import { ShiftPage } from './ShiftPage';
import { WorkCellsPage } from './WorkCellsPage';

// zustand при серверном рендере отдаёт начальное состояние, поэтому текущего пользователя подменяем.
const session = vi.hoisted(() => ({ user: null as { participant: { id: string; directionId: string } } | null }));
vi.mock('../store', () => ({ useUser: () => session.user }));

const COORD = '11111111-1111-4111-8111-111111111111';
const WORKER = '22222222-2222-4222-8222-222222222222';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const OUTSIDER = '44444444-4444-4444-8444-444444444444';
const SHIFT = '55555555-5555-4555-8555-555555555555';

const shift = (over: Partial<Shift> = {}): Shift => ({
  id: SHIFT, workCellId: 'c', startsAt: '2098-04-01T06:00:00.000Z', endsAt: '2098-04-01T10:00:00.000Z',
  status: 'planned', basis: 'смоук', createdBy: ADMIN, createdAt: '2098-03-01T00:00:00.000Z', ...over,
});

const roster = (over: Partial<RosterVersion> = {}): RosterVersion => ({
  id: 'r', shiftId: SHIFT, version: 2, createdBy: ADMIN, reason: 'состав', createdAt: '2098-03-02T00:00:00.000Z',
  positions: [
    { id: 'p0', positionKey: 'coordinator', participantId: COORD, vacancyReason: null },
    { id: 'p1', positionKey: 'worker_1', participantId: WORKER, vacancyReason: null },
    { id: 'p2', positionKey: 'worker_2', participantId: null, vacancyReason: 'болен' },
    { id: 'p3', positionKey: 'worker_3', participantId: null, vacancyReason: null },
    { id: 'p4', positionKey: 'worker_4', participantId: null, vacancyReason: null },
    { id: 'p5', positionKey: 'worker_5', participantId: null, vacancyReason: null },
  ],
  summary: { coordinatorFilled: true, filledWorkers: 1, vacantWorkers: 4, vacantPositions: ['worker_2', 'worker_3', 'worker_4', 'worker_5'] },
  confirmation: null, isCurrent: true, ...over,
});

function login(id: string, effective: string[]): QueryClient {
  session.user = { participant: { id, directionId: 'd' } };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(['permissions', 'me'], { roles: effective, effective, mandates: [], rights: {} });
  qc.setQueryData(['collective', 'people'], {
    people: [
      { id: COORD, externalId: 'e1', name: 'Анна Координатор', pseudonym: null, status: 'active' },
      { id: WORKER, externalId: 'e2', name: 'Борис Работник', pseudonym: null, status: 'active' },
    ],
  });
  return qc;
}

/** Есть ли подстрока в разметке (без комментариев-разделителей React). Короткое сообщение вместо дампа HTML. */
function has(html: string, part: string): boolean {
  return html.replace(/<!-- -->/g, '').includes(part);
}

function renderShift(qc: QueryClient, s: Shift, r: RosterVersion): string {
  qc.setQueryData(['shift', SHIFT], s);
  qc.setQueryData(['shift', SHIFT, 'roster'], r);
  qc.setQueryData(['shift', SHIFT, 'roster-history'], { data: [] });
  qc.setQueryData(['shift', SHIFT, 'events'], { data: [] });
  return renderToString(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[`/shifts/${SHIFT}`]}>
        <Routes><Route path="/shifts/:id" element={<ShiftPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => { session.user = null; });
afterEach(() => { vi.useRealTimers(); });

describe('страница смены', () => {
  it('координатор: подтверждает и меняет рабочие позиции, но не координатора и не управляет сменой', () => {
    const html = renderShift(login(COORD, ['ASSOCIATED']), shift(), roster());
    expect(has(html, 'Анна Координатор'), 'Анна Координатор').toBe(true);
    expect(has(html, 'свободно — болен'), 'свободно — болен').toBe(true);
    expect(has(html, 'Подтвердить состав'), 'Подтвердить состав').toBe(true);
    expect(has(html, 'Изменить состав'), 'Изменить состав').toBe(true);
    expect(has(html, 'value="worker_1"'), 'value="worker_1"').toBe(true);
    expect(has(html, 'value="coordinator"'), 'value="coordinator"').toBe(false);
    expect(has(html, 'Позицию координатора меняют только архитектор и совет'), 'Позицию координатора меняют только архитектор и совет').toBe(true);
    expect(has(html, 'Перенос и отмена смены'), 'Перенос и отмена смены').toBe(false);
  });

  it('архитектор: меняет любые позиции, переносит и отменяет, но не подтверждает за координатора', () => {
    const html = renderShift(login(ADMIN, ['FIRST_ARCHITECT']), shift(), roster());
    expect(has(html, 'Изменить состав'), 'Изменить состав').toBe(true);
    expect(has(html, 'value="coordinator"'), 'value="coordinator"').toBe(true);
    expect(has(html, 'Перенос и отмена смены'), 'Перенос и отмена смены').toBe(true);
    expect(has(html, 'Подтвердить состав'), 'Подтвердить состав').toBe(false);
  });

  it('участник без роли координатора и посторонний не видят управления', () => {
    for (const id of [WORKER, OUTSIDER]) {
      const html = renderShift(login(id, ['ASSOCIATED']), shift(), roster());
      expect(has(html, 'Подтвердить состав'), 'Подтвердить состав').toBe(false);
      expect(has(html, 'Изменить состав'), 'Изменить состав').toBe(false);
      expect(has(html, 'Перенос и отмена смены'), 'Перенос и отмена смены').toBe(false);
    }
  });

  it('у отменённой смены управления нет даже у архитектора', () => {
    const html = renderShift(login(ADMIN, ['FIRST_ARCHITECT']), shift({ status: 'cancelled' }), roster());
    expect(has(html, 'Отменена'), 'Отменена').toBe(true);
    expect(has(html, 'Изменить состав'), 'Изменить состав').toBe(false);
    expect(has(html, 'Перенос и отмена смены'), 'Перенос и отмена смены').toBe(false);
  });

  it('подтверждённая версия: бейдж есть, кнопки подтверждения нет', () => {
    const confirmed = roster({ confirmation: { id: 'c', confirmedBy: COORD, confirmedAt: '2098-03-03T00:00:00.000Z' } });
    const html = renderShift(login(COORD, ['ASSOCIATED']), shift(), confirmed);
    expect(has(html, 'Подтверждена 2098-03-03'), 'Подтверждена 2098-03-03').toBe(true);
    expect(has(html, 'Подтвердить состав'), 'Подтвердить состав').toBe(false);
  });

  it('если список участников недоступен или пуст, выбор заменяется вводом ID', () => {
    const qc = login(COORD, ['ASSOCIATED']);
    qc.setQueryData(['collective', 'people'], { people: [] });
    const html = renderShift(qc, shift(), roster());
    expect(has(html, 'ID участника (UUID)'), 'поле ввода ID').toBe(true);
    expect(has(html, '— выберите участника —'), 'список участников').toBe(false);
  });
});

describe('мои смены', () => {
  const rows: Assignment[] = [
    { shiftId: 'a1', workCellId: 'c', shiftStartsAt: '2098-04-01T06:00:00.000Z', shiftEndsAt: '2098-04-01T10:00:00.000Z', shiftStatus: 'planned', positionKey: 'coordinator', rosterVersion: 2, rosterConfirmed: false },
    { shiftId: 'a2', workCellId: 'c', shiftStartsAt: '2098-04-02T06:00:00.000Z', shiftEndsAt: '2098-04-02T10:00:00.000Z', shiftStatus: 'planned', positionKey: 'worker_1', rosterVersion: 1, rosterConfirmed: false },
    { shiftId: 'a3', workCellId: 'c', shiftStartsAt: '2098-04-03T06:00:00.000Z', shiftEndsAt: '2098-04-03T10:00:00.000Z', shiftStatus: 'cancelled', positionKey: 'coordinator', rosterVersion: 1, rosterConfirmed: false },
    { shiftId: 'a4', workCellId: 'c', shiftStartsAt: '2098-04-04T06:00:00.000Z', shiftEndsAt: '2098-04-04T10:00:00.000Z', shiftStatus: 'planned', positionKey: 'coordinator', rosterVersion: 3, rosterConfirmed: true },
  ];

  it('кнопка подтверждения только у неподтверждённой версии координатора действующей смены', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2098-03-31T12:00:00Z'));
    const qc = login(COORD, ['ASSOCIATED']);
    // Ключ содержит окно «от», зависящее от времени: засеваем все запросы по префиксу через подмену fetch нельзя,
    // поэтому читаем ключ, который страница создаст, после первого рендера и засеваем его.
    renderToString(
      <QueryClientProvider client={qc}><MemoryRouter><MyShiftsPage /></MemoryRouter></QueryClientProvider>,
    );
    const key = qc.getQueryCache().getAll().map((q) => q.queryKey).find((k) => k[0] === 'me' && k[1] === 'assignments');
    expect(key).toBeDefined();
    qc.setQueryData(key as readonly unknown[], { data: rows });
    const html = renderToString(
      <QueryClientProvider client={qc}><MemoryRouter><MyShiftsPage /></MemoryRouter></QueryClientProvider>,
    );
    expect((html.match(/Подтвердить состав/g) ?? []).length, 'кнопок подтверждения').toBe(1);
    expect(has(html, 'Отменена'), 'Отменена').toBe(true);
    expect(has(html, 'Состав подтверждён'), 'Состав подтверждён').toBe(true);
    expect(has(html, 'Работник 1'), 'Работник 1').toBe(true);
    expect(has(html, 'href="/shifts/a1"'), 'href="/shifts/a1"').toBe(true);
  });
});

describe('рабочие ячейки (архитектор и совет)', () => {
  it('первый экран: выбор задачи из задач направления, создание недоступно до выбора', () => {
    const qc = login(ADMIN, ['FIRST_ARCHITECT']);
    qc.setQueryData(['tasks', 'direction', 'd'], {
      data: [{ id: 't1', externalId: 'СМР-2098-01-01-001', description: 'Проверка узла связи' }],
    });
    const html = renderToString(
      <QueryClientProvider client={qc}><MemoryRouter><WorkCellsPage /></MemoryRouter></QueryClientProvider>,
    );
    expect(has(html, 'СМР-2098-01-01-001'), 'задача в списке').toBe(true);
    expect(has(html, 'Создать ячейку'), 'кнопка создания').toBe(true);
    expect(/<button[^>]*disabled[^>]*>Создать ячейку/.test(html.replace(/<!-- -->/g, '')), 'кнопка заблокирована').toBe(true);
    expect(has(html, 'У задачи пока нет рабочих ячеек'), 'пустое состояние до выбора задачи').toBe(false);
  });
});

describe('мандат координатора в экранах смен', () => {
  const offer = {
    id: 'm1', function: 'COORDINATOR', holderId: COORD, status: 'proposed', expiresAt: '2098-05-01T00:00:00.000Z',
    offerExpiresAt: '2098-05-01T00:00:00.000Z', scope: { zoneId: 'zone-a', cells: { workCellIds: ['c'] } },
  };
  const page = (qc: QueryClient, path: string): string => renderToString(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/shifts/:id" element={<ShiftPage />} />
          <Route path="/work-cells/mine" element={<MyShiftsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  it('адресату предложены оба ответа; без предложения карточки нет', () => {
    const qc = login(COORD, ['ASSOCIATED']);
    expect(page(qc, '/work-cells/mine')).not.toContain('Мандат координатора');
    qc.setQueryData(['mandates', 'mine', COORD], { data: [offer] });
    const html = page(qc, '/work-cells/mine');
    expect(html).toContain('Принять мандат');
    expect(html).toContain('Отказаться');
  });

  it('предлагать мандат на странице смены может только архитектор или совет', () => {
    for (const [who, role, visible] of [[ADMIN, 'FIRST_ARCHITECT', true], [OUTSIDER, 'ASSOCIATED', false]] as const) {
      const qc = login(who, [role]);
      qc.setQueryData(['shift', SHIFT], shift());
      qc.setQueryData(['shift', SHIFT, 'roster'], roster());
      qc.setQueryData(['mandates', 'cells'], { data: [offer] });
      expect(page(qc, `/shifts/${SHIFT}`).includes('Предложить мандат')).toBe(visible);
    }
  });
});

describe('наряд смены и мой план', () => {
  const order = { versionId: 'v1', version: 1, state: 'submitted', acceptedBy: null, items: [{ taskId: 't1', participantId: COORD }] };
  const page = (qc: QueryClient, path: string): string => renderToString(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/shifts/:id" element={<ShiftPage />} />
          <Route path="/work-cells/mine" element={<MyShiftsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const shiftPage = (who: string, role: string): string => {
    const qc = login(who, [role]);
    qc.setQueryData(['shift', SHIFT], shift());
    qc.setQueryData(['shift', SHIFT, 'roster'], roster());
    qc.setQueryData(['work-order', SHIFT], { data: order });
    return page(qc, `/shifts/${SHIFT}`);
  };

  it('координатор смены может принять переданный наряд', () => {
    expect(shiftPage(COORD, 'ASSOCIATED')).toContain('Принять наряд');
  });
  it('постороннему наряд не показывается', () => {
    expect(shiftPage(OUTSIDER, 'ASSOCIATED')).not.toContain('Наряд смены');
  });
  it('на «Моих сменах» есть карточка плана', () => {
    expect(page(login(COORD, ['ASSOCIATED']), '/work-cells/mine')).toContain('Мой план на день');
  });
});

describe('исполнение смены', () => {
  const page = (who: string, role: string): string => {
    const qc = login(who, [role]);
    qc.setQueryData(['shift', SHIFT], shift());
    qc.setQueryData(['shift', SHIFT, 'roster'], roster());
    return renderToString(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[`/shifts/${SHIFT}`]}>
          <Routes><Route path="/shifts/:id" element={<ShiftPage />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };

  it('старт виден координатору, архитектору только проверка, постороннему ничего', () => {
    expect(page(COORD, 'ASSOCIATED')).toContain('Начать смену');
    const admin = page(ADMIN, 'FIRST_ARCHITECT');
    expect(admin).toContain('Проверить готовность');
    expect(admin).not.toContain('Начать смену');
    expect(page(OUTSIDER, 'ASSOCIATED')).not.toContain('Исполнение смены');
  });
});
