import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: { index: 'src/index.ts', 'route-codex': 'src/route-codex.ts', 'route-agy': 'src/route-agy.ts' },
  outDir: 'lib',
  format: 'esm',
  dts: true,
  sourcemap: true,
  clean: true,
  deps: { neverBundle: [/^@deepseek-ai\//] },
})
