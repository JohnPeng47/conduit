import { defineConfig, type Plugin } from 'vite';
import { resolve } from 'path';
import { copyFileSync, mkdirSync, existsSync } from 'fs';

function copyStaticFiles(): Plugin {
  return {
    name: 'copy-static',
    closeBundle() {
      const outDir = resolve(__dirname, 'dist/webrig');

      copyFileSync(
        resolve(__dirname, 'extensions/webrig/manifest.json'),
        resolve(outDir, 'manifest.json'),
      );

      copyFileSync(
        resolve(__dirname, 'extensions/webrig/assets/icon-128.png'),
        resolve(outDir, 'icon-128.png'),
      );

      copyFileSync(
        resolve(__dirname, 'extensions/webrig/src/offscreen.html'),
        resolve(outDir, 'offscreen.html'),
      );
      copyFileSync(
        resolve(__dirname, 'extensions/webrig/src/offscreen.js'),
        resolve(outDir, 'offscreen.js'),
      );

      if (existsSync(resolve(__dirname, 'extensions/webrig/src/blocked.html'))) {
        copyFileSync(
          resolve(__dirname, 'extensions/webrig/src/blocked.html'),
          resolve(outDir, 'blocked.html'),
        );
      }

      const optionsDir = resolve(outDir, 'options');
      if (!existsSync(optionsDir)) mkdirSync(optionsDir, { recursive: true });
      copyFileSync(
        resolve(__dirname, 'extensions/webrig/src/options/options.html'),
        resolve(optionsDir, 'options.html'),
      );
    },
  };
}

export default defineConfig({
  build: {
    outDir: 'dist/webrig',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        'service-worker': resolve(__dirname, 'extensions/webrig/src/service-worker/index.ts'),
        'content-scripts/accessibility-tree': resolve(__dirname, 'extensions/webrig/src/content-scripts/accessibility-tree.ts'),
        'content-scripts/agent-visual-indicator': resolve(__dirname, 'extensions/webrig/src/content-scripts/agent-visual-indicator.ts'),
        'content-scripts/content-script': resolve(__dirname, 'extensions/webrig/src/content-scripts/content-script.ts'),
        'content-scripts/x-post-rename': resolve(__dirname, 'extensions/webrig/src/content-scripts/x-post-rename.ts'),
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
