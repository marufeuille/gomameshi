// Shared stylesheet for all HTML pages served by the Worker.
// Light palette follows the warm paper + terracotta design tokens;
// dark palette adapts automatically via prefers-color-scheme.

export const SITE_CSS = `:root {
  /* Grounds */
  --bg-page: #fafaf5;
  --bg-surface: #ffffff;
  --bg-card: #f6f3ee;
  --bg-soft: #f5f2ed;
  --bg-tabs: #f4f0eb;
  --bg-tile: #f6f1eb;
  --bg-notice: #fdf6ef;
  --bg-warn: #fff4ef;

  /* Ink */
  --ink-primary: #1b1e1a;
  --ink-secondary: #5b6056;
  --ink-muted: #7a7e76;
  --ink-chat-title: #3a4038;
  --ink-prompt: #2a2d28;
  --ink-inverse: #ffffff;

  /* Hairlines */
  --border-card: #e5e3da;
  --border-chat: #eae8e1;
  --border-tab: #e8e5df;
  --border-soft: #ddd9d0;
  --border-pill: #d9d6ce;
  --border-badge: #ece9e3;
  --border-notice: #f1d8c8;
  --border-warn: #f1c7b8;

  /* Accent */
  --accent: #d9480f;
  --accent-hover: #c2410c;
  --warn: #c2410c;

  /* Nutrient meters */
  --meter-protein: #d9480f;
  --meter-fat: #d97706;
  --meter-carbs: #65a30d;
  --meter-total: #b9b8af;
  --meter-track: #f0ede6;

  /* Shadows */
  --shadow-chat: 0 20px 50px rgba(27, 30, 26, 0.05);
  --shadow-sheet: 0 12px 32px rgba(27, 30, 26, 0.05);
  --shadow-tab: 0 1px 2px rgba(27, 30, 26, 0.06);

  /* Typography */
  --font-sans: -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Yu Gothic UI", "Yu Gothic", "Meiryo", sans-serif;
  --font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;

  /* Radii */
  --radius-xs: 2px;
  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 14px;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg-page: #12110f;
    --bg-surface: #1a1916;
    --bg-card: #1f1d19;
    --bg-soft: #26231e;
    --bg-tabs: #171613;
    --bg-tile: #2b241d;
    --bg-notice: #241c15;
    --bg-warn: #281915;

    --ink-primary: #f2f1ea;
    --ink-secondary: #b4b2a7;
    --ink-muted: #8e8c82;
    --ink-chat-title: #dfddd4;
    --ink-prompt: #e6e4dc;
    --ink-inverse: #141310;

    --border-card: #2c2a25;
    --border-chat: #292722;
    --border-tab: #2f2d27;
    --border-soft: #38352e;
    --border-pill: #3f3b33;
    --border-badge: #322f29;
    --border-notice: #5a3824;
    --border-warn: #6b3525;

    --accent: #fb923c;
    --accent-hover: #f97316;
    --warn: #fb923c;

    --meter-protein: #fb923c;
    --meter-fat: #f59e0b;
    --meter-carbs: #84cc16;
    --meter-total: #6d6b62;
    --meter-track: #2b2822;

    --shadow-chat: 0 20px 50px rgba(0, 0, 0, 0.35);
    --shadow-sheet: 0 12px 32px rgba(0, 0, 0, 0.28);
    --shadow-tab: 0 1px 2px rgba(0, 0, 0, 0.35);
  }
}

*, *::before, *::after {
  box-sizing: border-box;
}

html {
  scroll-behavior: smooth;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}

body {
  margin: 0;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background-color: var(--bg-page);
  color: var(--ink-primary);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.75;
  overflow-x: hidden;
}

img {
  display: block;
  max-width: 100%;
  height: auto;
}

a {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 3px;
  text-decoration-thickness: 1px;
}

a:hover {
  color: var(--accent-hover);
}

a:focus-visible,
button:focus-visible,
input:focus-visible,
summary:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

code {
  font-family: var(--font-mono);
  font-size: 0.88em;
  background-color: var(--bg-soft);
  border: 1px solid var(--border-tab);
  padding: 0.12em 0.38em;
  border-radius: 4px;
  color: var(--ink-primary);
  word-break: break-word;
}

.page-main {
  flex: 1 0 auto;
}

.page-shell {
  max-width: 780px;
  margin: 0 auto;
  padding: 36px 20px 24px;
}

body.layout-narrow .page-shell {
  max-width: 540px;
  padding-top: 48px;
}

/* Top Bar */
.topbar-wrap {
  border-bottom: 1px solid var(--border-card);
}

.topbar {
  height: 54px;
  max-width: 1052px;
  margin: 0 auto;
  padding: 0 20px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

body.layout-wide .topbar {
  max-width: 780px;
}

body.layout-narrow .topbar {
  max-width: 540px;
}

.topbar-brand {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  font-size: 14px;
  line-height: 20px;
  font-weight: 600;
  color: var(--ink-primary);
  text-decoration: none;
}

.topbar-brand:hover {
  color: var(--ink-primary);
}

.brand-mark {
  width: 22px;
  height: 22px;
  flex-shrink: 0;
  border-radius: 5px;
}

.topbar-nav {
  display: flex;
  align-items: center;
  gap: 20px;
}

.topbar-link {
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  color: var(--ink-secondary);
  text-decoration: none;
  transition: color 150ms ease;
}

.topbar-link:hover {
  color: var(--accent);
}

/* Shared Eyebrow & Section Header */
.eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 16px;
  letter-spacing: 0.6px;
  color: var(--ink-secondary);
  text-transform: uppercase;
}

.eyebrow-sq {
  width: 6px;
  height: 6px;
  border-radius: var(--radius-xs);
  background-color: var(--accent);
  flex-shrink: 0;
}

.section-header {
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
}

.icon-badge {
  width: 38px;
  height: 38px;
  border-radius: var(--radius-md);
  background-color: var(--bg-soft);
  border: 1px solid var(--border-badge);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--accent);
  margin-bottom: 14px;
}

.icon-badge svg {
  width: 15px;
  height: 15px;
}

.section-heading {
  margin: 10px 0 0;
  font-size: 23px;
  line-height: 1.35;
  font-weight: 700;
  letter-spacing: -0.3px;
  color: var(--ink-primary);
}

.section-intro {
  margin: 10px 0 0;
  font-size: 14px;
  line-height: 1.7;
  color: var(--ink-secondary);
}

/* Buttons */
.btn,
button,
a.button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 40px;
  padding: 9px 16px;
  border-radius: var(--radius-sm);
  font-family: var(--font-sans);
  font-size: 13.5px;
  line-height: 18px;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  border: 1px solid var(--border-soft);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  transition: background-color 150ms ease, border-color 150ms ease, color 150ms ease, transform 150ms ease;
}

.btn:active,
button:active,
a.button:active {
  transform: translateY(1px);
}

.btn-primary,
a.button,
button.approve {
  background-color: var(--ink-primary);
  color: var(--ink-inverse);
  border-color: var(--ink-primary);
}

.btn-primary:hover,
a.button:hover,
button.approve:hover {
  background-color: var(--accent-hover);
  border-color: var(--accent-hover);
  color: #ffffff;
}

.btn-accent {
  background-color: var(--accent);
  color: #ffffff;
  border-color: var(--accent);
}

.btn-accent:hover {
  background-color: var(--accent-hover);
  border-color: var(--accent-hover);
  color: #ffffff;
}

.btn-soft,
button.deny {
  background-color: var(--bg-soft);
  color: var(--ink-primary);
  border-color: var(--border-soft);
}

.btn-soft:hover,
button.deny:hover {
  background-color: var(--bg-surface);
  border-color: var(--border-pill);
  color: var(--ink-primary);
}

.btn-danger {
  background-color: var(--accent);
  color: #ffffff;
  border-color: var(--accent);
}

.btn-danger:hover {
  background-color: var(--accent-hover);
  border-color: var(--accent-hover);
  color: #ffffff;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  margin: 16px 0;
}

/* Turnstile draws its own box inside this div; just give it room. */
.cf-turnstile {
  margin: 16px 0 0;
  min-height: 65px;
}

/* Landing Hero */
.hero {
  max-width: 1052px;
  margin: 40px auto 0;
  padding: 0 20px;
  display: grid;
  grid-template-columns: minmax(0, 410px) minmax(0, 1fr);
  gap: 44px;
  align-items: center;
}

.hero-h1 {
  margin: 14px 0 0;
  font-size: 38px;
  line-height: 1.24;
  font-weight: 700;
  letter-spacing: -0.9px;
  color: var(--ink-primary);
}

.hero-h1-line {
  display: block;
}

.hero-lead {
  margin: 18px 0 0;
  max-width: 400px;
  font-size: 14px;
  line-height: 1.8;
  color: var(--ink-secondary);
}

.hero-points {
  margin: 16px 0 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--ink-secondary);
}

.hero-points li {
  position: relative;
  padding-left: 14px;
}

.hero-points li::before {
  content: "・";
  position: absolute;
  left: 0;
  color: var(--accent);
}

.hero-points a {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.hero-actions {
  margin-top: 26px;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.hero-note {
  margin: 16px 0 0;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--ink-muted);
}

.hero-visual {
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-card);
  overflow: hidden;
  background-color: var(--bg-card);
  box-shadow: var(--shadow-sheet);
}

.hero-visual img {
  width: 100%;
  aspect-ratio: 1536 / 861;
  object-fit: cover;
}

@media (prefers-color-scheme: dark) {
  .hero-visual img {
    filter: brightness(0.92) contrast(1.03);
  }
}

/* Try It Now + Chat Window */
.try-now {
  max-width: 790px;
  margin: 76px auto 0;
  padding: 0 20px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
}

.try-now .section-heading {
  margin-top: 14px;
}

.prompt-pill {
  margin-top: 22px;
  min-height: 42px;
  padding: 10px 18px;
  background-color: var(--bg-surface);
  border: 1px solid var(--border-pill);
  border-radius: var(--radius-md);
  display: inline-flex;
  align-items: center;
  gap: 9px;
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--ink-prompt);
}

.prompt-pill svg {
  width: 14px;
  height: 14px;
  color: var(--ink-muted);
  flex-shrink: 0;
}

.chat-wrap {
  max-width: 790px;
  margin: 28px auto 0;
  padding: 0 20px;
}

.chat-window {
  width: 100%;
  max-width: 750px;
  margin: 0 auto;
  background-color: var(--bg-surface);
  border: 1px solid var(--border-chat);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-chat);
  display: flex;
  flex-direction: column;
}

.chat-header {
  height: 50px;
  padding: 0 18px;
  border-bottom: 1px solid var(--border-chat);
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.chat-header-left {
  display: flex;
  align-items: center;
  gap: 9px;
}

.chat-avatar {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background-color: var(--bg-soft);
  border: 1px solid var(--border-pill);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--accent);
}

.chat-avatar svg {
  width: 12px;
  height: 12px;
}

.chat-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-chat-title);
}

.chat-tool-pill {
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1;
  padding: 5px 8px;
  border-radius: 999px;
  background-color: var(--bg-soft);
  border: 1px solid var(--border-tab);
  color: var(--ink-secondary);
}

.chat-body {
  padding: 22px 24px 20px;
  display: flex;
  flex-direction: column;
}

.chat-user-msg {
  margin: 0;
  display: inline-block;
  align-self: flex-start;
  padding: 9px 14px;
  border-radius: var(--radius-md);
  background-color: var(--bg-soft);
  border: 1px solid var(--border-tab);
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--ink-primary);
}

.chat-results {
  margin-top: 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.chat-row {
  display: grid;
  grid-template-columns: 110px 1fr;
  align-items: center;
  gap: 14px;
}

.chat-row-label {
  font-size: 12px;
  line-height: 1.5;
  font-weight: 500;
  color: var(--ink-muted);
}

.chat-row-data {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px 14px;
}

.chat-figures {
  font-size: 13px;
  line-height: 1.5;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--ink-primary);
}

.meter-track {
  width: 130px;
  height: 4px;
  background-color: var(--meter-track);
  border-radius: var(--radius-xs);
  overflow: hidden;
  flex-shrink: 0;
}

.meter-fill {
  display: block;
  height: 100%;
  border-radius: var(--radius-xs);
}

.meter-fill--total {
  width: 46%;
  background-color: var(--meter-total);
}

.meter-stack {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 130px;
  flex-shrink: 0;
}

.meter-fill--p {
  width: 64%;
  background-color: var(--meter-protein);
}

.meter-fill--f {
  width: 54%;
  background-color: var(--meter-fat);
}

.meter-fill--c {
  width: 68%;
  background-color: var(--meter-carbs);
}

.chat-caption {
  margin-top: 22px;
  padding-top: 14px;
  border-top: 1px solid var(--border-chat);
  font-size: 12px;
  line-height: 1.5;
  color: var(--ink-muted);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 16px;
}

.chat-caption-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--accent);
  text-decoration: none;
  font-weight: 500;
}

.chat-caption-link:hover {
  color: var(--ink-primary);
}

.chat-caption-link svg {
  width: 12px;
  height: 12px;
}

/* Features */
.features {
  max-width: 820px;
  margin: 0 auto;
  padding: 96px 20px 0;
}

.features-grid {
  margin-top: 34px;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.feature-card {
  background-color: var(--bg-card);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-md);
  padding: 22px;
}

.feature-icon {
  width: 18px;
  height: 18px;
  color: var(--accent);
  margin-bottom: 12px;
}

.feature-title {
  margin: 0;
  font-size: 15.5px;
  line-height: 1.45;
  font-weight: 700;
  color: var(--ink-primary);
}

.feature-body {
  margin: 8px 0 0;
  font-size: 13.5px;
  line-height: 1.75;
  color: var(--ink-secondary);
}

/* Setup */
.setup {
  max-width: 690px;
  margin: 0 auto;
  padding: 96px 20px 0;
}

.setup-box {
  margin-top: 32px;
  background-color: var(--bg-card);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-md);
  padding: 26px 28px;
  text-align: left;
}

.setup-box--compact {
  margin-top: 12px;
  padding: 20px 22px;
}

.step-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.step-item {
  display: flex;
  align-items: baseline;
  gap: 12px;
  font-size: 13.5px;
  line-height: 1.7;
  color: var(--ink-secondary);
}

.step-idx {
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 18px;
  font-weight: 600;
  color: var(--accent);
  flex-shrink: 0;
  width: 14px;
}

.step-note {
  margin: 12px 0 0;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--ink-muted);
}

.step-code {
  display: block;
  margin-top: 8px;
  padding: 10px 12px;
  background-color: var(--bg-surface);
  border: 1px solid var(--border-tab);
  border-radius: var(--radius-sm);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.6;
  color: var(--ink-primary);
  word-break: break-all;
}

.connector-sheet {
  margin-top: 24px;
  background-color: var(--bg-surface);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-sheet);
  padding: 18px 20px;
}

.connector-head {
  display: flex;
  align-items: center;
  gap: 10px;
}

.connector-tile {
  width: 26px;
  height: 26px;
  border-radius: var(--radius-sm);
  background-color: var(--bg-tile);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--accent);
}

.connector-tile svg {
  width: 14px;
  height: 14px;
}

.connector-title {
  font-size: 13px;
  font-weight: 650;
  color: var(--ink-primary);
}

.connector-field {
  margin-top: 14px;
  border: 1px solid var(--border-tab);
  border-radius: var(--radius-sm);
  overflow: hidden;
}

.connector-field-label {
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-tab);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 12px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--accent);
}

.connector-field-hint {
  font-weight: 500;
  color: var(--ink-muted);
}

.connector-field-label svg {
  width: 12px;
  height: 12px;
}

.connector-field-val {
  padding: 10px 12px;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.6;
  color: var(--ink-primary);
  word-break: break-all;
  user-select: all;
  -webkit-user-select: all;
  cursor: text;
}

/* Comparison (Why Gomameshi) */
.diff {
  max-width: 820px;
  margin: 0 auto;
  padding: 96px 20px 0;
}

.diff-grid {
  margin-top: 34px;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
}

.diff-card {
  background-color: var(--bg-card);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-md);
  padding: 20px;
  min-width: 0;
}

.diff-title {
  margin: 0;
  font-size: 15px;
  line-height: 1.45;
  font-weight: 700;
  color: var(--ink-primary);
}

.diff-body {
  margin: 8px 0 0;
  font-size: 13px;
  line-height: 1.75;
  color: var(--ink-secondary);
}

/* Client compatibility cards & setup hints */
.client-grid {
  margin-top: 16px;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.client-card {
  background-color: var(--bg-surface);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-md);
  padding: 16px 18px;
  min-width: 0;
}

.client-title {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.45;
  font-weight: 700;
  color: var(--ink-primary);
}

.client-body {
  margin: 6px 0 0;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--ink-secondary);
  overflow-wrap: anywhere;
}

.client-body code {
  font-family: var(--font-mono);
  font-size: 11.5px;
  padding: 1px 4px;
  border-radius: var(--radius-xs);
  background-color: var(--bg-soft);
}

.setup-plan-note {
  text-align: center;
  margin-top: 14px;
}

.client-hints {
  margin: 14px 0 0;
  padding-left: 1.25rem;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--ink-secondary);
}

.client-hints li + li {
  margin-top: 6px;
}

.client-hints strong {
  color: var(--ink-primary);
}

.setup-lead-notice {
  margin: 0 0 10px;
  padding: 10px 14px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-notice);
  background-color: var(--bg-notice);
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--ink-primary);
}

.first-prompts {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--border-tab);
}

.first-prompts-title {
  margin: 0;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-primary);
}

.first-prompt-list {
  margin: 8px 0 0;
  padding-left: 1.25rem;
  font-size: 13px;
  line-height: 1.7;
  color: var(--ink-secondary);
}

.first-prompt-list li + li {
  margin-top: 4px;
}

/* Pricing */
.pricing {
  max-width: 820px;
  margin: 0 auto;
  padding: 96px 20px 0;
}

.pricing-grid {
  margin-top: 34px;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  align-items: start;
}

.price-card {
  background-color: var(--bg-card);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-md);
  padding: 22px;
}

.price-row {
  background-color: var(--bg-surface);
  border: 1px solid var(--border-tab);
  border-radius: var(--radius-sm);
  padding: 16px;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.price-plan {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink-primary);
}

.price-amount {
  font-size: 16px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--ink-primary);
}

.price-desc {
  margin: 14px 0 0;
  font-size: 13px;
  line-height: 1.75;
  color: var(--ink-secondary);
}

.pricing-terms {
  display: flex;
  flex-direction: column;
  gap: 12px;
  font-size: 13px;
  line-height: 1.75;
  color: var(--ink-secondary);
  padding: 4px 2px;
}

.pricing-terms p {
  margin: 0;
}

/* Self-Host */
.self-host {
  max-width: 640px;
  margin: 0 auto;
  padding: 96px 20px 0;
}

.self-host-box {
  margin-top: 32px;
  background-color: var(--bg-card);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-md);
  padding: 22px 24px;
}

.data-title {
  margin: 0;
  font-size: 15.5px;
  line-height: 1.45;
  font-weight: 700;
  color: var(--ink-primary);
}

.data-body {
  margin: 10px 0 0;
  font-size: 13.5px;
  line-height: 1.75;
  color: var(--ink-secondary);
}

.self-host-meta {
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid var(--border-tab);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--ink-muted);
}

.self-host-link {
  font-family: var(--font-sans);
  font-size: 13px;
  font-weight: 600;
  color: var(--accent);
  text-decoration: none;
}

.self-host-link:hover {
  color: var(--accent-hover);
  text-decoration: underline;
}

/* Landing FAQ Callout */
.faq-callout {
  max-width: 640px;
  margin: 0 auto;
  padding: 96px 20px 0;
}

.faq-callout-box {
  margin-top: 32px;
  background-color: var(--bg-card);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-md);
  padding: 22px 24px;
}

.faq-callout-meta {
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid var(--border-tab);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--ink-muted);
}

.faq-callout-link {
  font-family: var(--font-sans);
  font-size: 13px;
  font-weight: 600;
  color: var(--accent);
  text-decoration: none;
}

.faq-callout-link:hover {
  color: var(--accent-hover);
  text-decoration: underline;
}

/* Landing Bottom CTA */
.landing-cta {
  max-width: 640px;
  margin: 0 auto;
  padding: 56px 20px 0;
}

.landing-cta-box {
  margin: 0;
  padding: 28px 26px;
  text-align: center;
}

.landing-cta-box h2 {
  margin: 0;
  font-size: 20px;
  line-height: 1.4;
  font-weight: 700;
  color: var(--ink-primary);
}

.landing-cta-box p {
  margin: 10px 0 0;
  font-size: 13.5px;
  line-height: 1.75;
  color: var(--ink-secondary);
}

.landing-cta-actions {
  justify-content: center;
  margin: 20px 0 0;
}

/* FAQ Page (/faq) */
.faq-toc {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0 0 28px;
}

.faq-toc a {
  display: inline-flex;
  align-items: center;
  padding: 6px 12px;
  border-radius: 999px;
  border: 1px solid var(--border-card);
  background-color: var(--bg-card);
  font-size: 13px;
  font-weight: 500;
  color: var(--ink-secondary);
  text-decoration: none;
  transition: border-color 150ms ease, color 150ms ease, background-color 150ms ease;
}

.faq-toc a:hover {
  border-color: var(--accent);
  background-color: var(--bg-surface);
  color: var(--accent);
}

.faq-group {
  margin-top: 34px;
  scroll-margin-top: 24px;
}

.faq-group-title {
  margin: 0 0 14px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border-card);
  font-size: 18px;
  line-height: 1.4;
  font-weight: 700;
  color: var(--ink-primary);
}

.faq-list {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.faq-list .faq-item {
  margin: 0;
  scroll-margin-top: 24px;
}

.faq-question {
  margin: 0;
  display: flex;
  align-items: baseline;
  gap: 10px;
  font-size: 16px;
  line-height: 1.45;
  font-weight: 700;
  color: var(--ink-primary);
}

.faq-q-mark {
  flex-shrink: 0;
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 700;
  color: var(--accent);
}

.faq-answer {
  margin-top: 10px;
}

.faq-answer p {
  margin: 0;
  font-size: 14px;
  line-height: 1.8;
  color: var(--ink-secondary);
}

.faq-answer p + p {
  margin-top: 8px;
}

.faq-links {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--border-tab);
  display: flex;
  flex-wrap: wrap;
  gap: 8px 18px;
}

.faq-links a {
  font-size: 13px;
  font-weight: 500;
}

.faq-cta,
.article-cta {
  margin-top: 40px;
}

.faq-cta h2,
.article-cta h2 {
  margin: 0 0 8px;
  font-size: 18px;
  line-height: 1.4;
  font-weight: 700;
  color: var(--ink-primary);
}

.faq-cta p,
.article-cta p {
  margin: 0;
  color: var(--ink-secondary);
}

.faq-cta .actions,
.article-cta .actions {
  margin-bottom: 0;
}

/* Articles Page (/articles) */
.article-list {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.article-entry {
  position: relative;
  margin: 0;
  transition: border-color 150ms ease;
}

.article-entry:hover {
  border-color: var(--accent);
}

.article-entry-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}

.article-source {
  flex-shrink: 0;
  display: inline-block;
  padding: 1px 7px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-badge);
  background-color: var(--bg-soft);
  font-size: 11px;
  line-height: 1.5;
  font-weight: 600;
  color: var(--ink-secondary);
}

.article-source--note {
  border-color: var(--border-notice);
  background-color: var(--bg-notice);
  color: var(--accent);
}

.article-source--zenn {
  border-color: var(--border-card);
  background-color: var(--bg-tile);
  color: var(--ink-primary);
}

.article-date {
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.4;
  color: var(--ink-muted);
}

.article-title {
  margin: 0;
  font-size: 17px;
  line-height: 1.45;
  font-weight: 700;
  color: var(--ink-primary);
}

.article-title-link {
  color: inherit;
  text-decoration: none;
}

.article-title-link::after {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
}

.article-title-link:hover {
  color: var(--accent);
}

.article-summary {
  margin: 8px 0 0;
  font-size: 13.5px;
  line-height: 1.75;
  color: var(--ink-secondary);
}

.article-entry-foot {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--border-tab);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.article-host {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--ink-muted);
}

.article-read-link {
  font-size: 13px;
  font-weight: 600;
  color: var(--accent);
}

.article-entry:hover .article-read-link {
  color: var(--accent-hover);
}

/* Account, Auth, Consent & Shared Cards */
.page-head {
  margin-bottom: 24px;
}

.page-head h1 {
  margin: 8px 0 0;
  font-size: 26px;
  line-height: 1.3;
  font-weight: 700;
  letter-spacing: -0.4px;
  color: var(--ink-primary);
}

.page-head .muted {
  margin: 8px 0 0;
}

.top-nav {
  margin-bottom: 20px;
  font-size: 13px;
}

.top-nav a {
  text-decoration: none;
  color: var(--ink-secondary);
  font-weight: 500;
}

.top-nav a:hover {
  color: var(--accent);
}

.muted {
  font-size: 13px;
  line-height: 1.65;
  color: var(--ink-muted);
}

.warn {
  color: var(--warn);
}

.box,
.card {
  background-color: var(--bg-card);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-md);
  padding: 18px 20px;
  margin: 14px 0;
}

.card-surface {
  background-color: var(--bg-surface);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-md);
  padding: 20px 22px;
  margin: 14px 0;
  box-shadow: var(--shadow-sheet);
}

.notice-box {
  background-color: var(--bg-notice);
  border: 1px solid var(--border-notice);
  border-radius: var(--radius-md);
  padding: 14px 18px;
  margin: 0 0 20px;
  font-size: 13.5px;
  color: var(--ink-primary);
}

.notice-box p {
  margin: 0;
}

.notice-box p + p {
  margin-top: 6px;
}

.legal-notice-wrap {
  max-width: 1052px;
  margin: 14px auto 0;
  padding: 0 20px;
}

.legal-notice-wrap .legal-notice {
  margin-bottom: 0;
}

.legal-notice-wrap + .hero {
  margin-top: 18px;
}

.legal-notice p:not(.legal-notice-title) {
  color: var(--ink-secondary);
}

.legal-notice.legal-notice--compact {
  padding: 8px 14px;
  border-radius: var(--radius-sm);
  font-size: 12.5px;
  line-height: 1.5;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
}

.legal-notice-badge {
  font-size: 11px;
  font-weight: 700;
  color: var(--accent);
  flex-shrink: 0;
}

.legal-notice--compact .legal-notice-title {
  color: var(--ink-primary);
}

.legal-notice--compact .legal-notice-links {
  color: var(--ink-secondary);
  margin-left: auto;
  white-space: nowrap;
}

.warn-box {
  background-color: var(--bg-warn);
  border: 1px solid var(--border-warn);
  border-radius: var(--radius-md);
  padding: 16px 18px;
  margin: 14px 0;
}

.warn-box p {
  margin: 0;
}

.warn-box p + p {
  margin-top: 8px;
}

.section-block {
  margin-top: 34px;
}

.section-block h2 {
  margin: 0 0 10px;
  font-size: 17px;
  line-height: 1.4;
  font-weight: 700;
  color: var(--ink-primary);
}

.section-block > p {
  margin: 8px 0;
  color: var(--ink-secondary);
}

.section-block-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}

.section-block-head h2 {
  margin: 0;
}

.section-more-link {
  font-size: 13px;
  font-weight: 500;
  text-decoration: none;
}

.section-more-link:hover {
  text-decoration: underline;
}

.release-list {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.release-list .release-entry {
  margin: 0;
}

.release-entry-head {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 12px;
}

.release-date {
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.4;
  color: var(--ink-muted);
}

.release-title {
  margin: 0;
  font-size: 17px;
  line-height: 1.4;
  font-weight: 700;
  color: var(--ink-primary);
}

.release-entry--compact .release-title {
  font-size: 15px;
}

.release-items {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.release-item {
  display: flex;
  align-items: baseline;
  gap: 10px;
  font-size: 13.5px;
  line-height: 1.65;
  color: var(--ink-secondary);
}

.release-kind {
  flex-shrink: 0;
  display: inline-block;
  padding: 1px 7px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-badge);
  background-color: var(--bg-soft);
  font-size: 11px;
  line-height: 1.5;
  font-weight: 600;
  color: var(--ink-secondary);
}

.release-kind--added {
  border-color: var(--border-notice);
  background-color: var(--bg-notice);
  color: var(--accent);
}

.release-kind--improved {
  border-color: var(--border-card);
  background-color: var(--bg-tile);
  color: var(--ink-primary);
}

.release-kind--fixed {
  border-color: var(--border-warn);
  background-color: var(--bg-warn);
  color: var(--warn);
}

.release-kind--changed {
  border-color: var(--border-soft);
  background-color: var(--bg-soft);
  color: var(--ink-secondary);
}

.status-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.status-badge {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 15px;
  font-weight: 700;
  color: var(--ink-primary);
}

.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background-color: var(--accent);
  flex-shrink: 0;
}

.status-details {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border-tab);
  font-size: 13.5px;
  color: var(--ink-secondary);
}

.status-details p {
  margin: 0;
}

.status-details p + p {
  margin-top: 8px;
}

.box > p:first-child,
.card-surface > p:first-child {
  margin-top: 0;
}

.box > p:last-child,
.card-surface > p:last-child {
  margin-bottom: 0;
}

.app-card {
  background-color: var(--bg-surface);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-md);
  padding: 16px 18px;
  margin: 12px 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}

.app-meta p {
  margin: 0;
  font-size: 13.5px;
}

.app-meta .muted {
  margin-top: 4px;
  font-size: 12.5px;
}

.terms-list {
  margin: 12px 0 16px;
  padding-left: 1.35rem;
  font-size: 13.5px;
  color: var(--ink-secondary);
}

.terms-list li + li {
  margin-top: 6px;
}

.field-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin: 12px 0;
}

.field-label {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink-primary);
}

input[type="text"],
input:not([type]) {
  min-height: 40px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-pill);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font-family: var(--font-mono);
  font-size: 13.5px;
  min-width: 220px;
}

.check-label {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin: 14px 0 16px;
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--ink-primary);
  cursor: pointer;
}

input[type="checkbox"] {
  width: 17px;
  height: 17px;
  margin-top: 3px;
  flex-shrink: 0;
  accent-color: var(--accent);
}

details.disclosure {
  background-color: var(--bg-card);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-md);
  padding: 14px 18px;
  margin: 16px 0;
}

details.disclosure summary {
  cursor: pointer;
  font-weight: 600;
  font-size: 14px;
  color: var(--ink-primary);
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

details.disclosure summary::-webkit-details-marker {
  display: none;
}

details.disclosure summary::after {
  content: "+";
  font-family: var(--font-mono);
  font-size: 15px;
  color: var(--ink-muted);
}

details.disclosure[open] summary::after {
  content: "−";
}

details.disclosure[open] summary {
  margin-bottom: 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border-tab);
}

.id-box {
  background-color: var(--bg-surface);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-sm);
  padding: 12px 14px;
  font-family: var(--font-mono);
  font-size: 13px;
  color: var(--ink-primary);
  word-break: break-all;
}

.danger-zone {
  margin-top: 40px;
  padding-top: 24px;
  border-top: 1px solid var(--border-card);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}

.danger-link {
  font-size: 13px;
  color: var(--ink-muted);
}

.danger-link:hover {
  color: var(--warn);
}

/* Consent Card (/authorize) */
.consent-card {
  background-color: var(--bg-surface);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-lg);
  padding: 24px;
  box-shadow: var(--shadow-sheet);
}

.consent-brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-secondary);
  margin-bottom: 12px;
}

.consent-card h1 {
  margin: 0 0 16px;
  font-size: 22px;
  line-height: 1.35;
  font-weight: 700;
}

.consent-box {
  background-color: var(--bg-card);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-md);
  padding: 16px 18px;
  margin-bottom: 20px;
  font-size: 13.5px;
}

.consent-box p {
  margin: 0;
}

.consent-box p + p {
  margin-top: 8px;
}

.consent-box ul {
  margin: 12px 0;
  padding-left: 1.3rem;
}

.consent-box li + li {
  margin-top: 4px;
}

/* Legal Prose (/terms, /privacy, /tokushoho) */
.legal-article {
  font-size: 14.5px;
  line-height: 1.8;
  color: var(--ink-primary);
}

.legal-article h1 {
  margin: 8px 0 0;
  font-size: 26px;
  line-height: 1.3;
  font-weight: 700;
}

.legal-article h2 {
  margin: 34px 0 12px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border-card);
  font-size: 18px;
  line-height: 1.4;
  font-weight: 700;
}

.legal-article p {
  margin: 12px 0;
  color: var(--ink-secondary);
}

.legal-article ul,
.legal-article ol {
  margin: 12px 0;
  padding-left: 1.4rem;
  color: var(--ink-secondary);
}

.legal-article li + li {
  margin-top: 8px;
}

.legal-article strong {
  color: var(--ink-primary);
}

dl.legal {
  display: grid;
  grid-template-columns: minmax(11rem, 14rem) 1fr;
  gap: 0 18px;
  border-top: 1px solid var(--border-card);
  margin: 20px 0;
}

dl.legal dt {
  font-weight: 700;
  padding: 13px 0;
  border-bottom: 1px solid var(--border-tab);
  color: var(--ink-primary);
}

dl.legal dd {
  margin: 0;
  padding: 13px 0;
  border-bottom: 1px solid var(--border-tab);
  color: var(--ink-secondary);
}

/* Footer */
.site-footer {
  max-width: 820px;
  width: 100%;
  margin: 72px auto 0;
  padding: 28px 20px 42px;
  border-top: 1px solid var(--border-card);
  text-align: center;
}

body.layout-wide .site-footer {
  max-width: 780px;
}

body.layout-narrow .site-footer {
  max-width: 540px;
}

.site-footer nav {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 10px 24px;
}

.site-footer a {
  font-size: 12.5px;
  line-height: 18px;
  color: var(--ink-muted);
  text-decoration: none;
  transition: color 150ms ease;
}

.site-footer a:hover {
  color: var(--ink-primary);
}

/* Motion (Progressive Enhancement, CSS-only) */
@media (prefers-reduced-motion: no-preference) {
  .hero-copy {
    animation: heroFadeUp 480ms cubic-bezier(0.22, 1, 0.36, 1) both;
  }

  .hero-visual {
    animation: heroFadeUp 560ms cubic-bezier(0.22, 1, 0.36, 1) 80ms both;
  }

  @keyframes heroFadeUp {
    from {
      opacity: 0;
      transform: translateY(10px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }
}

/* Responsive */
@media (max-width: 1024px) {
  .hero {
    grid-template-columns: 1fr;
    gap: 28px;
    margin-top: 28px;
  }

  .hero-copy {
    max-width: 600px;
  }

  .legal-notice-wrap + .hero {
    margin-top: 14px;
  }
}

@media (max-width: 720px) {
  body.layout-landing .page-main {
    display: flex;
    flex-direction: column;
  }

  .legal-notice-wrap {
    order: 1;
  }

  .hero {
    display: contents;
  }

  .hero-copy {
    order: 2;
    padding: 0 20px;
    margin-top: 24px;
  }

  .hero-lead {
    margin-top: 12px;
    line-height: 1.65;
  }

  .hero-points {
    margin-top: 10px;
    gap: 2px;
    font-size: 12px;
    line-height: 1.5;
  }

  .hero-actions {
    margin-top: 14px;
  }

  .hero-note {
    margin-top: 10px;
    line-height: 1.55;
  }

  .legal-notice-wrap ~ .hero-copy {
    margin-top: 14px;
  }

  .chat-wrap {
    order: 3;
    margin-top: 18px;
  }

  .hero-visual {
    order: 4;
    margin: 48px 20px 0;
  }

  .try-now {
    order: 5;
    margin-top: 48px;
    padding-top: 0;
  }

  .diff {
    order: 6;
  }

  .features {
    order: 7;
  }

  .setup {
    order: 8;
  }

  .pricing {
    order: 9;
  }

  .self-host {
    order: 10;
  }

  .faq-callout {
    order: 11;
  }

  .landing-cta {
    order: 12;
  }

  .legal-notice--compact .legal-notice-links {
    margin-left: 0;
  }
  .hero-h1 {
    font-size: 31px;
    letter-spacing: -0.6px;
  }

  .section-heading {
    font-size: 20px;
  }

  .chat-body {
    padding: 18px;
  }

  .chat-row {
    grid-template-columns: 1fr;
    gap: 4px;
  }

  .diff,
  .features,
  .setup,
  .pricing,
  .self-host,
  .faq-callout {
    margin-top: 64px;
    padding-top: 0;
  }

  .landing-cta {
    padding-top: 40px;
  }

  .landing-cta-box {
    padding: 22px 18px;
  }

  .diff-grid,
  .client-grid,
  .features-grid,
  .pricing-grid {
    grid-template-columns: 1fr;
  }

  .setup-box {
    padding: 20px 18px;
  }

  dl.legal {
    grid-template-columns: 1fr;
  }

  dl.legal dt {
    border-bottom: none;
    padding-bottom: 2px;
  }

  dl.legal dd {
    padding-top: 2px;
  }

  .site-footer {
    margin-top: 56px;
  }
}

@media (max-width: 480px) {
  .topbar-nav {
    gap: 14px;
  }

  .topbar-link--github {
    display: none;
  }

  .hero-h1 {
    font-size: 27px;
  }
}

/* Dev environment indicator (rendered only on dev / local loopback hosts) */
html:has(body.is-dev) {
  scroll-padding-top: 40px;
}

body.is-dev {
  overflow-x: clip;
}

.dev-env-banner {
  position: sticky;
  top: 0;
  z-index: 200;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 6px 8px;
  padding: 5px 12px;
  background-color: #facc15;
  background-image: repeating-linear-gradient(
    -45deg,
    #facc15,
    #facc15 10px,
    #fde047 10px,
    #fde047 20px
  );
  border-bottom: 2px solid #18181b;
  color: #18181b;
  font-size: 12px;
  line-height: 1.4;
  font-weight: 700;
  text-align: center;
}

.dev-env-pill {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 4px;
  background-color: #18181b;
  color: #fde047;
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.3;
  font-weight: 800;
  letter-spacing: 0.08em;
}

.dev-env-text {
  white-space: nowrap;
}

.dev-env-host {
  max-width: 100%;
  padding: 1px 6px;
  border: 1px solid rgba(24, 24, 27, 0.35);
  border-radius: 4px;
  background-color: rgba(255, 255, 255, 0.72);
  color: #18181b;
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.3;
  font-weight: 700;
  overflow-wrap: anywhere;
}

body.is-dev .topbar-brand::after,
body.is-dev .consent-brand::after {
  content: "DEV";
  display: inline-block;
  padding: 1px 5px;
  border: 1px solid #18181b;
  border-radius: 4px;
  background-color: #facc15;
  color: #18181b;
  font-family: var(--font-mono);
  font-size: 10px;
  line-height: 1.3;
  font-weight: 800;
  letter-spacing: 0.06em;
  vertical-align: middle;
}
`;
