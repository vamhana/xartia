// Общие стили экранов рабочих ячеек (токены темы, как у прочих страниц).
import { colors, spacing, fontSize, radius } from '../../theme';

export const s = {
  page: { maxWidth: 960 } as const,
  h1: { margin: 0, fontSize: 22, color: colors.text } as const,
  headerRow: { marginBottom: spacing.md, display: 'flex', alignItems: 'center', gap: spacing.md, flexWrap: 'wrap' as const } as const,
  muted: { color: colors.textMuted, fontSize: fontSize.sm } as const,
  empty: { color: colors.textMuted, textAlign: 'center' as const, padding: 20, fontSize: fontSize.sm } as const,
  row: {
    display: 'flex', alignItems: 'center', gap: spacing.sm, padding: '8px 12px', flexWrap: 'wrap' as const,
    borderRadius: radius.md, border: `1px solid ${colors.borderSoft}`,
  } as const,
  list: { display: 'flex', flexDirection: 'column' as const, gap: 6 } as const,
  grow: { flex: 1, minWidth: 0 } as const,
  label: { display: 'flex', flexDirection: 'column' as const, gap: 4, fontSize: fontSize.xs, color: colors.textMuted } as const,
  controls: { display: 'flex', alignItems: 'flex-end', gap: spacing.md, flexWrap: 'wrap' as const } as const,
  input: {
    background: colors.bgInput, color: colors.text, border: `1px solid ${colors.border}`, borderRadius: radius.sm,
    padding: '6px 10px', fontSize: fontSize.sm, fontFamily: 'inherit',
  } as const,
  success: {
    marginTop: spacing.sm, background: 'rgba(16, 185, 129, 0.1)', color: colors.success, padding: '6px 10px',
    borderRadius: radius.sm, fontSize: fontSize.sm,
  } as const,
  error: {
    marginTop: spacing.sm, background: 'rgba(239, 68, 68, 0.1)', color: colors.danger, padding: '6px 10px',
    borderRadius: radius.sm, fontSize: fontSize.sm,
  } as const,
  link: { color: colors.primary, textDecoration: 'none' } as const,
  stack: { display: 'flex', flexDirection: 'column' as const, gap: spacing.md } as const,
} as const;
