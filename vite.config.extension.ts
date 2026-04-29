import { defineConfig, type Plugin } from 'vite';
import { resolve } from 'path';
import { copyFileSync, mkdirSync, existsSync } from 'fs';

function copyStaticFiles(): Plugin {
  return {
    name: 'copy-static',
    closeBundle() {
      const outDir = resolve(__dirname, 'dist/annotation');

      copyFileSync(
        resolve(__dirname, 'extensions/annotation/manifest.json'),
        resolve(outDir, 'manifest.json'),
      );

      const optionsDir = resolve(outDir, 'options');
      if (!existsSync(optionsDir)) mkdirSync(optionsDir, { recursive: true });
      copyFileSync(
        resolve(__dirname, 'extensions/annotation/src/options/options.html'),
        resolve(optionsDir, 'options.html'),
      );

      const contentDir = resolve(outDir, 'content');
      if (!existsSync(contentDir)) mkdirSync(contentDir, { recursive: true });
      copyFileSync(
        resolve(__dirname, 'extensions/annotation/src/content/styles.css'),
        resolve(contentDir, 'styles.css'),
      );

      copyFileSync(
        resolve(__dirname, 'extensions/annotation/assets/icon-128.png'),
        resolve(outDir, 'icon-128.png'),
      );
    },
  };
}

export default defineConfig({
  build: {
    outDir: 'dist/annotation',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        'service-worker': resolve(__dirname, 'extensions/annotation/src/service-worker/index.ts'),
        'content/index': resolve(__dirname, 'extensions/annotation/src/content/index.ts'),
        'options/options': resolve(__dirname, 'extensions/annotation/src/options/index.ts'),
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
