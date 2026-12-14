import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/postinstall.ts', 'src/cli.ts', 'src/daemon-entry.ts', 'src/hook-entry.ts', 'src/update-entry.ts'],
  format: ['esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  splitting: false,
});
