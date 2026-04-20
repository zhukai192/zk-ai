import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/

/** 浏览器直连 DashScope 常遇 CORS；开发/预览经同源代理转发 */
const dashscopeProxy = {
  '/dashscope-api': {
    target: 'https://dashscope.aliyuncs.com',
    changeOrigin: true,
    rewrite: (path) => path.replace(/^\/dashscope-api/, ''),
  },
}

export default defineConfig({
  plugins: [react()],
  server: { proxy: dashscopeProxy },
  preview: { proxy: dashscopeProxy },
})
