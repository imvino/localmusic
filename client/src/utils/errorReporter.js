// Client error reporting → own-server /api/log-error (no third-party).
// Fire-and-forget: failures are swallowed, payloads are allowlisted —
// never tokens, lyrics, or user-entered text.

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:3001'
let installed = false

export function reportClientError(error, context = {}) {
  try {
    const payload = JSON.stringify({
      message: String(error?.message || error || '').slice(0, 900),
      stack: String(error?.stack || '').slice(0, 3900),
      route: context.route || window.location.pathname,
      appVersion: context.appVersion || 'web'
    })
    const blob = new Blob([payload], { type: 'application/json' })
    if (!navigator.sendBeacon?.(`${API_BASE}/api/log-error`, blob)) {
      fetch(`${API_BASE}/api/log-error`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        keepalive: true
      }).catch(() => {})
    }
  } catch { /* reporting must never destabilize an already-broken path */ }
}

export function reportPlaybackTrace(trace) {
  try {
    const traceId = globalThis.crypto?.randomUUID?.() || `p${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const payload = {
      schema: 1,
      traceId,
      capturedAt: Date.now(),
      reason: String(trace?.reason || 'anomaly').slice(0, 80),
      details: trace?.details || {},
      events: Array.isArray(trace?.events) ? trace.events.slice(-8) : []
    }
    let stack = JSON.stringify(payload)
    while (stack.length > 3500 && payload.events.length) {
      payload.events.shift()
      stack = JSON.stringify(payload)
    }
    if (stack.length > 3500) {
      payload.details = { truncated: true }
      stack = JSON.stringify(payload)
    }
    reportClientError({
      message: `[playback-trace] ${payload.reason} ${traceId}`,
      stack
    }, { appVersion: 'playback-trace-v1', route: 'playback' })
  } catch { /* diagnostics must never affect playback */ }
}

export function installGlobalErrorHandlers() {
  if (installed) return
  installed = true
  window.addEventListener('error', (e) => reportClientError(e.error || e.message))
  window.addEventListener('unhandledrejection', (e) =>
    reportClientError(e.reason instanceof Error ? e.reason : { message: String(e.reason) }))
}
