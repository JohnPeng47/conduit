import { defineConfig } from 'vite';
import { resolve } from 'path';

export default defineConfig({
  build: {
    outDir: 'dist/native-host',
    emptyDirBeforeWrite: true,
    target: 'node22',
    lib: {
      entry: resolve(__dirname, 'native-host/src/index.ts'),
      formats: ['cjs'],
      fileName: () => 'conduit.js',
    },
    rollupOptions: {
      external: ['ws', 'fs', 'path', 'os', 'util', 'child_process', 'net', 'node-pty', '@xterm/headless', '@xterm/addon-serialize'],
    },
    sourcemap: true,
    minify: false,
  },
});
