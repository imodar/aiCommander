---
name: "AI Command Center Design System"
description: "Enterprise engineering operations design system for multi-project, multi-agent orchestration across desktop and mobile."
---

## Overview

**AI Command Center** is a persistent engineering operations environment built for project owners supervising collaborating AI agents, runtimes, servers, and repositories. The interface balances the conversational clarity of modern AI workspaces with the information density, precision, and structural discipline of Linear, VS Code, GitHub, and distributed tracing consoles.

The visual language is **calm, precise, and trustworthy**. Neutral surfaces and hairline tonal separation keep focus on live conversations, execution evidence, and approval gates. Both **Light** and **Dark** modes are first-class, alongside **English (LTR)** and **Arabic (RTL)** layouts across desktop, tablet, and mobile viewports.

## Colors

The palette pairs a high-authority **Cobalt Blue** primary for interactive focus and active state, **Slate** neutral surfaces for dense multi-panel layouts, and a **Deep Teal** tertiary accent for agent-to-agent handoffs and runtime telemetry. Semantic **Success**, **Warning**, and **Error** roles are reserved strictly for operational states, approvals, and evidence classifications—never for decoration.

- **Primary:** Interactive actions, active navigation states, and owner focus.
- **Secondary:** Supporting controls, metadata chips, and muted chrome.
- **Tertiary:** Agent-to-agent coordination, runtime links, and trace markers.
- **Surfaces:** Tiered neutral containers (`surface-container-lowest` through `surface-container-highest`) separate panels without heavy drop shadows.

```yaml
colors:
  light:
    primary: "#0037B0"
    on-primary: "#FFFFFF"
    primary-container: "#1D4ED8"
    on-primary-container: "#CAD3FF"
    secondary: "#515F74"
    on-secondary: "#FFFFFF"
    secondary-container: "#D5E3FC"
    on-secondary-container: "#57657A"
    tertiary: "#004E48"
    on-tertiary: "#FFFFFF"
    tertiary-container: "#006861"
    on-tertiary-container: "#8FE4DA"
    error: "#BF0715"
    on-error: "#FFFFFF"
    error-container: "#FFDAD6"
    on-error-container: "#93000B"
    background: "#F8F9FF"
    on-background: "#0B1C30"
    surface: "#F8F9FF"
    surface-dim: "#CBDBF5"
    surface-bright: "#F8F9FF"
    surface-container-lowest: "#FFFFFF"
    surface-container-low: "#EFF4FF"
    surface-container: "#E5EEFF"
    surface-container-high: "#DCE9FF"
    surface-container-highest: "#D3E4FE"
    on-surface: "#0B1C30"
    surface-variant: "#E0E1F4"
    on-surface-variant: "#434655"
    outline: "#747686"
    outline-variant: "#C4C5D7"
    inverse-surface: "#213145"
    inverse-on-surface: "#EAF1FF"
    inverse-primary: "#B7C4FF"
    warning: "#904D00"
    on-warning: "#FFFFFF"
    warning-container: "#FFDCC3"
    on-warning-container: "#2F1500"
    success: "#006D30"
    on-success: "#FFFFFF"
    success-container: "#95F8A7"
    on-success-container: "#00210A"
  dark:
    primary: "#B7C4FF"
    on-primary: "#002682"
    primary-container: "#1D4ED8"
    on-primary-container: "#CAD3FF"
    secondary: "#B9C7DF"
    on-secondary: "#233144"
    secondary-container: "#3C4A5E"
    on-secondary-container: "#ABB9D1"
    tertiary: "#80D5CB"
    on-tertiary: "#003733"
    tertiary-container: "#006861"
    on-tertiary-container: "#8FE4DA"
    error: "#FFB4AB"
    on-error: "#690005"
    error-container: "#93000B"
    on-error-container: "#FFDAD6"
    background: "#031427"
    on-background: "#D3E4FE"
    surface: "#031427"
    surface-dim: "#031427"
    surface-bright: "#2A3A4F"
    surface-container-lowest: "#000F21"
    surface-container-low: "#0B1C30"
    surface-container: "#102034"
    surface-container-high: "#1B2B3F"
    surface-container-highest: "#26364A"
    on-surface: "#D3E4FE"
    surface-variant: "#434655"
    on-surface-variant: "#C4C5D7"
    outline: "#8E90A0"
    outline-variant: "#434655"
    inverse-surface: "#D3E4FE"
    inverse-on-surface: "#213145"
    inverse-primary: "#2151DA"
    warning: "#FFB77D"
    on-warning: "#4D2600"
    warning-container: "#6E3900"
    on-warning-container: "#FFDCC3"
    success: "#79DB8D"
    on-success: "#003916"
    success-container: "#005323"
    on-success-container: "#95F8A7"
```

## Typography

Typography pairs **Red Hat Display** for crisp geometric headings, **Commissioner** for high-legibility operational prose and UI labels, and **Source Code Pro** for commit SHAs, session IDs, tool calls, timestamps, and tabular telemetry. All numeric figures, timestamps, and durations use `tabular-nums` so live updates never cause horizontal jitter.

```yaml
typography:
  display-lg:
    fontFamily: "Red Hat Display"
    fontSize: 36px
    fontWeight: 700
    lineHeight: 42px
    letterSpacing: -0.5px
  display-lg-mobile:
    fontFamily: "Red Hat Display"
    fontSize: 28px
    fontWeight: 700
    lineHeight: 34px
    letterSpacing: -0.25px
  headline-lg:
    fontFamily: "Red Hat Display"
    fontSize: 24px
    fontWeight: 600
    lineHeight: 30px
    letterSpacing: -0.25px
  headline-md:
    fontFamily: "Red Hat Display"
    fontSize: 18px
    fontWeight: 600
    lineHeight: 24px
    letterSpacing: -0.15px
  headline-sm:
    fontFamily: "Red Hat Display"
    fontSize: 15px
    fontWeight: 600
    lineHeight: 20px
    letterSpacing: 0px
  title-lg:
    fontFamily: "Commissioner"
    fontSize: 16px
    fontWeight: 600
    lineHeight: 22px
    letterSpacing: 0px
  title-md:
    fontFamily: "Commissioner"
    fontSize: 14px
    fontWeight: 600
    lineHeight: 20px
    letterSpacing: 0px
  title-sm:
    fontFamily: "Commissioner"
    fontSize: 13px
    fontWeight: 600
    lineHeight: 18px
    letterSpacing: 0px
  body-lg:
    fontFamily: "Commissioner"
    fontSize: 15px
    fontWeight: 400
    lineHeight: 22px
    letterSpacing: 0px
  body-md:
    fontFamily: "Commissioner"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 20px
    letterSpacing: 0px
  body-sm:
    fontFamily: "Commissioner"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 16px
    letterSpacing: 0px
  label-lg:
    fontFamily: "Commissioner"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 18px
    letterSpacing: 0.1px
  label-md:
    fontFamily: "Commissioner"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0.15px
  label-sm:
    fontFamily: "Commissioner"
    fontSize: 11px
    fontWeight: 500
    lineHeight: 14px
    letterSpacing: 0.2px
  mono-md:
    fontFamily: "Source Code Pro"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 18px
    letterSpacing: 0px
  mono-sm:
    fontFamily: "Source Code Pro"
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

Hierarchy relies on **tonal surface layering** and **1px hairline borders** (`outline-variant`) rather than drop shadows. Base workspace backgrounds sit on `surface`, primary conversation and detail panes sit on `surface-container-lowest`, and sidebars, inspectors, and grouped cards step to `surface-container-low` and `surface-container`. Modals and floating command palettes use a subtle ambient shadow paired with a crisp `1px` border. Backdrop blur and decorative gradients are avoided.

## Shapes

Corner radii are restrained and architectural. Interactive controls, badges, and message cards use compact radii (`4px` to `8px`) so dense panels align cleanly. Pills (`9999px`) are reserved for status dots and compact filter chips.

```yaml
rounded:
  sm: 4px
  DEFAULT: 6px
  md: 8px
  lg: 12px
  xl: 16px
  full: 9999px
```

## Motion & Micro-interaction

Motion is crisp and functional: state transitions on buttons, tabs, and rows settle in `100ms`, while drawers and expandable tool-call panels open in `200ms` with a decelerating curve. Nothing loops decoratively; status indicators only pulse when an active execution stream is genuinely receiving events, and `prefers-reduced-motion` disables transitions.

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
