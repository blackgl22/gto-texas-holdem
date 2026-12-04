import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

const serverPort = process.env.PORT || '3001';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@gto/shared': path.resolve(__dirname, '../shared/src/index.ts'),
    },
  },
  server: {
    host: '0.0.0.0',
    port: Number(process.env.CLIENT_PORT || 5173),
    strictPort: false,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${serverPort}`,
        changeOrigin: true,
      },
      '/socket.io': {
        target: `http://127.0.0.1:${serverPort}`,
        ws: true,
        changeOrigin: true,
      },
    },
  },
});
