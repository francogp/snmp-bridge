import { defineConfig } from 'vite-plus';

export default defineConfig({
  build: {
    outDir: 'dist/plugin',
    emptyOutDir: true,
    target: 'es2025',
    sourcemap: true,
    cssCodeSplit: false,
    lib: {
      entry: 'src/ui/plugin.ts',
      formats: ['es'],
      fileName: () => 'index.js',
      cssFileName: 'index'
    }
  },
  css: {
    preprocessorOptions: {
      scss: {
        api: 'modern-compiler'
      }
    }
  }
});
