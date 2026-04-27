import { defineConfig, type Plugin } from 'vite';
import { resolve } from 'path';
import { copyFileSync, mkdirSync, existsSync } from 'fs';

function copyStaticFiles(): Plugin {
  return {
    name: 'copy-static',
    closeBundle() {
      const outDir = resolve(__dirname, 'dist/conduit');

      copyFileSync(
        resolve(__dirname, 'conduit/manifest.json'),
        resolve(outDir, 'manifest.json'),
      );

      const popupDir = resolve(outDir, 'popup');
      if (!existsSync(popupDir)) mkdirSync(popupDir, { recursive: true });
      copyFileSync(
        resolve(__dirname, 'conduit/src/popup/status.html'),
        resolve(popupDir, 'status.html'),
      );
      copyFileSync(
        resolve(__dirname, 'conduit/src/popup/status.css'),
        resolve(popupDir, 'status.css'),
      );

      // Copy icon
      copyFileSync(
        resolve(__dirname, 'conduit/assets/icon-128.png'),
        resolve(outDir, 'icon-128.png'),
      );
    },
  };
}

export default defineConfig({
  build: {
    outDir: 'dist/conduit',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        'service-worker': resolve(__dirname, 'conduit/src/service-worker/index.ts'),
        'popup/status': resolve(__dirname, 'conduit/src/popup/status.ts'),
      },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        format: 'es',
      },
    },
    target: 'chrome116',
    minify: false,
    sourcemap: true,
  },
  plugins: [copyStaticFiles()],
});
