import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'

import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, __dirname, '')
  console.log('VITE_API_URL:', env.VITE_API_URL)
  
  return {
    plugins: [
      react(),
      tailwindcss(),
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: ['favicon.ico', 'apple-touch-icon.png', 'masked-icon.svg'],
        manifest: {
          name: 'Torsongs',
          short_name: 'Torsongs',
          description: 'Stream your favorite Tamil music',
          theme_color: '#000000',
          background_color: '#000000',
          display: 'standalone',
          orientation: 'portrait',
          icons: [
            {
              src: '/logo_192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any maskable'
            },
            {
              src: '/logo_512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any maskable'
            }
          ]
        },
        workbox: {
          globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2}'],
          runtimeCaching: [
            {
              // Explicit downloads — SEPARATE cache from the passive stream
              // cache so the audio-cache LRU never evicts songs the user
              // chose to keep (Spotify contract: downloaded stays downloaded).
              // Matched by the dl=1 marker; must precede the general pattern.
              urlPattern: /^https?:\/\/[^/]+\/api\/stream\/.*\bdl=1\b/,
              handler: 'CacheFirst',
              options: {
                cacheName: 'audio-downloads',
                rangeRequests: true,
                plugins: [
                  {
                    requestWillFetch: async ({ request }) => {
                      if (!request.headers.has('range')) return request
                      const headers = new Headers(request.headers)
                      headers.delete('range')
                      return new Request(request.url, { headers, mode: 'cors' })
                    }
                  }
                ],
                cacheableResponse: { statuses: [0, 200] },
                expiration: {
                  maxEntries: 1000,
                  maxAgeSeconds: 60 * 60 * 24 * 365, // 1 year
                  purgeOnQuotaError: false
                }
              }
            },
            {
              // Audio streams (any origin — dev same-origin, prod Render API).
              // The element always sends Range → server answers 206, which the
              // Cache API CANNOT store. Previously we stripped Range on cache
              // miss so the network answered a cacheable 200 — but that 200 to
              // a ranged request makes Chrome mark the stream NON-SEEKABLE
              // (seekable = [0,0]), so every first-play seek snapped to 0:00
              // until a later cache hit (the next/prev-track workaround).
              // Now ranged requests pass through untouched (genuine 206 →
              // seekable on first play); full-file responses are teed into the
              // cache in the background instead, at zero extra bandwidth.
              // NOTE: Workbox RegExp routes must match cross-origin URLs from
              // href index 0 — an unanchored pattern never matches :3001.
              urlPattern: /^https?:\/\/[^/]+\/api\/stream\//,
              handler: 'CacheFirst',
              options: {
                cacheName: 'audio-cache',
                rangeRequests: true, // serve seeks from the cached full response
                plugins: [
                  {
                    fetchDidSucceed: async ({ request, response, event }) => {
                      // Tee the progressive full-file stream into the cache:
                      // the browser's initial `bytes=0-` fetch already pulls
                      // the whole file as it plays — clone it, and once the
                      // body completes store a reconstructed 200 so future
                      // plays/seeks hit the cache. Aborted streams (track
                      // skip) reject arrayBuffer() and cache nothing, so a
                      // partial file is never stored.
                      try {
                        if (response.status === 206) {
                          const cr = response.headers.get('content-range') || ''
                          const m = cr.match(/^bytes 0-(\d+)\/(\d+)$/)
                          if (m && +m[1] === +m[2] - 1) {
                            const total = +m[2]
                            const type = response.headers.get('content-type') || 'audio/mpeg'
                            const clone = response.clone()
                            const url = request.url
                            const p = (async () => {
                              try {
                                const buf = await clone.arrayBuffer()
                                if (buf.byteLength !== total) return
                                const headers = new Headers()
                                headers.set('content-type', type)
                                headers.set('accept-ranges', 'bytes')
                                const cache = await caches.open('audio-cache')
                                await cache.put(new Request(url), new Response(buf, { status: 200, headers }))
                              } catch (e) { /* aborted or quota — best-effort cache */ }
                            })()
                            event?.waitUntil?.(p)
                          }
                        }
                      } catch (e) { /* caching is best-effort */ }
                      return response
                    }
                  }
                ],
                cacheableResponse: {
                  // 200 only — 206 is uncacheable by design (Cache API), and
                  // opaque (status 0) responses can't be verified: a no-cors
                  // range fetch looks identical to a full file, so caching it
                  // could store a partial body and poison later seeks.
                  statuses: [200]
                },
                expiration: {
                  maxEntries: 100,
                  maxAgeSeconds: 60 * 60 * 24 * 30, // 30 days
                  purgeOnQuotaError: true
                }
              }
            }
          ]
        }
      })
    ],
    resolve: {
      alias: {
        '@songs-data': resolve(__dirname, '../music-library.json')
      }
    },
    server: {
      host: true,
      fs: {
        allow: ['..']
      },
      proxy: {
        '/api': {
          target: env.VITE_API_URL?.replace('/api', '') || 'http://localhost:3001',
          changeOrigin: true,
          secure: false,
          configure: (proxy, options) => {
            proxy.on('proxyReq', (proxyReq, req, res) => {
              proxyReq.setHeader('Origin', options.target)
            })
          }
        },
        // Presence websocket — same backend, upgraded connection
        '/ws': {
          target: env.VITE_API_URL?.replace('/api', '') || 'http://localhost:3001',
          ws: true,
          changeOrigin: true,
          secure: false
        }
      }
    }
  }
})
