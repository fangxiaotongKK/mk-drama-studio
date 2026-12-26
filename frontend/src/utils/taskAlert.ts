const KEY_SOUND_ALERT = 'mk_pref_sound_alert'

let sharedAudioCtx: AudioContext | null = null

function getAudioContext(): AudioContext | null {
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) return null
    if (!sharedAudioCtx) {
      sharedAudioCtx = new Ctx()
    }
    if (sharedAudioCtx.state === 'suspended') {
      sharedAudioCtx.resume().catch(() => {})
    }
    return sharedAudioCtx
  } catch {
    return null
  }
}

export function unlockAudioContext(): void {
  const ctx = getAudioContext()
  if (ctx && ctx.state === 'suspended') {
    ctx.resume().catch(() => {})
  }
}

export function isSoundAlertEnabled(): boolean {
  try {
    const raw = localStorage.getItem(KEY_SOUND_ALERT)
    return raw === null ? true : raw === '1'
  } catch {
    return true
  }
}

export function setSoundAlertEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(KEY_SOUND_ALERT, enabled ? '1' : '0')
  } catch {
    // ignore
  }
}

/**
 * Play a crisp, pleasant synthesized notification chime via Web Audio API (no external mp3 required).
 */
export function playTaskAlertSound(kind: 'success' | 'error' = 'success'): void {
  const ctx = getAudioContext()
  if (!ctx) return

  try {
    const now = ctx.currentTime
    const notes =
      kind === 'success'
        ? [
            { freq: 880, start: 0, dur: 0.18, vol: 0.14 }, // A5
            { freq: 1174.66, start: 0.11, dur: 0.22, vol: 0.15 }, // D6
            { freq: 1318.51, start: 0.22, dur: 0.36, vol: 0.16 }, // E6
          ]
        : [
            { freq: 392.0, start: 0, dur: 0.18, vol: 0.14 }, // G4
            { freq: 311.13, start: 0.16, dur: 0.32, vol: 0.14 }, // Eb4
          ]

    for (const n of notes) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = kind === 'success' ? 'sine' : 'triangle'
      osc.frequency.setValueAtTime(n.freq, now + n.start)

      gain.gain.setValueAtTime(0.0001, now + n.start)
      gain.gain.linearRampToValueAtTime(n.vol, now + n.start + 0.015)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur)

      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(now + n.start)
      osc.stop(now + n.start + n.dur + 0.02)
    }
  } catch {
    // ignore autoplay / audio errors
  }
}

export function requestDesktopNotificationPermission(): void {
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {})
    }
  } catch {
    // ignore
  }
}

export function sendDesktopNotification(title: string, body: string): void {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    if (!document.hidden) return
    const n = new Notification(title, {
      body,
      silent: true, // We already play our custom crisp Web Audio chime
    })
    n.onclick = () => {
      try {
        window.focus()
        n.close()
      } catch {
        // ignore
      }
    }
    window.setTimeout(() => {
      try {
        n.close()
      } catch {
        // ignore
      }
    }, 8000)
  } catch {
    // ignore
  }
}
