import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'

type Emoji = { unicode: string; label: string; group?: number; skins?: Emoji[] }

export default defineConfig({
  plugins: [react(), tailwind(), {
    name: 'chat-emoji-data',
    enforce: 'pre',
    transform(source, id) {
      if (!id.endsWith('/emojibase-data/en/compact.json')) return
      const compact = (item: Emoji): Emoji => ({
        unicode: item.unicode, label: item.label, group: item.group, skins: item.skins?.map(compact),
      })
      return {code: JSON.stringify((JSON.parse(source) as Emoji[]).map(compact)), map: null}
    },
  }],
  build: { manifest: true },
})
