const STYLES = `
:root {
  --rh-bg: #18191D;
  --rh-panel: #1D1F24;
  --rh-surface: #25282F;
  --rh-surface-2: #30343D;
  --rh-border: rgba(255, 255, 255, .085);
  --rh-border-strong: rgba(255, 255, 255, .15);
  --rh-control: #7C8596;
  --rh-scroll-thumb: rgba(255, 255, 255, .36);
  --rh-scroll-thumb-hover: rgba(255, 255, 255, .50);
  --rh-text: #EEEFF2;
  --rh-muted: #ADB3C0;
  --rh-accent: #A9BFFF;
  --rh-accent-hover: #C2D2FF;
  --rh-primary: #526DC0;
  --rh-primary-hover: #5570C4;
  --rh-accent-soft: rgba(169, 191, 255, .12);
  --rh-user-bubble: #34496F;
  --rh-user-bubble-text: #F5F7FF;
  --rh-ok: #81D6AF;
  --rh-warn-bg: #3A3023;
  --rh-warn-border: rgba(240, 198, 121, .40);
  --rh-warn-text: #F0C679;
  --rh-err-bg: #3C272C;
  --rh-err-border: rgba(244, 171, 172, .40);
  --rh-err-text: #F4ABAC;
  --rh-diff-add-bg: #20382F;
  --rh-diff-add-text: #81D6AF;
  --rh-diff-del-bg: #3B282E;
  --rh-diff-del-text: #F4ABAC;
  --rh-backdrop: rgba(8, 10, 14, 0.44);
  --rh-strong: #F8FAFC;
  --rh-code-inline-bg: rgba(169, 191, 255, .12);
  --rh-code-inline-border: rgba(169, 191, 255, .28);
  --rh-code-inline-text: #C2D2FF;
  --rh-cbs-bg: rgba(244, 114, 182, 0.13);
  --rh-cbs-border: rgba(244, 114, 182, 0.30);
  --rh-cbs-text: #f9a8d4;
  --rh-syn-kw: #c084fc;
  --rh-syn-str: #86efac;
  --rh-syn-num: #fbbf24;
  --rh-syn-cmt: #ADB3C0;
  --rh-syn-fn: #60a5fa;
  --rh-syn-op: #f472b6;
  --rh-chevron: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 16 16'%3E%3Cpath d='M4 6l4 4 4-4' fill='none' stroke='%23ADB3C0' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
  --rh-radius: 12px;
  --rh-font: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans KR", sans-serif;
  --rh-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

:root[data-theme="light"] {
  --rh-bg: #F7F6F3;
  --rh-panel: #FFFEFC;
  --rh-surface: #F2F2F0;
  --rh-surface-2: #E9EBEF;
  --rh-border: rgba(15, 23, 42, .09);
  --rh-border-strong: rgba(15, 23, 42, .16);
  --rh-control: #788191;
  --rh-scroll-thumb: rgba(15, 23, 42, .48);
  --rh-scroll-thumb-hover: rgba(15, 23, 42, .60);
  --rh-text: #24262C;
  --rh-muted: #545E6E;
  --rh-accent: #3655A3;
  --rh-accent-hover: #2A478C;
  --rh-primary: #405DAF;
  --rh-primary-hover: #354F98;
  --rh-accent-soft: rgba(54, 85, 163, .10);
  --rh-user-bubble: #435D91;
  --rh-user-bubble-text: #FFFFFF;
  --rh-ok: #1A704E;
  --rh-warn-bg: #FFF4DA;
  --rh-warn-border: #D9A14A;
  --rh-warn-text: #8D5111;
  --rh-err-bg: #FCEBEC;
  --rh-err-border: #D97A82;
  --rh-err-text: #9F343D;
  --rh-diff-add-bg: #E4F4EB;
  --rh-diff-add-text: #1A704E;
  --rh-diff-del-bg: #FBE6E7;
  --rh-diff-del-text: #9F343D;
  --rh-backdrop: rgba(15, 23, 42, 0.35);
  --rh-strong: #111318;
  --rh-code-inline-bg: rgba(54, 85, 163, .09);
  --rh-code-inline-border: rgba(54, 85, 163, .24);
  --rh-code-inline-text: #2A478C;
  --rh-cbs-bg: rgba(190, 24, 93, 0.08);
  --rh-cbs-border: rgba(190, 24, 93, 0.24);
  --rh-cbs-text: #9d174d;
  --rh-syn-kw: #7c3aed;
  --rh-syn-str: #15803d;
  --rh-syn-num: #b45309;
  --rh-syn-cmt: #545E6E;
  --rh-syn-fn: #1d4ed8;
  --rh-syn-op: #be185d;
  --rh-chevron: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 16 16'%3E%3Cpath d='M4 6l4 4 4-4' fill='none' stroke='%23545E6E' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
}

* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  background: transparent;
  color: var(--rh-text);
  font-family: var(--rh-font);
  font-size: 14px;
  line-height: 1.5;
  overflow: hidden;
  -webkit-font-smoothing: antialiased;
}

.rh-drawer,
.rh-quick-card {
  color-scheme: dark;
}

:root[data-theme="light"] .rh-drawer,
:root[data-theme="light"] .rh-quick-card {
  color-scheme: light;
}

.rh-shell {
  position: fixed;
  inset: 0;
  display: flex;
  justify-content: flex-end;
  background: var(--rh-backdrop);
  backdrop-filter: blur(2px);
}

.rh-drawer {
  position: relative;
  width: min(520px, 96vw);
  height: 100%;
  background: var(--rh-panel);
  border-left: 1px solid var(--rh-border);
  display: flex;
  flex-direction: column;
  box-shadow: -8px 0 32px rgba(0, 0, 0, 0.35);
  overflow: hidden;
}

@media (max-width: 959px) {
  .rh-drawer,
.rh-quick-card {
  color-scheme: dark;
}

:root[data-theme="light"] .rh-drawer,
:root[data-theme="light"] .rh-quick-card {
  color-scheme: light;
}

.rh-shell {
    align-items: flex-end;
    justify-content: center;
  }
  .rh-drawer {
    width: 100%;
    height: min(92%, 100vh);
    border-left: none;
    border-top: 1px solid var(--rh-border);
    border-radius: 16px 16px 0 0;
    box-shadow: 0 -8px 32px rgba(0, 0, 0, 0.4);
  }
  .rh-hide-mobile {
    display: none !important;
  }
}

.rh-shell.docked {
  align-items: stretch;
  justify-content: stretch;
  background: transparent;
  backdrop-filter: none;
}

.rh-drawer.docked {
  width: 100%;
  max-width: 100%;
  height: 100%;
  border-left: none;
  border-top: none;
  border-radius: 0;
  box-shadow: none;
}

.rh-live-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--rh-ok);
  margin-right: 5px;
  vertical-align: middle;
  box-shadow: 0 0 0 2px rgba(52, 211, 153, 0.22);
}

.rh-header {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 4px 10px;
  background: var(--rh-panel);
  border-bottom: 0;
  min-width: 0;
  flex-shrink: 0;
}

.rh-header-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
  min-height: 32px;
}

.rh-header-top .rh-btn {
  min-height: 32px;
}

.rh-brand {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.rh-header-controls {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.rh-header-controls .rh-btn {
  padding: 4px 8px;
  font-size: 11.5px;
}

.rh-menu-btn {
  padding: 4px 8px;
  font-size: 14px;
  line-height: 1;
  flex-shrink: 0;
}

.rh-logo {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: var(--rh-primary);
  border-color: var(--rh-primary);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: -0.02em;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.18);
  flex-shrink: 0;
}

.rh-title-wrap {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.rh-title {
  font-size: 13px;
  font-weight: 700;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.rh-subtitle {
  font-size: 11px;
  color: var(--rh-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.rh-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.rh-preset-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  min-width: 0;
  max-height: 320px;
  overflow-y: auto;
}

.rh-btn {
  appearance: none;
  border: 1px solid var(--rh-border);
  background: var(--rh-surface);
  color: var(--rh-text);
  border-radius: 8px;
  padding: 5px 10px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  outline: none;
  transition: background 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
}

.rh-btn:hover:not(:disabled) {
  background: var(--rh-surface-2);
  border-color: var(--rh-border-strong);
}

.rh-btn:focus-visible {
  border-color: var(--rh-accent);
  box-shadow: 0 0 0 2px var(--rh-accent-soft);
}

.rh-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.rh-btn.primary,
.rh-seg-btn.active,
.rh-logo,
.rh-quick-icon {
  background: var(--rh-primary);
  border-color: var(--rh-primary);
  color: #fff;
}

.rh-btn.primary:hover:not(:disabled) {
  background: var(--rh-primary-hover);
  border-color: var(--rh-primary-hover);
}

.rh-btn.danger {
  background: var(--rh-err-bg);
  border-color: var(--rh-err-border);
  color: var(--rh-err-text);
}

.rh-btn.ok {
  background: var(--rh-diff-add-bg);
  border-color: var(--rh-ok);
  color: var(--rh-diff-add-text);
}

.rh-btn.ghost {
  background: transparent;
  border-color: transparent;
}

.rh-btn.ghost:hover:not(:disabled) {
  background: var(--rh-surface);
  border-color: var(--rh-border);
}

.rh-context-bar {
  padding: 3px 10px 4px;
  min-height: 40px;
  min-width: 0;
  background: var(--rh-panel);
  border-bottom: 1px solid var(--rh-border);
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 0 1 auto;
  max-height: 38%;
  overflow-y: auto;
}

.rh-context-bar > * {
  flex: 0 0 auto;
}

.rh-context-bar .rh-select {
  min-width: 0;
  max-width: 100%;
  min-height: 32px;
}

.rh-context-bar > .rh-preview-details {
  background: transparent;
  border: 0;
  padding: 0 2px;
}

.rh-menu-panel {
  padding: 10px 12px;
  background: var(--rh-panel);
  border-bottom: 1px solid var(--rh-border);
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-height: 0;
  flex-shrink: 1;
  max-height: 55%;
  overflow-y: auto;
}

.rh-menu-panel > .rh-actions {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.rh-menu-panel > .rh-actions > .rh-menu-section-label {
  grid-column: 1 / -1;
}

.rh-menu-panel > .rh-actions .rh-btn {
  min-width: 0;
  min-height: 34px;
  padding: 6px 8px;
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: left;
}

.rh-ext-panel {
  padding: 10px 12px;
  background: var(--rh-panel);
  border-bottom: 1px solid var(--rh-border);
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  flex-shrink: 1;
  max-height: 55%;
  overflow-y: auto;
}

.rh-menu-section-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--rh-muted);
}

.rh-ref-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 4px 8px;
  border-radius: 7px;
  background: var(--rh-bg);
  border: 1px solid var(--rh-border);
  font-size: 11.5px;
  color: var(--rh-muted);
}

.rh-ref-bar span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rh-ref-bar .rh-btn {
  padding: 2px 7px;
  font-size: 11px;
  flex-shrink: 0;
}

.rh-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.rh-select {
  flex: 1;
  min-width: 0;
  max-width: 100%;
  min-height: 30px;
  -webkit-appearance: none;
  appearance: none;
  background-color: var(--rh-surface);
  background-image: var(--rh-chevron);
  background-position: right 9px center;
  background-repeat: no-repeat;
  background-size: 16px 16px;
  color: var(--rh-text);
  border: 1px solid var(--rh-border);
  border-radius: 8px;
  padding: 5px 8px;
  padding-inline: 10px 32px;
  font-size: 12px;
  font-family: var(--rh-font);
  outline: none;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.rh-select:focus-visible {
  border-color: var(--rh-accent);
  box-shadow: 0 0 0 2px var(--rh-accent-soft);
}

@media (forced-colors: active) {
  .rh-select {
    -webkit-appearance: auto;
    appearance: auto;
    background-image: none;
  }
}

.rh-shell input[type="checkbox"] {
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
  margin: 2px 0 0;
  accent-color: var(--rh-primary);
}

.rh-shell button:focus-visible,
.rh-shell input:focus-visible,
.rh-shell select:focus-visible {
  outline: 2px solid var(--rh-accent);
  outline-offset: 2px;
}

.rh-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: var(--rh-surface-2);
  border: 1px solid var(--rh-border);
  color: var(--rh-text);
}

.rh-pill.detected {
  border-color: var(--rh-accent);
  color: var(--rh-accent);
}

.rh-pill.danger {
  background: var(--rh-err-bg);
  border-color: var(--rh-err-border);
  color: var(--rh-err-text);
}

.rh-checks {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 11px;
  color: var(--rh-muted);
}

.rh-checks label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}

.rh-preview-details {
  font-size: 12px;
  border: 1px solid var(--rh-border);
  border-radius: 8px;
  background: var(--rh-bg);
  padding: 6px 8px;
}

.rh-preview-details summary {
  cursor: pointer;
  color: var(--rh-muted);
  font-weight: 600;
  user-select: none;
}

.rh-preview-pre {
  margin: 6px 0 0;
  max-height: 150px;
  overflow: auto;
  font-family: var(--rh-mono);
  font-size: 11px;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--rh-text);
}

.rh-banner {
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  border: 1px solid var(--rh-warn-border);
  background: var(--rh-warn-bg);
  color: var(--rh-warn-text);
}

.rh-banner.error {
  border-color: var(--rh-err-border);
  background: var(--rh-err-bg);
  color: var(--rh-err-text);
}

.rh-settings-panel {
  padding: 12px 14px;
  background: var(--rh-panel);
  border-bottom: 1px solid var(--rh-border);
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  flex-shrink: 1;
  max-height: 55%;
  overflow-y: auto;
}

.rh-settings-section {
  background: var(--rh-surface);
  border: 0;
  border-radius: 10px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.rh-settings-section-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--rh-text);
}

.rh-settings-section .rh-checks {
  display: grid;
  gap: 4px;
}

.rh-settings-section .rh-checks label,
.rh-menu-panel .rh-checks label {
  min-height: 32px;
  align-items: flex-start;
  gap: 8px;
  padding-block: 6px;
  line-height: 20px;
  cursor: pointer;
}

@media (pointer: coarse) {
  .rh-settings-section .rh-checks label,
  .rh-menu-panel .rh-checks label {
    min-height: 40px;
  }
}

.rh-settings-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.rh-settings-grid .rh-select,
.rh-settings-grid .rh-input {
  min-width: 0;
  width: 100%;
}

@media (max-width: 520px) {
  .rh-settings-grid {
    grid-template-columns: 1fr;
  }
}

.rh-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
  font-size: 12.5px;
  color: var(--rh-text);
}

.rh-field-help {
  font-size: 12px;
  line-height: 1.5;
  color: var(--rh-muted);
}

.rh-input {
  min-height: 30px;
  background: var(--rh-bg);
  color: var(--rh-text);
  border: 1px solid var(--rh-control);
  border-radius: 8px;
  padding: 5px 8px;
  font-size: 12px;
  font-family: var(--rh-font);
  outline: none;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.rh-input:focus-visible {
  border-color: var(--rh-accent);
  box-shadow: 0 0 0 2px var(--rh-accent-soft);
}

.rh-chat {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.rh-empty {
  margin: auto 0;
  text-align: center;
  padding: 28px 16px;
  color: var(--rh-muted);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}

.rh-empty-badge {
  width: 38px;
  height: 38px;
  border-radius: 11px;
  background: var(--rh-accent-soft);
  border: 1px solid var(--rh-border-strong);
  color: var(--rh-accent);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.rh-quick-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  justify-content: center;
}

.rh-chip {
  border: 1px solid var(--rh-border);
  background: var(--rh-surface);
  color: var(--rh-text);
  border-radius: 999px;
  padding: 6px 11px;
  font-size: 12px;
  cursor: pointer;
}

.rh-chip:hover {
  border-color: var(--rh-accent);
  color: var(--rh-accent);
}

.rh-msg {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: 100%;
  min-width: 0;
  flex: 0 0 auto;
}

.rh-msg.user {
  align-items: flex-end;
}

.rh-bubble {
  padding: 9px 12px;
  border-radius: 12px;
  max-width: 94%;
  word-break: break-word;
  white-space: pre-wrap;
  font-size: 13px;
}

.rh-msg.user .rh-bubble {
  background: var(--rh-user-bubble);
  color: var(--rh-user-bubble-text);
  border-radius: 14px 14px 4px 14px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
}

.rh-msg.assistant .rh-bubble {
  background: transparent;
  border: 0;
  border-radius: 0;
  width: 100%;
  max-width: 100%;
  white-space: normal;
  padding: 0;
  font-size: 14px;
  line-height: 1.65;
  box-shadow: none;
  overflow: visible;
}

.rh-msg-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px;
  padding: 0 0 6px;
  background: transparent;
  border: 0;
  font-size: 11px;
  color: var(--rh-muted);
}

.rh-msg-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  flex-wrap: wrap;
  font-weight: 700;
  color: var(--rh-muted);
}

.rh-streaming-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--rh-accent);
  animation: rh-pulse 1.1s ease-in-out infinite;
}

@keyframes rh-pulse {
  0%, 100% { opacity: 0.35; transform: scale(0.85); }
  50% { opacity: 1; transform: scale(1.1); }
}

.rh-msg-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  flex-wrap: wrap;
  margin-inline-start: auto;
}

.rh-msg-act {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--rh-muted);
  border-radius: 6px;
  min-height: 28px;
  padding: 2px 6px;
  font-size: 12px;
  font-weight: 600;
  font-family: var(--rh-font);
  white-space: nowrap;
  cursor: pointer;
}

.rh-msg-act:hover {
  background: var(--rh-surface);
  border-color: var(--rh-border);
  color: var(--rh-text);
}

.rh-msg-act.active {
  background: var(--rh-code-inline-bg);
  border-color: var(--rh-code-inline-border);
  color: var(--rh-code-inline-text);
}

.rh-msg-body {
  padding: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}

.rh-raw-pre {
  margin: 0;
  padding: 10px 12px;
  background: var(--rh-bg);
  border: 1px solid var(--rh-border);
  border-radius: 8px;
  font-family: var(--rh-mono);
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--rh-text);
}

.rh-md {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.rh-md-p {
  margin: 0;
  color: var(--rh-text);
}

.rh-md-h1,
.rh-md-h2,
.rh-md-h3,
.rh-md-h4,
.rh-md-h5,
.rh-md-h6 {
  margin: 6px 0 2px;
  font-weight: 700;
  line-height: 1.35;
  color: var(--rh-strong);
}

.rh-md > .rh-md-h1:first-child,
.rh-md > .rh-md-h2:first-child,
.rh-md > .rh-md-h3:first-child,
.rh-md > .rh-md-h4:first-child,
.rh-md > .rh-md-h5:first-child,
.rh-md > .rh-md-h6:first-child {
  margin-top: 0;
}

.rh-md-h1 {
  font-size: 15.5px;
  padding-bottom: 5px;
  border-bottom: 1px solid var(--rh-border);
}

.rh-md-h2 {
  font-size: 14.5px;
  padding-bottom: 4px;
  border-bottom: 1px solid var(--rh-border);
  color: var(--rh-accent);
}

.rh-md-h3 {
  font-size: 13.5px;
  color: var(--rh-strong);
}

.rh-md-h4,
.rh-md-h5,
.rh-md-h6 {
  font-size: 12.5px;
  color: var(--rh-muted);
  text-transform: uppercase;
  letter-spacing: 0.02em;
}

.rh-md-strong {
  font-weight: 700;
  color: var(--rh-strong);
}

.rh-md-em {
  font-style: italic;
  color: var(--rh-text);
}

.rh-md-del {
  text-decoration: line-through;
  color: var(--rh-muted);
}

.rh-md-code {
  display: inline;
  padding: 1px 5px;
  margin: 0 1px;
  border-radius: 5px;
  background: var(--rh-code-inline-bg);
  border: 1px solid var(--rh-code-inline-border);
  color: var(--rh-code-inline-text);
  font-family: var(--rh-mono);
  font-size: 12px;
  word-break: break-word;
}

.rh-md-cbs {
  display: inline;
  padding: 1px 5px;
  margin: 0 1px;
  border-radius: 5px;
  background: var(--rh-cbs-bg);
  border: 1px solid var(--rh-cbs-border);
  color: var(--rh-cbs-text);
  font-family: var(--rh-mono);
  font-size: 11.5px;
  font-weight: 600;
}

.rh-md-link {
  color: var(--rh-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.rh-md-link:hover {
  color: var(--rh-accent-hover);
}

.rh-md-hr {
  border: none;
  border-top: 1px solid var(--rh-border);
  margin: 4px 0;
}

.rh-md-list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.rh-md-list.nested {
  margin-top: 4px;
}

.rh-md-li {
  line-height: 1.55;
}

.rh-md-li::marker {
  color: var(--rh-accent);
  font-weight: 600;
}

.rh-md-li.task {
  list-style: none;
  margin-left: -18px;
  display: flex;
  align-items: flex-start;
  gap: 7px;
}

.rh-md-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  margin-top: 3px;
  border-radius: 4px;
  border: 1px solid var(--rh-border);
  background: var(--rh-bg);
  font-size: 10px;
  font-weight: 700;
  flex-shrink: 0;
}

.rh-md-check.done {
  border-color: var(--rh-ok);
  background: rgba(52, 211, 153, 0.16);
  color: var(--rh-ok);
}

.rh-md-li.task.done .rh-md-task-text {
  color: var(--rh-muted);
}

.rh-md-quote {
  margin: 0;
  padding: 7px 11px;
  border-left: 3px solid var(--rh-accent);
  background: var(--rh-bg);
  border-radius: 0 8px 8px 0;
  color: var(--rh-muted);
}

.rh-md-callout {
  padding: 8px 11px;
  border-radius: 8px;
  border: 1px solid var(--rh-border);
  border-left-width: 3px;
  background: var(--rh-bg);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.rh-md-callout-title {
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.rh-md-callout.callout-note {
  border-left-color: var(--rh-accent);
}
.rh-md-callout.callout-note .rh-md-callout-title {
  color: var(--rh-accent);
}

.rh-md-callout.callout-tip {
  border-left-color: var(--rh-ok);
}
.rh-md-callout.callout-tip .rh-md-callout-title {
  color: var(--rh-ok);
}

.rh-md-callout.callout-important {
  border-left-color: var(--rh-syn-kw);
}
.rh-md-callout.callout-important .rh-md-callout-title {
  color: var(--rh-syn-kw);
}

.rh-md-callout.callout-warning {
  border-left-color: var(--rh-warn-border);
  background: var(--rh-warn-bg);
}
.rh-md-callout.callout-warning .rh-md-callout-title {
  color: var(--rh-warn-text);
}

.rh-md-callout.callout-caution {
  border-left-color: var(--rh-err-border);
  background: var(--rh-err-bg);
}
.rh-md-callout.callout-caution .rh-md-callout-title {
  color: var(--rh-err-text);
}

.rh-md-table-wrap {
  width: 100%;
  overflow-x: auto;
  border: 1px solid var(--rh-border);
  border-radius: 8px;
  background: var(--rh-bg);
}

.rh-md-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.rh-md-table th,
.rh-md-table td {
  padding: 6px 9px;
  border-bottom: 1px solid var(--rh-border);
  text-align: left;
  vertical-align: top;
}

.rh-md-table thead th {
  background: var(--rh-surface-2);
  color: var(--rh-strong);
  font-weight: 700;
  white-space: nowrap;
}

.rh-md-table tbody tr:last-child td {
  border-bottom: none;
}

.rh-md-table tbody tr:nth-child(even) {
  background: rgba(128, 128, 128, 0.05);
}

.rh-code-card {
  min-width: 0;
  max-width: 100%;
  border: 1px solid var(--rh-border);
  border-radius: 10px;
  background: var(--rh-bg);
  overflow: hidden;
  box-shadow: none;
}

.rh-code-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 10px;
  background: transparent;
  border-bottom: 0;
}

.rh-code-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
}

.rh-code-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--rh-muted);
  flex-shrink: 0;
}

.rh-code-dot.lang-lua { background: var(--rh-syn-fn); }
.rh-code-dot.lang-json,
.rh-code-dot.lang-js,
.rh-code-dot.lang-ts { background: var(--rh-syn-num); }
.rh-code-dot.lang-html,
.rh-code-dot.lang-css { background: var(--rh-syn-op); }
.rh-code-dot.lang-regex,
.rh-code-dot.lang-proposal { background: var(--rh-syn-kw); }
.rh-code-dot.lang-diff { background: var(--rh-syn-str); }

.rh-code-lang {
  font-family: var(--rh-mono);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: var(--rh-muted);
  flex-shrink: 0;
}

.rh-code-lang.lang-lua { color: var(--rh-syn-fn); }
.rh-code-lang.lang-json,
.rh-code-lang.lang-js,
.rh-code-lang.lang-ts { color: var(--rh-syn-num); }
.rh-code-lang.lang-html,
.rh-code-lang.lang-css { color: var(--rh-syn-op); }
.rh-code-lang.lang-regex,
.rh-code-lang.lang-proposal { color: var(--rh-syn-kw); }
.rh-code-lang.lang-diff { color: var(--rh-syn-str); }

.rh-code-file {
  font-family: var(--rh-mono);
  font-size: 11px;
  color: var(--rh-text);
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rh-code-lines {
  font-size: 10.5px;
  color: var(--rh-muted);
  opacity: 1;
  flex-shrink: 0;
}

.rh-code-copy {
  border: 1px solid var(--rh-border);
  background: var(--rh-surface);
  color: var(--rh-text);
  border-radius: 6px;
  padding: 2px 8px;
  font-size: 11px;
  font-weight: 600;
  font-family: var(--rh-font);
  cursor: pointer;
  flex-shrink: 0;
}

.rh-code-copy:hover {
  border-color: var(--rh-accent);
  color: var(--rh-accent);
}

.rh-code-grid {
  display: flex;
  align-items: stretch;
  overflow-x: auto;
  position: relative;
}

.rh-code-single {
  overflow-x: auto;
}

.rh-code-gutter {
  position: sticky;
  left: 0;
  flex-shrink: 0;
  padding: 9px 8px 9px 10px;
  border-right: 1px solid var(--rh-border);
  background: var(--rh-bg);
  color: var(--rh-muted);
  font-family: var(--rh-mono);
  font-size: 12px;
  line-height: 19px;
  text-align: right;
  white-space: pre;
  user-select: none;
  -webkit-user-select: none;
}

.rh-code-pre {
  margin: 0;
  padding: 9px 11px;
  flex: 1;
  min-width: 0;
  font-family: var(--rh-mono);
  font-size: 12px;
  line-height: 19px;
  white-space: pre;
  color: var(--rh-text);
}

.rh-code-content {
  font-family: inherit;
}

.rh-tok-kw { color: var(--rh-syn-kw); font-weight: 600; }
.rh-tok-str { color: var(--rh-syn-str); }
.rh-tok-num { color: var(--rh-syn-num); }
.rh-tok-cmt { color: var(--rh-syn-cmt); font-style: italic; }
.rh-tok-fn { color: var(--rh-syn-fn); }
.rh-tok-op { color: var(--rh-syn-op); font-weight: 600; }
.rh-tok-add { color: var(--rh-diff-add-text); background: var(--rh-diff-add-bg); border-radius: 3px; padding: 0 3px; }
.rh-tok-del { color: var(--rh-diff-del-text); background: var(--rh-diff-del-bg); border-radius: 3px; padding: 0 3px; }

.rh-code-block {
  margin: 6px 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--rh-bg);
  border: 1px solid var(--rh-border);
  font-family: var(--rh-mono);
  font-size: 11.5px;
  overflow-x: auto;
  white-space: pre;
}

.rh-proposal {
  min-width: 0;
  border: 0;
  border-inline-start: 3px solid var(--rh-control);
  border-radius: 10px;
  background: var(--rh-surface);
  overflow: hidden;
  display: flex;
  flex-direction: column;
  box-shadow: none;
}

.rh-proposal[data-state="applied"],
.rh-proposal[data-state="sent"] {
  border-inline-start-color: var(--rh-ok);
}

.rh-proposal[data-state="partial"] {
  border-inline-start-color: var(--rh-warn-text);
}

.rh-proposal[data-state="error"] {
  border-inline-start-color: var(--rh-err-text);
}

.rh-proposal-head {
  padding: 9px 10px;
  background: transparent;
  border: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.rh-proposal-title {
  font-size: 12px;
  font-weight: 700;
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
}

.rh-proposal-body {
  padding: 0 10px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.rh-diff {
  max-height: 220px;
  overflow: auto;
  border: 0;
  border-radius: 7px;
  font-family: var(--rh-mono);
  font-size: 12px;
  line-height: 1.55;
  background: var(--rh-panel);
}

.rh-diff.expanded {
  max-height: 460px;
}

.rh-diff-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--rh-border);
  font-family: var(--rh-font);
  font-size: 11px;
  color: var(--rh-muted);
}

.rh-diff-summary-add {
  color: var(--rh-diff-add-text);
  font-weight: 600;
}

.rh-diff-summary-del {
  color: var(--rh-diff-del-text);
  font-weight: 600;
}

.rh-diff-line {
  padding: 1px 8px;
  white-space: pre-wrap;
  word-break: break-word;
}

.rh-diff-line.add {
  background: var(--rh-diff-add-bg);
  color: var(--rh-diff-add-text);
}

.rh-diff-line.del {
  background: var(--rh-diff-del-bg);
  color: var(--rh-diff-del-text);
}

.rh-diff-line.meta {
  color: var(--rh-muted);
  font-style: italic;
}

.rh-proposal-foot {
  padding: 9px 10px;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.rh-proposal-foot > .rh-row:empty {
  display: none;
}

.rh-proposal-foot > .rh-row:last-child {
  margin-inline-start: auto;
  justify-content: flex-end;
}

.rh-composer {
  padding: 8px 10px;
  background: var(--rh-panel);
  border-top: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex-shrink: 0;
}

.rh-composer-ac-slot:empty {
  display: none;
}

.rh-composer-row {
  display: flex;
  align-items: stretch;
  gap: 6px;
  min-width: 0;
  padding: 6px;
  background: var(--rh-surface);
  border: 1px solid var(--rh-control);
  border-radius: 14px;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.rh-composer-row:focus-within {
  border-color: var(--rh-accent);
  box-shadow: 0 0 0 3px var(--rh-accent-soft);
}

.rh-composer-actions {
  display: flex;
  flex-direction: column;
  flex: 0 0 56px;
  gap: 4px;
}

.rh-composer-actions .rh-btn {
  flex: 1 1 0;
  min-width: 0;
  min-height: 32px;
  padding: 0 6px;
  justify-content: center;
  border-radius: 9px;
}

.rh-composer-actions .rh-btn-attach-file:not(:hover) {
  background: transparent;
  border-color: transparent;
}

.rh-textarea {
  flex: 1;
  min-height: 62px;
  max-height: 140px;
  resize: none;
  background: var(--rh-surface);
  color: var(--rh-text);
  border: 1px solid var(--rh-control);
  border-radius: 10px;
  padding: 9px 11px;
  font-family: var(--rh-font);
  font-size: 13px;
  line-height: 1.45;
  outline: none;
}

.rh-textarea:focus {
  border-color: var(--rh-accent);
  box-shadow: 0 0 0 2px var(--rh-accent-soft);
}

.rh-composer-row > .rh-textarea.rh-composer-input {
  flex: 1 1 0;
  min-width: 0;
  min-height: 68px;
  max-height: 140px;
  padding: 5px 6px;
  background: transparent;
  border: 0;
  border-radius: 0;
  box-shadow: none;
  font-size: 14px;
  line-height: 1.5;
  overflow-y: auto;
  resize: none;
}

.rh-composer-row > .rh-textarea.rh-composer-input:focus {
  border: 0;
  box-shadow: none;
}

.rh-composer-input::placeholder {
  color: var(--rh-muted);
  opacity: 1;
}

@media (max-width: 959px) {
  .rh-drawer:not(.docked) .rh-composer {
    padding-bottom: max(8px, env(safe-area-inset-bottom, 0px));
  }
  .rh-drawer:not(.docked) .rh-composer-row > .rh-composer-input {
    font-size: 16px;
    min-height: 84px;
  }
  .rh-drawer:not(.docked) .rh-composer-actions .rh-btn {
    min-height: 40px;
  }
}

@media (forced-colors: active) {
  .rh-composer-row:focus-within {
    outline: 2px solid Highlight;
  }
}

.rh-seg {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--rh-border);
  border-radius: 9px;
  background: var(--rh-surface);
}

.rh-seg-btn {
  appearance: none;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--rh-muted);
  padding: 4px 10px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}

.rh-seg-btn:hover:not(.active) {
  color: var(--rh-text);
}

.rh-seg-btn.active {
  background: var(--rh-primary);
  color: #fff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.16);
}

.rh-meta-diff {
  border: 0;
  border-radius: 6px;
  background: var(--rh-panel);
  padding: 6px 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  line-height: 1.55;
}

.rh-meta-diff-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 5px;
  font-family: var(--rh-mono);
  font-size: 11px;
  word-break: break-word;
}

.rh-meta-key {
  font-family: var(--rh-font);
  font-weight: 700;
  color: var(--rh-muted);
}

.rh-meta-old {
  background: var(--rh-diff-del-bg);
  color: var(--rh-diff-del-text);
  padding: 0 4px;
  border-radius: 4px;
  text-decoration: line-through;
}

.rh-meta-new {
  background: var(--rh-diff-add-bg);
  color: var(--rh-diff-add-text);
  padding: 0 4px;
  border-radius: 4px;
}

.rh-modal-backdrop {
  position: absolute;
  inset: 0;
  z-index: 15;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: var(--rh-backdrop);
  backdrop-filter: blur(2px);
}

.rh-modal {
  width: min(360px, 100%);
  max-height: 100%;
  overflow: auto;
  padding: 16px;
  border-radius: 12px;
  border: 1px solid var(--rh-border);
  background: var(--rh-panel);
  color: var(--rh-text);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45);
}

.rh-modal-title {
  font-size: 14px;
  font-weight: 700;
  margin-bottom: 8px;
}

.rh-modal-message {
  font-size: 13px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.rh-modal-detail {
  margin-top: 6px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--rh-muted);
}

.rh-modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}

.rh-modal-actions .rh-btn {
  min-height: 36px;
  padding: 0 14px;
}

.rh-toast {
  position: fixed;
  left: 50%;
  bottom: 18px;
  transform: translateX(-50%);
  padding: 8px 14px;
  border-radius: 999px;
  background: var(--rh-text);
  color: var(--rh-bg);
  font-size: 12px;
  font-weight: 600;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
  z-index: 20;
  pointer-events: none;
}

.rh-msg-meta {
  font-weight: 400;
  color: var(--rh-muted);
  font-size: 11px;
}

.rh-loop-trace {
  margin-top: 4px;
  font-size: 11.5px;
  color: var(--rh-muted);
}

.rh-loop-trace-list {
  margin: 6px 0 0;
  padding-left: 16px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.rh-loop-trace-item.ok {
  color: var(--rh-text);
}

.rh-loop-trace-item.fail {
  color: var(--rh-err-text);
}

/* --- Saved Conversations Bar, List Drawer & Antigravity-Style Compaction --- */
.rh-conv-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  padding: 0 10px;
  min-height: 32px;
  background: var(--rh-panel);
  border-bottom: 0;
  flex-shrink: 0;
  min-width: 0;
}

.rh-conv-bar .rh-btn {
  padding: 3px 7px;
  font-size: 11.5px;
  flex-shrink: 0;
}

.rh-conv-title-area {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1;
  min-width: 0;
}

.rh-conv-title-area[data-editing="1"] {
  flex-basis: 190px;
}

.rh-conv-title-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--rh-text);
  font-size: 12px;
  font-weight: 600;
  text-align: left;
  padding: 3px 6px;
  border-radius: 6px;
  cursor: pointer;
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.rh-conv-title-btn:hover {
  background: var(--rh-surface);
  border-color: var(--rh-border);
}

.rh-conv-title-input {
  flex: 1;
  min-width: 0;
  background: var(--rh-surface);
  color: var(--rh-text);
  border: 1px solid var(--rh-accent);
  border-radius: 6px;
  padding: 3px 7px;
  font-size: 12px;
  outline: none;
}

.rh-conv-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  background: var(--rh-panel);
  border-bottom: 1px solid var(--rh-border);
  min-height: 0;
  flex-shrink: 1;
  max-height: 55%;
  overflow-y: auto;
}

.rh-conv-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.rh-conv-search {
  width: 100%;
  background: var(--rh-surface);
  color: var(--rh-text);
  border: 1px solid var(--rh-border);
  border-radius: 8px;
  padding: 6px 10px;
  font-size: 12px;
  outline: none;
}

.rh-conv-search:focus {
  border-color: var(--rh-accent);
}

.rh-conv-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.rh-conv-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 9px;
  background: var(--rh-surface);
  border: 1px solid var(--rh-border);
  cursor: pointer;
  transition: border-color 120ms ease, background 120ms ease;
}

.rh-conv-item:hover {
  background: var(--rh-surface-2);
  border-color: var(--rh-muted);
}

.rh-conv-item.active {
  border-color: var(--rh-accent);
  box-shadow: inset 3px 0 0 var(--rh-accent);
}

.rh-conv-item-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}

.rh-conv-item-title {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--rh-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.rh-conv-item-meta {
  font-size: 11px;
  color: var(--rh-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.rh-conv-item-actions {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}

.rh-conv-icon-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--rh-muted);
  border-radius: 6px;
  padding: 3px 5px;
  font-size: 12px;
  cursor: pointer;
  line-height: 1;
}

.rh-conv-icon-btn:hover {
  background: var(--rh-bg);
  color: var(--rh-text);
  border-color: var(--rh-border);
}

.rh-conv-icon-btn.danger:hover {
  color: var(--rh-err-text);
  border-color: var(--rh-err-border);
}

.rh-compaction-card {
  margin: 6px 0;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--rh-surface);
  border: 1px dashed var(--rh-accent);
  font-size: 12px;
}

.rh-compaction-card > summary {
  cursor: pointer;
  font-weight: 700;
  color: var(--rh-accent);
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.rh-compaction-body {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--rh-border);
  font-size: 12.5px;
  color: var(--rh-text);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.rh-compaction-textarea {
  width: 100%;
  min-height: 120px;
  background: var(--rh-bg);
  color: var(--rh-text);
  border: 1px solid var(--rh-border);
  border-radius: 8px;
  padding: 8px;
  font-size: 12px;
  font-family: inherit;
  resize: vertical;
}

.rh-msg.compacted {
  opacity: 1;
}

.rh-compacted-tag {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 999px;
  background: var(--rh-surface-2);
  color: var(--rh-muted);
  margin-left: 4px;
}

/* File & image attachments (v1.1.3) */
.rh-attach-tray {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  max-height: 126px;
  overflow-y: auto;
  padding: 6px;
  border-radius: 9px;
  background: var(--rh-surface);
  border: 1px solid var(--rh-border);
}

.rh-attach-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 230px;
  padding: 4px 7px;
  border-radius: 8px;
  background: var(--rh-panel);
  border: 1px solid var(--rh-border);
  font-size: 11.5px;
  color: var(--rh-text);
}

.rh-attach-chip.is-image {
  padding: 3px 7px 3px 4px;
}

.rh-attach-thumb-btn {
  appearance: none;
  border: none;
  background: transparent;
  padding: 0;
  margin: 0;
  cursor: zoom-in;
  display: inline-flex;
  flex-shrink: 0;
}

.rh-attach-thumb {
  width: 34px;
  height: 34px;
  object-fit: cover;
  border-radius: 6px;
  border: 1px solid var(--rh-border);
  display: block;
}

.rh-attach-icon {
  font-size: 14px;
  line-height: 1;
  flex-shrink: 0;
}

.rh-attach-info {
  display: flex;
  flex-direction: column;
  min-width: 0;
  line-height: 1.25;
}

.rh-attach-name {
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 145px;
}

.rh-attach-meta {
  font-size: 10px;
  color: var(--rh-muted);
  white-space: nowrap;
}

.rh-attach-remove {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--rh-muted);
  font-size: 15px;
  line-height: 1;
  padding: 2px 4px;
  cursor: pointer;
  border-radius: 4px;
  flex-shrink: 0;
}

.rh-attach-remove:hover:not(:disabled) {
  color: var(--rh-err-text);
  background: var(--rh-err-bg);
}

.rh-attach-clear {
  appearance: none;
  border: 1px dashed var(--rh-border);
  background: transparent;
  color: var(--rh-muted);
  border-radius: 7px;
  padding: 4px 8px;
  font-size: 11px;
  cursor: pointer;
}

.rh-attach-clear:hover:not(:disabled) {
  border-color: var(--rh-err-border);
  color: var(--rh-err-text);
}

.rh-drop-overlay {
  position: absolute;
  inset: 0;
  z-index: 40;
  display: none;
  align-items: center;
  justify-content: center;
  background: rgba(15, 23, 42, 0.72);
  backdrop-filter: blur(2px);
  pointer-events: none;
  padding: 20px;
}

.rh-drawer.rh-drag-over .rh-drop-overlay {
  display: flex;
}

.rh-drop-box {
  border: 2px dashed var(--rh-accent);
  background: var(--rh-panel);
  color: var(--rh-text);
  border-radius: 14px;
  padding: 24px 28px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  max-width: 340px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.4);
}

.rh-msg.user .rh-bubble.has-attachments {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.rh-user-text {
  white-space: pre-wrap;
  word-break: break-word;
}

.rh-msg-attachments {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.rh-msg-img-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.rh-msg-img-card {
  appearance: none;
  border: 1px solid rgba(255, 255, 255, 0.25);
  background: rgba(0, 0, 0, 0.2);
  border-radius: 8px;
  padding: 3px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  cursor: zoom-in;
  max-width: 150px;
  color: inherit;
}

.rh-msg-img-card:hover {
  border-color: rgba(255, 255, 255, 0.6);
}

.rh-msg-img {
  display: block;
  max-width: 142px;
  max-height: 112px;
  width: auto;
  height: auto;
  border-radius: 6px;
  object-fit: cover;
}

.rh-msg-img-cap {
  font-size: 10px;
  opacity: 0.9;
  max-width: 138px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.rh-msg-file-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.rh-msg-file-details {
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.18);
  border: 1px solid rgba(255, 255, 255, 0.22);
  overflow: hidden;
}

.rh-msg-file-details > summary {
  list-style: none;
  cursor: pointer;
}

.rh-msg-file-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 8px;
  border-radius: 7px;
  background: rgba(0, 0, 0, 0.16);
  font-size: 11.5px;
  max-width: 100%;
}

.rh-msg-file-details > summary.rh-msg-file-chip {
  display: flex;
  background: transparent;
}

.rh-msg-file-name {
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.rh-msg-file-meta {
  font-size: 10px;
  opacity: 0.82;
  white-space: nowrap;
  margin-left: auto;
}

.rh-msg-file-pre {
  margin: 0;
  padding: 7px 9px;
  max-height: 180px;
  overflow: auto;
  background: rgba(0, 0, 0, 0.34);
  border-top: 1px solid rgba(255, 255, 255, 0.16);
  font-family: var(--rh-mono);
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-all;
  color: #f3f4f6;
}

.rh-lightbox-backdrop {
  position: absolute;
  inset: 0;
  z-index: 60;
  background: rgba(8, 10, 14, 0.78);
  backdrop-filter: blur(3px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}

.rh-lightbox {
  background: var(--rh-panel);
  border: 1px solid var(--rh-border);
  border-radius: 12px;
  max-width: 100%;
  max-height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55);
}

.rh-lightbox-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  background: var(--rh-bg);
  border-bottom: 1px solid var(--rh-border);
}

.rh-lightbox-title {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--rh-text);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rh-lightbox-meta {
  font-weight: 400;
  color: var(--rh-muted);
  font-size: 11px;
}

.rh-lightbox-body {
  padding: 10px;
  overflow: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--rh-bg);
}

.rh-lightbox-img {
  max-width: 100%;
  max-height: 74vh;
  width: auto;
  height: auto;
  border-radius: 6px;
  display: block;
}

/* Error recovery sequential tail deletion & last-user edit/resend (v1.1.5) */
.rh-error-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 8px;
}

.rh-msg-act.danger {
  color: var(--rh-err-text);
  border-color: var(--rh-err-border);
}

.rh-msg-act.danger:hover {
  background: var(--rh-err-bg);
}

.rh-msg-locked {
  font-size: 10.5px;
  color: var(--rh-muted);
  padding: 2px 6px;
  border-radius: 6px;
  background: var(--rh-surface-2);
}

.rh-user-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 5px;
  flex-wrap: wrap;
}

.rh-user-act {
  appearance: none;
  border: 1px solid var(--rh-border);
  background: var(--rh-surface);
  color: var(--rh-muted);
  border-radius: 7px;
  padding: 3px 8px;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: border-color 120ms ease, color 120ms ease, background 120ms ease;
}

.rh-user-act:hover {
  border-color: var(--rh-accent);
  color: var(--rh-accent);
  background: var(--rh-surface-2);
}

.rh-user-act.danger {
  color: var(--rh-err-text);
  border-color: var(--rh-err-border);
}

.rh-user-act.danger:hover {
  background: var(--rh-err-bg);
  color: var(--rh-err-text);
}

.rh-msg.user .rh-bubble.editing {
  width: 100%;
  max-width: 100%;
  background: var(--rh-surface);
  color: var(--rh-text);
  border: 1px solid var(--rh-accent);
  padding: 9px 10px;
}

.rh-user-edit-box {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.rh-user-edit-atts {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.rh-user-edit-att-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 7px;
  border-radius: 7px;
  background: var(--rh-panel);
  border: 1px solid var(--rh-border);
  font-size: 11px;
  color: var(--rh-text);
}

.rh-user-edit-att-remove {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--rh-muted);
  font-size: 14px;
  line-height: 1;
  padding: 0 3px;
  cursor: pointer;
  border-radius: 4px;
}

.rh-user-edit-att-remove:hover {
  color: var(--rh-err-text);
  background: var(--rh-err-bg);
}

.rh-user-edit-textarea {
  width: 100%;
  min-height: 76px;
  max-height: 220px;
  resize: vertical;
  background: var(--rh-bg);
  color: var(--rh-text);
  border: 1px solid var(--rh-border);
  border-radius: 8px;
  padding: 8px 10px;
  font-family: var(--rh-font);
  font-size: 13px;
  line-height: 1.45;
  outline: none;
}

.rh-user-edit-textarea:focus {
  border-color: var(--rh-accent);
}

.rh-user-edit-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}

.rh-recovery-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 14px;
  background: var(--rh-warn-bg);
  border-top: 1px solid var(--rh-warn-border);
  flex-shrink: 0;
}

.rh-recovery-info {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.rh-recovery-title {
  font-size: 12px;
  font-weight: 700;
  color: var(--rh-warn-text);
}

.rh-recovery-lock {
  font-size: 11px;
  color: var(--rh-muted);
}

.rh-recovery-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

/* Non-blocking Movable Floating Quick-Ask Widget (PC & Mobile, zero host blur/dim) */
.rh-shell.rh-quick-shell {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-start;
  padding: 16px;
  background: transparent;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}

.rh-shell.rh-quick-shell.floating {
  align-items: stretch;
  justify-content: stretch;
  padding: 0;
}

.rh-quick-card {
  position: relative;
  width: min(520px, calc(100vw - 24px));
  max-height: calc(100% - 8px);
  background: var(--rh-panel);
  border: 1px solid var(--rh-border-strong);
  border-radius: 16px;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.28);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.rh-quick-card.floating {
  width: 100%;
  height: 100%;
  max-height: 100%;
  box-shadow: none;
  border-radius: 16px;
}

.rh-quick-card.positioned {
  position: fixed;
  margin: 0;
}

.rh-quick-card[data-pc-quick="1"] .rh-hide-mobile {
  display: inline-flex !important;
}

.rh-quick-drag-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 10px;
  background: var(--rh-panel);
  border-bottom: 1px solid var(--rh-border);
  font-size: 11.5px;
  color: var(--rh-muted);
  flex-shrink: 0;
  cursor: grab;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
}

.rh-quick-card.dragging .rh-quick-drag-bar,
.rh-quick-drag-bar:active {
  cursor: grabbing;
}

.rh-quick-drag-left {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1;
  overflow: hidden;
}

.rh-quick-grip {
  font-size: 13px;
  line-height: 1;
  color: var(--rh-muted);
  opacity: 0.8;
  letter-spacing: -1px;
  flex-shrink: 0;
}

.rh-quick-target {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rh-quick-drag-actions {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 4px;
  flex-shrink: 0;
  cursor: default;
}

.rh-quick-drag-actions .rh-btn {
  padding: 2px 7px;
  font-size: 11px;
}

.rh-quick-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  background: var(--rh-panel);
  border-bottom: 1px solid var(--rh-border);
  flex-shrink: 0;
}

.rh-quick-icon {
  width: 26px;
  height: 26px;
  border-radius: 8px;
  background: var(--rh-primary);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  flex-shrink: 0;
}

.rh-quick-input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--rh-text);
  font-family: var(--rh-font);
  font-size: 14.5px;
  line-height: 1.4;
  padding: 3px 2px;
  outline: none;
}

.rh-quick-input::placeholder {
  color: var(--rh-muted);
}

.rh-quick-submit {
  flex-shrink: 0;
  padding: 5px 11px;
}

.rh-quick-suggestions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 10px;
  background: var(--rh-panel);
  min-height: 0;
  overflow-y: auto;
  flex: 0 1 auto;
}

.rh-quick-suggestions .rh-chip {
  padding: 4px 9px;
  font-size: 11.5px;
}

.rh-quick-results {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: var(--rh-panel);
}

@media (max-width: 839px) {
  .rh-shell.rh-quick-shell:not(.floating) {
    align-items: center;
    justify-content: flex-start;
    padding: max(10px, env(safe-area-inset-top)) 10px 10px;
  }
  .rh-quick-card {
    border-radius: 14px;
  }
  .rh-quick-input {
    font-size: 16px;
  }
}

/* 1-click loop continuation bar ("이어서 더 찾기 (+2회)") */
.rh-continue-bar {
  margin-top: 8px;
  padding: 7px 9px;
  border-radius: 9px;
  border: 1px dashed var(--rh-accent);
  background: var(--rh-surface);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.rh-continue-hint {
  font-size: 11.5px;
  color: var(--rh-muted);
  min-width: 0;
  flex: 1;
}

.rh-continue-error {
  width: 100%;
  font-size: 11.5px;
  color: var(--rh-err-text);
  background: var(--rh-err-bg);
  border: 1px solid var(--rh-err-border, var(--rh-border));
  border-radius: 6px;
  padding: 5px 8px;
  line-height: 1.4;
}

.rh-btn-continue-loop {
  flex-shrink: 0;
}

/* Slash (/) skill picker & @ workspace target autocomplete popover */
.rh-ac-slot {
  position: relative;
}

.rh-ac-popover {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--rh-border);
  border-radius: 10px;
  background: var(--rh-panel);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.32);
  overflow: hidden;
  max-height: 210px;
  z-index: 30;
}

.rh-quick-card .rh-ac-popover {
  margin: 0 10px 8px;
  max-height: 184px;
}

.rh-ac-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 9px;
  background: var(--rh-surface);
  border-bottom: 1px solid var(--rh-border);
  font-size: 10.5px;
  font-weight: 600;
  color: var(--rh-muted);
}

.rh-ac-list {
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
}

.rh-ac-item {
  width: 100%;
  text-align: left;
  border: none;
  border-bottom: 1px solid var(--rh-border);
  background: transparent;
  color: var(--rh-text);
  padding: 6px 9px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  cursor: pointer;
  font-family: var(--rh-font);
}

.rh-ac-item:last-child {
  border-bottom: none;
}

.rh-ac-item:hover,
.rh-ac-item.active {
  background: var(--rh-surface-2);
}

.rh-ac-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.rh-ac-title {
  font-size: 12px;
  font-weight: 700;
  font-family: var(--rh-mono);
  color: var(--rh-accent);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rh-ac-badge {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--rh-border);
  background: var(--rh-surface);
  color: var(--rh-muted);
  flex-shrink: 0;
}

.rh-ac-sub {
  font-size: 11px;
  color: var(--rh-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Lightweight plain-text streaming preview (>25K chars) & composer 100K char counter */
.rh-stream-pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--rh-font);
  font-size: 13px;
  line-height: 1.55;
  color: var(--rh-text);
}

.rh-composer-counter {
  font-size: 10.5px;
  color: var(--rh-muted);
  text-align: right;
  padding: 2px 4px 0;
  font-variant-numeric: tabular-nums;
}

.rh-composer-counter.over {
  color: var(--rh-err-text);
  font-weight: 700;
}

/* Thin, calm scrollbars for panel scroll regions */
.rh-quick-status {
  padding: 4px 10px;
  font-size: 11px;
  line-height: 1.35;
  color: var(--rh-muted);
  background: var(--rh-surface);
  border-bottom: 1px solid var(--rh-border);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex-shrink: 0;
}

.rh-empty-hint {
  font-size: 11px;
  color: var(--rh-muted);
  margin-top: 2px;
}

.rh-chat,
.rh-settings-panel,
.rh-menu-panel,
.rh-conv-panel,
.rh-ext-panel,
.rh-diff,
.rh-code-grid,
.rh-preset-body,
.rh-quick-suggestions,
.rh-quick-results {
  scrollbar-width: thin;
  scrollbar-color: var(--rh-scroll-thumb) transparent;
}

.rh-chat::-webkit-scrollbar,
.rh-settings-panel::-webkit-scrollbar,
.rh-menu-panel::-webkit-scrollbar,
.rh-conv-panel::-webkit-scrollbar,
.rh-ext-panel::-webkit-scrollbar,
.rh-diff::-webkit-scrollbar,
.rh-code-grid::-webkit-scrollbar,
.rh-preset-body::-webkit-scrollbar,
.rh-quick-suggestions::-webkit-scrollbar,
.rh-quick-results::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}

.rh-chat::-webkit-scrollbar-track,
.rh-settings-panel::-webkit-scrollbar-track,
.rh-menu-panel::-webkit-scrollbar-track,
.rh-conv-panel::-webkit-scrollbar-track,
.rh-ext-panel::-webkit-scrollbar-track,
.rh-diff::-webkit-scrollbar-track,
.rh-code-grid::-webkit-scrollbar-track,
.rh-preset-body::-webkit-scrollbar-track,
.rh-quick-suggestions::-webkit-scrollbar-track,
.rh-quick-results::-webkit-scrollbar-track {
  background: transparent;
}

.rh-chat::-webkit-scrollbar-thumb,
.rh-settings-panel::-webkit-scrollbar-thumb,
.rh-menu-panel::-webkit-scrollbar-thumb,
.rh-conv-panel::-webkit-scrollbar-thumb,
.rh-ext-panel::-webkit-scrollbar-thumb,
.rh-diff::-webkit-scrollbar-thumb,
.rh-code-grid::-webkit-scrollbar-thumb,
.rh-preset-body::-webkit-scrollbar-thumb,
.rh-quick-suggestions::-webkit-scrollbar-thumb,
.rh-quick-results::-webkit-scrollbar-thumb {
  background: var(--rh-scroll-thumb);
  border-radius: 999px;
}

.rh-chat::-webkit-scrollbar-thumb:hover,
.rh-settings-panel::-webkit-scrollbar-thumb:hover,
.rh-menu-panel::-webkit-scrollbar-thumb:hover,
.rh-conv-panel::-webkit-scrollbar-thumb:hover,
.rh-ext-panel::-webkit-scrollbar-thumb:hover,
.rh-diff::-webkit-scrollbar-thumb:hover,
.rh-code-grid::-webkit-scrollbar-thumb:hover,
.rh-preset-body::-webkit-scrollbar-thumb:hover,
.rh-quick-suggestions::-webkit-scrollbar-thumb:hover,
.rh-quick-results::-webkit-scrollbar-thumb:hover {
  background: var(--rh-scroll-thumb-hover);
}

@media (max-width: 959px), (max-height: 580px) {
  .rh-ac-list {
    max-height: min(132px, 28vh);
  }
  .rh-attach-tray {
    max-height: 76px;
  }
}

@media (max-height: 500px) {
  .rh-drawer:not(.docked) .rh-composer-row > .rh-composer-input {
    min-height: 52px;
  }
  .rh-drawer:not(.docked) .rh-composer-actions .rh-btn {
    min-height: 30px;
  }
  .rh-ac-list {
    max-height: min(104px, 24vh);
  }
}

@media (pointer: coarse) {
  .rh-ac-item {
    min-height: 40px;
  }
  .rh-conv-icon-btn {
    min-width: 34px;
    min-height: 34px;
    padding: 4px;
  }
  .rh-conv-icon-btn.danger {
    margin-inline-start: 4px;
  }
  .rh-attach-remove {
    min-width: 30px;
    min-height: 30px;
  }
  .rh-msg-act {
    min-height: 34px;
    padding: 4px 8px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .rh-shell *,
  .rh-shell *::before,
  .rh-shell *::after {
    animation: none !important;
    transition: none !important;
  }
}
`;

export { STYLES };
