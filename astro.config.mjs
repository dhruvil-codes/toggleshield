import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import vercel from '@astrojs/vercel';

export default defineConfig({
  output: 'server',
  adapter: vercel(),
  integrations: [react()],
  devToolbar: { enabled: false },
  // Headless Chrome profiles used by the design checks live in .taste-skill; watching them locks files on Windows.
  vite: { server: { watch: { ignored: ['**/.taste-skill/**', '**/.agents/**'] } } },
});
