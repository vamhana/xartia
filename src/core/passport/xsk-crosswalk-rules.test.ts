import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ConflictError, ValidationError } from '../errors.js';

import {
  ALLOWED_TRANSITIONS,
  CROSSWALK_RELATIONS,
  CROSSWALK_RELATION_MEANING,
  CROSSWALK_ROLES,
  CROSSWALK_SCOPES,
  CROSSWALK_STATES,
  assertTransitionAllowed,
  canTransition,
  mapCrosswalkDbError,
  validateCandidateLinkInput,
  validateTransitionInput,
  type CrosswalkState,
  type TransitionContext,
} from './xsk-crosswalk-rules.js';

const SRC_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

describe('vocabulary is closed and machine-readable', () => {
  it('has exactly three relation types, each with a machine meaning', () => {
    expect([...CROSSWALK_RELATIONS]).toEqual(['refines', 'overlaps', 'contextualizes']);
    for (const r of CROSSWALK_RELATIONS) {
      expect(CROSSWALK_RELATION_MEANING[r], r).toMatch(/^[a-z_]+$/);
    }
  });

  it('has four stored states, a single scope and the governance roles', () => {
    expect([...CROSSWALK_STATES]).toEqual(['candidate', 'in_review', 'approved', 'rejected']);
    expect([...CROSSWALK_SCOPES]).toEqual(['catalog']);
    expect([...CROSSWALK_ROLES]).toEqual(['FIRST_ARCHITECT', 'COUNCIL_MEMBER']);
  });
});

describe('canTransition: an independent oracle of the 7 allowed transitions', () => {
  const ALLOWED = new Set([
    'candidate>in_review', 'candidate>rejected',
    'in_review>approved', 'in_review>rejected', 'in_review>candidate',
    'approved>rejected',
    'rejected>candidate',
  ]);

  it('matches every (from, to) pair', () => {
    for (const from of CROSSWALK_STATES) {
      for (const to of CROSSWALK_STATES) {
        expect(canTransition(from, to), `${from} -> ${to}`).toBe(ALLOWED.has(`${from}>${to}`));
      }
    }
  });

  it('allows only candidate as the very first decision', () => {
    for (const to of CROSSWALK_STATES) {
      expect(canTransition(null, to), `null -> ${to}`).toBe(to === 'candidate');
    }
  });

  it('never lets approved go anywhere but rejected (no silent edits of an approved link)', () => {
    expect([...ALLOWED_TRANSITIONS.approved]).toEqual(['rejected']);
  });
});

describe('validateCandidateLinkInput', () => {
  const ok = { xskSkillId: 'XSK-000001', atomId: 'CYB.ATOM.0001', relationType: 'overlaps', basis: 'почему связаны' };

  it('accepts a valid input, with or without scope and source', () => {
    expect(() => validateCandidateLinkInput(ok)).not.toThrow();
    expect(() => validateCandidateLinkInput({ ...ok, scope: 'catalog', source: 'import:каталог_атомов v0.3.0' })).not.toThrow();
  });

  it.each(['broader', 'related', 'same', 'equivalent', 'Refines', ' overlaps', ''])(
    'rejects the string synonym "%s" (no synonyms without a schema)',
    (relationType) => {
      expect(() => validateCandidateLinkInput({ ...ok, relationType })).toThrowError(ValidationError);
    },
  );

  it('rejects malformed ids, an empty basis, a foreign scope and an empty source', () => {
    for (const bad of [
      { xskSkillId: 'XSK-1' }, { xskSkillId: '' }, { atomId: 'ATOM-1' }, { atomId: 'CYB.ATOM.001' },
      { basis: '   ' }, { basis: '' }, { scope: 'direction' }, { source: ' ' },
    ]) {
      expect(() => validateCandidateLinkInput({ ...ok, ...bad }), JSON.stringify(bad)).toThrowError(ValidationError);
    }
  });
});

describe('validateTransitionInput', () => {
  it('returns the state and requires a rationale', () => {
    expect(validateTransitionInput('in_review', 'передаю на рассмотрение')).toBe('in_review');
    expect(() => validateTransitionInput('expired', 'x')).toThrowError(ValidationError);
    expect(() => validateTransitionInput('approved', '  ')).toThrowError(ValidationError);
  });
});

describe('assertTransitionAllowed', () => {
  const base: TransitionContext = {
    from: 'in_review', to: 'approved', actorId: 'approver', linkCreatedBy: 'initiator',
    linkAtomVersion: '0.1.0', currentAtomVersion: '0.1.0', atomStatus: 'approved',
    linkCatalogVersion: '0.9.1', latestCatalogVersion: '0.9.1',
  };
  const reason = (over: Partial<TransitionContext>): string | undefined => {
    try {
      assertTransitionAllowed({ ...base, ...over });
    } catch (e) {
      expect(e).toBeInstanceOf(ConflictError);
      return (e as ConflictError).details?.['reason'] as string | undefined;
    }
    return undefined;
  };

  it('lets a different person approve a current link', () => {
    expect(reason({})).toBeUndefined();
  });

  it('refuses a transition outside the matrix, with a machine reason', () => {
    expect(reason({ from: 'candidate', to: 'approved' })).toBe('crosswalk_transition_not_allowed');
    expect(reason({ from: 'approved', to: 'in_review' })).toBe('crosswalk_transition_not_allowed');
  });

  it('forbids the initiator to approve their own link', () => {
    expect(reason({ actorId: 'initiator' })).toBe('crosswalk_self_approval');
  });

  it('does not block self-approval for an imported link (no initiator) but not for others either', () => {
    expect(reason({ linkCreatedBy: null, actorId: 'anyone' })).toBeUndefined();
  });

  it('reports a changed atom version and a newer XSK catalog as stale', () => {
    expect(reason({ currentAtomVersion: '0.2.0' })).toBe('crosswalk_stale_atom_version');
    expect(reason({ latestCatalogVersion: '0.10.0' })).toBe('crosswalk_stale_catalog_version');
  });

  it('refuses to advance a link of a deprecated atom', () => {
    expect(reason({ atomStatus: 'deprecated' })).toBe('atom_deprecated');
  });

  it('lets a stale or deprecated link be REJECTED (closed), but never advanced', () => {
    for (const over of [
      { currentAtomVersion: '0.2.0' }, { latestCatalogVersion: '0.10.0' }, { atomStatus: 'deprecated' },
    ]) {
      expect(reason({ ...over, to: 'rejected' }), JSON.stringify(over)).toBeUndefined();
      expect(reason({ ...over, from: 'candidate', to: 'in_review' }), JSON.stringify(over)).toBeDefined();
    }
  });

  it('tolerates an empty catalog table (no latest version) without inventing staleness', () => {
    expect(reason({ latestCatalogVersion: null })).toBeUndefined();
  });

  it('checks the matrix first, so a forbidden jump is never reported as something else', () => {
    expect(reason({ from: 'candidate', to: 'approved', actorId: 'initiator', currentAtomVersion: '9' }))
      .toBe('crosswalk_transition_not_allowed');
  });
});

describe('mapCrosswalkDbError', () => {
  it('turns trigger errors into ConflictError with the reason code', () => {
    const e = mapCrosswalkDbError(new Error('crosswalk_self_approval: the initiator cannot approve their own link'));
    expect(e).toBeInstanceOf(ConflictError);
    expect((e as ConflictError).details?.['reason']).toBe('crosswalk_self_approval');
    const t = mapCrosswalkDbError(new Error('crosswalk_transition_not_allowed: approved -> in_review'));
    expect((t as ConflictError).details?.['reason']).toBe('crosswalk_transition_not_allowed');
  });

  it('leaves unrelated errors untouched', () => {
    const other = new Error('connection reset');
    expect(mapCrosswalkDbError(other)).toBe(other);
    expect(mapCrosswalkDbError('x')).toBe('x');
  });
});

describe('TS rules and migration 076 cannot drift apart', () => {
  const sql = readFileSync(join(REPO_ROOT, 'db/migrations/076_xsk_crosswalk.sql'), 'utf8');

  it('has the same allowed transitions in the decision trigger', () => {
    const fromSql = new Set<string>();
    for (const m of sql.matchAll(/prev_state = '(\w+)'\s+AND NEW\.state IN \(([^)]*)\)/g)) {
      for (const to of (m[2] as string).split(',')) {
        fromSql.add(`${m[1]}>${to.trim().replace(/'/g, '')}`);
      }
    }
    for (const m of sql.matchAll(/prev_state = '(\w+)'\s+AND NEW\.state = '(\w+)'/g)) {
      fromSql.add(`${m[1]}>${m[2]}`);
    }
    const fromTs = new Set<string>();
    for (const from of CROSSWALK_STATES) {
      for (const to of ALLOWED_TRANSITIONS[from as CrosswalkState]) {
        fromTs.add(`${from}>${to}`);
      }
    }
    expect([...fromSql].sort()).toEqual([...fromTs].sort());
  });

  it('has the same relation types, states and scope in the CHECK constraints', () => {
    const list = (re: RegExp): string[] =>
      ((re.exec(sql)?.[1] ?? '').split(',').map((s) => s.trim().replace(/'/g, ''))).filter(Boolean);
    expect(list(/relation_type IN \(([^)]*)\)/)).toEqual([...CROSSWALK_RELATIONS]);
    expect(list(/CHECK \(state IN \(([^)]*)\)\)/)).toEqual([...CROSSWALK_STATES]);
    expect(/scope = 'catalog'/.test(sql)).toBe(true);
  });
});

describe('crosswalk is consumed by exactly one file (the capability profile loader), and only as provenance', () => {
  function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        walk(p, out);
      } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
        out.push(p);
      }
    }
    return out;
  }
  /** Единственный потребитель вне crosswalk-модулей: читает связи ТОЛЬКО для записи происхождения. */
  const ALLOWED_CONSUMERS = ['core/passport/coordinator-capability-profile-loader.ts'];
  const rel = (p: string): string => p.replace(SRC_ROOT, '');

  const outsideCrosswalk = walk(SRC_ROOT).filter((p) => !/xsk-crosswalk(-rules)?\.ts$/.test(p));
  const consumers = outsideCrosswalk.filter((p) => !ALLOWED_CONSUMERS.includes(rel(p)));
  /** Прозу в комментариях не считаем: страж ловит обращения в коде (импорты, SQL, имена). */
  const codeOf = (file: string): string =>
    readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

  it('finds the real consumers (the scan is not silently empty)', () => {
    const names = consumers.map(rel);
    for (const expected of [
      'core/passport/matching.ts', 'core/passport/requirement-evaluator.ts', 'core/passport/assessment.ts',
      'core/passport/projection.ts', 'core/passport/teaching.ts',
      // ядро профиля сканируется и обязано оставаться чистым: связи ему передаёт только загрузчик
      'core/passport/coordinator-capability-profile.ts', 'core/passport/eligibility-data.ts',
      'core/passport/permit-gap.ts',
    ]) {
      expect(names, expected).toContain(expected);
    }
  });

  it('has no reference to crosswalk anywhere outside the crosswalk modules and the one allowed loader', () => {
    for (const file of consumers) {
      expect(/crosswalk/i.test(codeOf(file)), rel(file)).toBe(false);
    }
  });

  it('allows exactly one existing file', () => {
    expect(ALLOWED_CONSUMERS).toHaveLength(1);
    for (const allowed of ALLOWED_CONSUMERS) {
      expect(outsideCrosswalk.map(rel), allowed).toContain(allowed);
    }
  });

  it('lets the loader import only listEffectiveLinksForAtom, and never the rules module', () => {
    for (const allowed of ALLOWED_CONSUMERS) {
      const code = codeOf(join(SRC_ROOT, allowed));
      const imports = [...code.matchAll(/import\s*\{([^}]*)\}\s*from\s*'([^']*xsk-crosswalk[^']*)'/g)];
      expect(imports.map((m) => m[2]), allowed).toEqual(['./xsk-crosswalk.js']);
      const names = (imports[0]?.[1] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
      expect(names, allowed).toEqual(['listEffectiveLinksForAtom']);
    }
  });

  it('keeps the loader and the shared data readers read-only (no INSERT/UPDATE/DELETE)', () => {
    for (const file of [...ALLOWED_CONSUMERS, 'core/passport/eligibility-data.ts']) {
      expect(/\b(INSERT\s+INTO|UPDATE\s+[a-z_]+\s+SET|DELETE\s+FROM)\b/i.test(codeOf(join(SRC_ROOT, file))), file).toBe(false);
    }
  });
});

describe('xsk-crosswalk.ts is append-only and confined to its own tables', () => {
  const source = readFileSync(join(SRC_ROOT, 'core/passport/xsk-crosswalk.ts'), 'utf8');

  it('writes only to xsk_atom_* tables', () => {
    const targets = [...source.matchAll(/\bINSERT\s+INTO\s+([a-z_]+)/gi)].map((m) => m[1] as string);
    expect(targets.length).toBeGreaterThan(0);
    for (const t of targets) {
      expect(t, t).toMatch(/^xsk_atom_/);
    }
  });

  it('never updates or deletes anything (history is never rewritten)', () => {
    expect(/\bUPDATE\s+[a-z_]+\s+SET\b/i.test(source)).toBe(false);
    expect(/\bDELETE\s+FROM\b/i.test(source)).toBe(false);
    expect(/\bTRUNCATE\b/i.test(source)).toBe(false);
  });
});
