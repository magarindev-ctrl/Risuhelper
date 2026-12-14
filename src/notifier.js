// SPDX-License-Identifier: GPL-3.0-only
// Zero-dependency LLM completion notification & Web Audio chime synthesizer for RisuHelper.
// Designed to work reliably inside RisuAI Plugin API v3 sandboxed iframes (desktop & mobile)
// without external audio files or network requests.

/**
 * Formats a concise single-line summary for completion notifications.
 */
function summarizeReplySnippet(text, maxLen = 60) {
  const cleaned = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`~[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function buildCompletionNoticeText(msg, { kind = 'reply' } = {}) {
  const title = kind === 'continue_search'
    ? 'RisuHelper · 이어서 탐색 완료'
    : kind === 'continue_reply'
      ? 'RisuHelper · 이어서 출력 완료'
      : 'RisuHelper · 응답 완료';

  const proposals = Array.isArray(msg?.proposals) ? msg.proposals : [];
  let body = '';
  if (proposals.length > 0) {
    const firstTitle = String(proposals[0]?.proposal?.title || '').trim();
    const shortTitle = firstTitle.length > 32 ? `${firstTitle.slice(0, 31).trimEnd()}…` : firstTitle;
    body = shortTitle
      ? `제안 ${proposals.length}건 (${shortTitle})`
      : `수정·생성 제안 ${proposals.length}건이 도착했습니다.`;
  } else {
    body = summarizeReplySnippet(msg?.content, 60) || '답변이 도착했습니다.';
  }

  const toastText = `🔔 ${title.replace(/^RisuHelper · /, '')} — ${body}`;
  return { title, body, toastText };
}

class CompletionNotifier {
  constructor({ win = null } = {}) {
    this._win = win;
    this._audioCtx = null;
    this._notifTimers = new Set();
    this._disposed = false;
  }

  _getWin() {
    if (this._win) return this._win;
    return typeof window !== 'undefined' ? window : null;
  }

  _getAudioContextCtor() {
    const win = this._getWin();
    return (
      win?.AudioContext ||
      win?.webkitAudioContext ||
      (typeof globalThis !== 'undefined' ? (globalThis.AudioContext || globalThis.webkitAudioContext) : null) ||
      null
    );
  }

  _getNotificationCtor() {
    const win = this._getWin();
    if (win && typeof win.Notification === 'function') return win.Notification;
    if (typeof Notification === 'function') return Notification;
    return null;
  }

  _ensureAudioContext() {
    if (this._disposed) return null;
    if (this._audioCtx && this._audioCtx.state !== 'closed') return this._audioCtx;
    const Ctor = this._getAudioContextCtor();
    if (typeof Ctor !== 'function') return null;
    try {
      this._audioCtx = new Ctor();
      return this._audioCtx;
    } catch {
      return null;
    }
  }

  /**
   * Unlocks/resumes the shared AudioContext inside a user gesture (e.g. Send click, toggle ON,
   * or Test button) so a chime played 30-60s later when the LLM finishes is not blocked by autoplay.
   */
  unlockAudio() {
    const ctx = this._ensureAudioContext();
    if (!ctx) return false;
    try {
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        Promise.resolve(ctx.resume()).catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Synthesizes a soft two-tone completion chime (C6 -> E6 with gentle G6 shimmer) via Web Audio.
   * Never throws; returns `{ played, reason? }`.
   */
  async playChime() {
    if (this._disposed) return { played: false, reason: 'disposed' };
    const ctx = this._ensureAudioContext();
    if (!ctx || typeof ctx.createOscillator !== 'function' || typeof ctx.createGain !== 'function') {
      return { played: false, reason: 'unsupported' };
    }
    try {
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        await Promise.resolve(ctx.resume());
      }
      if (ctx.state === 'suspended' || ctx.state === 'closed') {
        return { played: false, reason: ctx.state };
      }

      const now = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
      const playTone = (freq, startOffset, duration, peakGain, type = 'sine') => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = type;
        if (osc.frequency && typeof osc.frequency.setValueAtTime === 'function') {
          osc.frequency.setValueAtTime(freq, now + startOffset);
        } else if (osc.frequency) {
          osc.frequency.value = freq;
        }
        const g = gain.gain;
        if (g && typeof g.setValueAtTime === 'function') {
          g.setValueAtTime(0.0001, now + startOffset);
          if (typeof g.linearRampToValueAtTime === 'function') {
            g.linearRampToValueAtTime(peakGain, now + startOffset + 0.015);
          } else {
            g.setValueAtTime(peakGain, now + startOffset + 0.015);
          }
          if (typeof g.exponentialRampToValueAtTime === 'function') {
            g.exponentialRampToValueAtTime(0.0001, now + startOffset + duration);
          } else {
            g.setValueAtTime(0.0001, now + startOffset + duration);
          }
        }
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + startOffset);
        osc.stop(now + startOffset + duration + 0.02);
      };

      // Pleasant, unobtrusive two-note bell chime (C6 -> E6 + soft G6 overtone)
      playTone(1046.5, 0.0, 0.22, 0.14, 'sine');
      playTone(1318.5, 0.11, 0.34, 0.16, 'sine');
      playTone(1568.0, 0.11, 0.26, 0.04, 'triangle');

      return { played: true };
    } catch (err) {
      return { played: false, reason: err?.message || 'audio_error' };
    }
  }

  getBrowserPermissionState() {
    const Notif = this._getNotificationCtor();
    if (!Notif) return 'unsupported';
    const perm = Notif.permission;
    return (perm === 'granted' || perm === 'denied' || perm === 'default') ? perm : 'unsupported';
  }

  async requestBrowserPermission() {
    const Notif = this._getNotificationCtor();
    if (!Notif) return 'unsupported';
    const current = this.getBrowserPermissionState();
    if (current === 'granted' || current === 'denied') return current;
    if (typeof Notif.requestPermission !== 'function') return current;
    try {
      const res = await Notif.requestPermission();
      return (res === 'granted' || res === 'denied' || res === 'default') ? res : 'unsupported';
    } catch {
      return 'unsupported';
    }
  }

  /**
   * @param {{ title?: string, body?: string, silent?: boolean, onClick?: (() => any) | null, autoCloseMs?: number }} [options]
   */
  showBrowserNotification({ title = undefined, body = undefined, silent = true, onClick = null, autoCloseMs = 6000 } = {}) {
    if (this._disposed) return { shown: false, reason: 'disposed' };
    const Notif = this._getNotificationCtor();
    if (!Notif) return { shown: false, reason: 'unsupported' };
    if (Notif.permission !== 'granted') return { shown: false, reason: Notif.permission || 'denied' };
    try {
      const n = new Notif(String(title || 'RisuHelper · 응답 완료'), {
        body: String(body || ''),
        tag: 'risuhelper-llm-complete',
        silent: Boolean(silent),
      });
      const win = this._getWin();
      n.onclick = () => {
        try { win?.focus?.(); } catch {}
        try { onClick?.(); } catch {}
        try { n.close?.(); } catch {}
      };
      if (autoCloseMs > 0 && typeof n.close === 'function') {
        const timer = setTimeout(() => {
          this._notifTimers.delete(timer);
          try { n.close(); } catch {}
        }, autoCloseMs);
        this._notifTimers.add(timer);
      }
      return { shown: true };
    } catch (err) {
      return { shown: false, reason: err?.message || 'notification_error' };
    }
  }

  dispose() {
    this._disposed = true;
    for (const timer of this._notifTimers) {
      clearTimeout(timer);
    }
    this._notifTimers.clear();
    const ctx = this._audioCtx;
    this._audioCtx = null;
    if (ctx && typeof ctx.close === 'function' && ctx.state !== 'closed') {
      try {
        Promise.resolve(ctx.close()).catch(() => {});
      } catch {}
    }
  }
}

export {
  CompletionNotifier,
  buildCompletionNoticeText,
  summarizeReplySnippet,
};
