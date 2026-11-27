---
name: "AI Command Center — Lavender Telemetry Bento"
description: "Enterprise engineering operations design system for multi-project, multi-agent orchestration across desktop and mobile."
---

## Overview

**AI Command Center** is a persistent engineering operations environment built for project owners supervising collaborating AI agents, runtimes, servers, and repositories. The interface balances the conversational clarity of modern AI workspaces with the information density, precision, and structural discipline of Linear, VS Code, GitHub, and distributed tracing consoles.

The visual language is **calm, precise, and trustworthy**. Neutral surfaces and hairline tonal separation keep focus on live conversations, execution evidence, and approval gates. Both **Light** and **Dark** modes are first-class, alongside **English (LTR)** and **Arabic (RTL)** layouts across desktop, tablet, and mobile viewports.

## Colors

**Lavender Telemetry Bento** (owner restyle, 2026-11-26; reference: the Stitch `command_room_*` and `concept_lavender_telemetry_bento_reference_style_2` screens). A white canvas holds soft grey **bento cards**; white **inner tiles** sit inside the cards. One **lavender-violet** accent marks interactive focus and active state. Emerald, amber and rose are reserved for operational states, approvals and evidence, never decoration.

- **Primary:** Lavender-violet (`#6B57D6`, dark `#8B7AE8`) for actions, active navigation and owner focus. Soft tint `primary-container`.
- **Surfaces (bento mapping):** `surface` is the canvas, `surface-container-lowest` is the outer bento card (`#F4F5F8`, dark `#171A23`), `surface-container-low` is the inner tile inside a card (`#FFFFFF`, dark `#212533`), `surface-container` is hover.
- **Text:** ink `on-surface` (`#1B1D24`), muted `on-surface-variant` (`#525866`), hairlines `outline-variant` (`#E5E7EB`).
- **Inverse:** near-black `inverse-surface` for the round KPI icon badges.

```yaml
colors:
  light:
    primary: "#6B57D6"
    on-primary: "#FFFFFF"
    primary-container: "#ECE9FC"
    on-primary-container: "#5743C2"
    secondary: "#525866"
    on-secondary: "#FFFFFF"
    secondary-container: "#ECEEF3"
    on-secondary-container: "#3A3F4B"
    tertiary: "#5743C2"
    on-tertiary: "#FFFFFF"
    tertiary-container: "#ECE9FC"
    on-tertiary-container: "#4433A8"
    error: "#BE123C"
    on-error: "#FFFFFF"
    error-container: "#FFE4E6"
    on-error-container: "#881337"
    background: "#FFFFFF"
    on-background: "#1B1D24"
    surface: "#FFFFFF"
    surface-dim: "#ECEEF3"
    surface-bright: "#FFFFFF"
    surface-container-lowest: "#F4F5F8"
    surface-container-low: "#FFFFFF"
    surface-container: "#ECEEF3"
    surface-container-high: "#E5E7EB"
    surface-container-highest: "#DDE0E7"
    on-surface: "#1B1D24"
    surface-variant: "#ECEEF3"
    on-surface-variant: "#525866"
    outline: "#8A90A0"
    outline-variant: "#E5E7EB"
    inverse-surface: "#1B1D24"
    inverse-on-surface: "#F3F4F8"
    inverse-primary: "#8B7AE8"
    warning: "#B45309"
    on-warning: "#FFFFFF"
    warning-container: "#FEF3C7"
    on-warning-container: "#78350F"
    success: "#059669"
    on-success: "#FFFFFF"
    success-container: "#D1FAE5"
    on-success-container: "#065F46"
  dark:
    primary: "#8B7AE8"
    on-primary: "#0E1016"
    primary-container: "#2C2754"
    on-primary-container: "#D4CCFA"
    secondary: "#A3A9B8"
    on-secondary: "#0E1016"
    secondary-container: "#2A2F3F"
    on-secondary-container: "#D3D7E2"
    tertiary: "#A597F2"
    on-tertiary: "#0E1016"
    tertiary-container: "#2C2754"
    on-tertiary-container: "#D4CCFA"
    error: "#FB7185"
    on-error: "#0E1016"
    error-container: "#4C0519"
    on-error-container: "#FFE4E6"
    background: "#0E1016"
    on-background: "#F3F4F8"
    surface: "#0E1016"
    surface-dim: "#0E1016"
    surface-bright: "#212533"
    surface-container-lowest: "#171A23"
    surface-container-low: "#212533"
    surface-container: "#2A2F3F"
    surface-container-high: "#333950"
    surface-container-highest: "#3B4259"
    on-surface: "#F3F4F8"
    surface-variant: "#2A2F3F"
    on-surface-variant: "#A3A9B8"
    outline: "#6B7280"
    outline-variant: "#2A2F3F"
    inverse-surface: "#F3F4F8"
    inverse-on-surface: "#1B1D24"
    inverse-primary: "#6B57D6"
    warning: "#FBBF24"
    on-warning: "#0E1016"
    warning-container: "#451A03"
    on-warning-container: "#FEF3C7"
    success: "#34D399"
    on-success: "#0E1016"
    success-container: "#064E3B"
    on-success-container: "#D1FAE5"
```

## Typography

Typography uses **Plus Jakarta Sans** (400, 500, 600, 700) for all UI and headings, and **JetBrains Mono** (500) for IDs, SHAs, timestamps and counters. Both are self-hosted (`@fontsource`), never loaded from a CDN, because the server CSP is `font-src 'self'`. All numeric figures, timestamps, and durations use `tabular-nums` so live updates never cause horizontal jitter.

```yaml
typography:
  display-lg:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 36px
    fontWeight: 700
    lineHeight: 42px
    letterSpacing: -0.5px
  display-lg-mobile:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 28px
    fontWeight: 700
    lineHeight: 34px
    letterSpacing: -0.25px
  headline-lg:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 26px
    fontWeight: 700
    lineHeight: 32px
    letterSpacing: -0.25px
  headline-md:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 18px
    fontWeight: 600
    lineHeight: 24px
    letterSpacing: -0.15px
  headline-sm:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 15px
    fontWeight: 600
    lineHeight: 20px
    letterSpacing: 0px
  title-lg:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 16px
    fontWeight: 600
    lineHeight: 22px
    letterSpacing: 0px
  title-md:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 14px
    fontWeight: 600
    lineHeight: 20px
    letterSpacing: 0px
  title-sm:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 13px
    fontWeight: 600
    lineHeight: 18px
    letterSpacing: 0px
  body-lg:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 15px
    fontWeight: 400
    lineHeight: 22px
    letterSpacing: 0px
  body-md:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 20px
    letterSpacing: 0px
  body-sm:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 16px
    letterSpacing: 0px
  label-lg:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 18px
    letterSpacing: 0.1px
  label-md:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0.15px
  label-sm:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 11px
    fontWeight: 500
    lineHeight: 14px
    letterSpacing: 0.2px
  mono-md:
    fontFamily: "JetBrains Mono"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 18px
    letterSpacing: 0px
  mono-sm:
    fontFamily: "JetBrains Mono"
    fontSize: 11px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0px
```

## Layout & Spacing

Desktop uses a persistent **Application Shell** with a collapsible left navigation rail (`240px` expanded, `56px` collapsed), a `48px` top context bar, and a fluid multi-panel workspace (such as the 3-panel Command Room: `260px` session list, fluid center conversation stream, and `300px` session context inspector). Mobile uses a dedicated single-column layout with a compact `52px` top bar, swipeable or tabbed panels, and a `60px` bottom navigation bar (`Projects`, `Chat`, `Live Ops`, `Approvals`, `More`).

Spacing follows a strict `4px` base grid (`4px`, `8px`, `12px`, `16px`, `24px`, `32px`), keeping dense operational tables and conversation feeds crisp without crowding.

```yaml
spacing:
  gutter-xs: 4px
  gutter-sm: 8px
  gutter-md: 12px
  gutter-lg: 16px
  gutter-xl: 24px
  section: 32px
  page-margin: 16px
```

## Elevation & Depth

Hierarchy comes from **tonal bento layering**, not shadows or borders: canvas, then soft grey cards, then white inner tiles. Cards carry no border. Hairlines (`outline-variant`) only divide rows inside a card. The active item in a list gets a 2px `primary` ring. Backdrop blur and decorative gradients are avoided.

## Shapes

Soft and rounded. Outer bento cards use `rounded-md` (24px, Tailwind `rounded-3xl` in the reference); inner tiles, inputs and rows use `rounded` (16px, `rounded-2xl`). Buttons, nav items, search inputs, tabs and status badges are `rounded-full` pills. KPI icon badges are 36 to 40px circles in `inverse-surface`.

```yaml
rounded:
  sm: 10px
  DEFAULT: 16px
  md: 24px
  lg: 24px
  xl: 28px
  full: 9999px
```

## Motion & Micro-interaction

Motion is crisp and functional: state transitions on buttons, tabs, and rows settle in `100ms` (`state-change`), while page changes, new messages, drawers and expandable panels enter in `200ms` (`surface-enter`) with a decelerating curve and leave in `150ms` (`surface-exit`). Switching workspace eases the main pane in (the shell stays still, and moving within one workspace, such as to another session, does not animate); buttons and tabs press down slightly (scale 0.97) and primary buttons lift 1px on hover. All of it is CSS, uses only these tokens, and is switched off under `prefers-reduced-motion: reduce`. KPI counters count up once on first render (skipped under `prefers-reduced-motion: reduce`). Nothing loops decoratively; status indicators only pulse when an active execution stream is genuinely receiving events, and `prefers-reduced-motion` disables transitions.

```yaml
motion:
  state-change:
    duration: 100ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 200ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  surface-exit:
    duration: 150ms
    delay: 0ms
    timingFunction: cubic-bezier(0.3, 0, 1, 1)
```

## Voice & Content Strategy

- **Tone:** Direct, factual, and engineering-precise. Never use marketing fluff or speculative completion percentages.
- **Capitalisation:** Sentence case for headings, labels, and menu items; exact proper nouns for projects (`plusINTRANET`), agents (`Claude Orchestrator`, `OpenAI Strategic Advisor`, `GLM Worker 01`, `Codex Independent Reviewer`), and environments (`Staging-EU-01`).
- **Evidence & Truthfulness:** Every operational claim carries an explicit classification (`Verified`, `Agent-reported`, `Estimated`, `Stale`, `Unknown`, `Demo Data`) and timestamp. Never invent metrics or hide disconnected states.
- **Action Labels:** Verb-object phrases (`Approve Write Action`, `Pause AI Writes`, `Switch Runtime`, `Inspect Checkpoint`).
- **Timestamps & Identifiers:** Use ISO-like or tabular 24h timestamps (`09:14:22`) and monospace IDs (`sess-04`, `chk-2026-11-26-04`).

## Components

Component implementations live as individual HTML sticker sheet files in
`components/`. Each file contains the canonical, styled HTML components with
`<!-- COMPONENT: name -->` comment markers. Read each file before use.

- **Badge** → `@components/badge.html` — `badge-numeric`, `badge-dot`
- **Button** → `@components/button.html` — `button-primary`, `button-icon`, `button-with-icon`
- **Card** → `@components/card.html` — `card-elevated`, `card-action`, `card-interactive`, `card-interactive-2`
- **Input Field** → `@components/input-field.html` — `input-field-text`, `input-field-icon`
- **Typography** → `@components/typography.html` — `typography-display`, `typography-body`, `typography-label`
