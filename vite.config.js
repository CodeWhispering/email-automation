import { defineConfig } from 'vite';

// Em desenvolvimento e no preview, /api e a página de descadastro vão para o servidor (porta 3024).
const target = 'http://127.0.0.1:3024';
const proxy = { '/api': { target, changeOrigin: false }, '/descadastrar': { target, changeOrigin: false } };

export default defineConfig({
  server: { proxy },
  preview: { proxy },
});
