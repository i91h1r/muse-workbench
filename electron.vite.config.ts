import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const rendererInputs: Record<string, string> = {
  index: resolve(__dirname, 'src/renderer/index.html'),
};
if (existsSync(resolve(__dirname, 'src/renderer/popout.html'))) {
  rendererInputs.popout = resolve(__dirname, 'src/renderer/popout.html');
}
if (existsSync(resolve(__dirname, 'src/renderer/thumbnail.html'))) {
  rendererInputs.thumbnail = resolve(__dirname, 'src/renderer/thumbnail.html');
}

const preloadInputs: Record<string, string> = {
  index: resolve(__dirname, 'src/preload/index.ts'),
};
if (existsSync(resolve(__dirname, 'src/preload/thumbnailPreload.ts'))) {
  preloadInputs.thumbnailPreload = resolve(__dirname, 'src/preload/thumbnailPreload.ts');
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        external: ['node:sqlite'],
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: preloadInputs,
      },
    },
  },
  renderer: {
    plugins: [react(), tailwindcss()],
    build: {
      rollupOptions: {
        input: rendererInputs,
      },
    },
  },
});
