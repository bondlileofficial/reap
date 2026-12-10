import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    host: 'localhost',
  },
  preview: {
    host: 'localhost',
  },
  build: {
    sourcemap: false,
  },
})
