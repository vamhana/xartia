// Конфиг vitest только для серверного рендера экранов (src/web/**/*.test.tsx): автоматический JSX.
// Общий запуск unit (команда CI) его не использует; см. шаг «Unit — экраны рабочих ячеек» в ci.yml.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  esbuild: { jsx: 'automatic' },
  test: { environment: 'node', include: ['src/web/**/*.test.tsx'] },
});
