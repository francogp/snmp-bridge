import { defineConfig } from 'vite-plus';

export default defineConfig({
  build: {
    outDir: 'dist/ui',
    emptyOutDir: true,
    target: 'es2025',
    sourcemap: true
  },
  css: {
    preprocessorOptions: {
      scss: {
        api: 'modern-compiler'
      }
    }
  }
});
