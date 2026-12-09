import { afterEach, describe, expect, it, vi } from 'vitest'
import { reportPlaybackTrace } from './errorReporter'

afterEach(() => vi.unstubAllGlobals())

describe('reportPlaybackTrace', () => {
  it('sends structured playback diagnostics through the existing error endpoint', async () => {
    const sendBeacon = vi.fn(() => true)
    vi.stubGlobal('navigator', { sendBeacon })

    reportPlaybackTrace({
      reason: 'next-track-did-not-start',
      details: { queueIndex: 4, expectedNextIndex: 5 },
      events: [{ event: 'track-ended', repeat: 'off', queueLength: 8 }]
    })

    expect(sendBeacon).toHaveBeenCalledOnce()
    const [url, blob] = sendBeacon.mock.calls[0]
    expect(url).toContain('/api/log-error')
    const payload = JSON.parse(await blob.text())
    expect(payload.appVersion).toBe('playback-trace-v1')
    expect(payload.route).toBe('playback')
    expect(payload.message).toMatch(/^\[playback-trace\] next-track-did-not-start /)
    expect(JSON.parse(payload.stack)).toMatchObject({
      schema: 1,
      reason: 'next-track-did-not-start',
      details: { queueIndex: 4, expectedNextIndex: 5 },
      events: [{ event: 'track-ended', repeat: 'off', queueLength: 8 }]
    })
  })
})
