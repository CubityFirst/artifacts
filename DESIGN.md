---
name: Artifacts
description: A quiet, warm-neutral workspace where the published artifact is the loudest thing on screen.
colors:
  bg: "#f7f5f1"
  surface: "#ffffff"
  surface-2: "#f1eee8"
  sunken: "#ebe7df"
  fg: "#1c1a17"
  fg-2: "#45413b"
  muted: "#6f695f"
  line: "#e3ded5"
  line-strong: "#cfc8bc"
  line-field: "#948c7f"
  accent: "#c2410c"
  accent-soft: "#fdefe6"
  ok: "#166534"
  ok-soft: "#e3f3e8"
  warn: "#854d0e"
  warn-soft: "#fbf1d6"
  danger: "#b91c1c"
  danger-soft: "#fbe5e3"
  focus: "#ea580c"
typography:
  headline:
    fontFamily: "ui-sans-serif, system-ui, sans-serif"
    fontSize: "24px"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "-0.01em"
  title:
    fontFamily: "ui-sans-serif, system-ui, sans-serif"
    fontSize: "18px"
    fontWeight: 700
    lineHeight: 1.5
  section:
    fontFamily: "ui-sans-serif, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 700
    lineHeight: 1.5
  body:
    fontFamily: "ui-sans-serif, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
  help:
    fontFamily: "ui-sans-serif, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "ui-sans-serif, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 600
    lineHeight: 1.5
  code:
    fontFamily: "ui-monospace, Consolas, monospace"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.55
rounded:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  full: "999px"
spacing:
  2xs: "2px"
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
  2xl: "32px"
  3xl: "48px"
  4xl: "64px"
components:
  button:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.fg}"
    rounded: "{rounded.sm}"
    padding: "0 12px"
    height: "36px"
  button-primary:
    backgroundColor: "{colors.fg}"
    textColor: "{colors.bg}"
    rounded: "{rounded.sm}"
    padding: "0 12px"
    height: "36px"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.fg}"
    rounded: "{rounded.sm}"
    padding: "0 12px"
    height: "36px"
  chip-on:
    backgroundColor: "{colors.accent-soft}"
    textColor: "{colors.fg}"
    rounded: "{rounded.full}"
    padding: "0 12px"
    height: "28px"
---

# Design system

The values live in `src/client/styles.css` (light and dark) and are used through CSS variables. This file says what each one is for. `test/styles.test.mjs` fails when spacing, corners or type leave the scale, when contrast drops too low, or when the pages visitors see (`src/server/render.ts`) drift from the dashboard's colours.

## Overview

Two ideas decide most questions:

- **Looks say what things do** (Don Norman, *The Design of Everyday Things*). If it can be pressed, it looks pressable; if it can't, it doesn't. One look has one meaning everywhere.
- **Nobody should have to work it out** (Steve Krug, *Don't Make Me Think*). Use the familiar control, name it plainly, and keep it in the same place on every page.

## Colors

- **Black fill** (`--fg`): the button that does the main thing. At most one per group, and never used to show that something is selected.
- **Accent tint** (`--accent-soft` with an `--accent` border): this is switched on. Filters, sharing options, "Scroll together", selected cards.
- **Neutral fill** (`--surface-2`): you are here. The current page in the sidebar, the version or file being shown.
- **Green, amber, red**: shared or added, needs attention, destructive or removed. Always with a word or icon, never colour alone.

## Typography

The device's own font, so nothing downloads and text looks native. Six sizes:

| Size | Use it for |
| --- | --- |
| `--text-xs` 12 | Badges, counts, column heads and metadata: dates, file sizes, email addresses |
| `--text-sm` 13 | Help and explanations, small buttons, code |
| `--text` 14 | Everything else: names, buttons, fields, table rows |
| `--text-md` 16 | Section titles, the artifact's title in its top bar, the sign-in button |
| `--text-lg` 18 | Titles of dialogs and empty states |
| `--text-xl` 24 | Page titles |

Three weights: **400** to read, **600** for labels, buttons and the name of a thing, **700** for titles. When two sizes seem right, use the smaller step and let weight or `--muted` do the work.

Rendered Markdown (`PROSE_CSS` in `render.ts`) is a document, not interface: its headings and code scale from a 16px body.

## Icons

One hand-drawn set in `src/client/components.tsx`: a 24-unit grid, round ends, no fills. The line is 1.5px on screen at every size.

| Size | Use it for |
| --- | --- |
| 14 | Beside 12 or 13px text: badges, chips, metadata |
| 16 | In buttons and icon buttons, and beside 14px text |
| 20 | Navigation, option cards and dialog warnings |
| 28 | Empty states and thumbnail placeholders |

One picture has one meaning. A web page is a browser window and source code is angle brackets; the swipe handle is a two-way arrow because it can be dragged either way. `Icon` accepts only these four sizes.

## Layout

Every margin, padding and gap is a `--space-*` step. Pick by relationship:

| Step | Use it between or inside |
| --- | --- |
| `2xs` 2, `xs` 4 | Parts of one thing: a title and its subtitle, stacked rows |
| `sm` 8 | An icon and its label, buttons in a group |
| `md` 12 | Inside controls and compact cards |
| `lg` 16 | Inside panels, list rows and tables; between fields |
| `xl` 24 | Inside dialogs; above and below a settings section |
| `2xl` 32 to `4xl` 64 | Page edges and empty states |

Things in a column share one left edge. A row whose hover fill needs room reaches outwards with a negative margin, so its text stays on that edge.

**Control heights:** `--control-sm` 28px, `--control` 36px, `--control-lg` 44px. Buttons, fields and icon buttons in one row use the same one. On touch screens the first two grow to 32px and 40px on their own, so use the variables and never a fixed height.

**Breakpoint:** at 860px and below the sidebar becomes a top bar, tables become cards and side panels fill the screen.

## Elevation & Depth

Borders do the grouping. Shadows are only for things that float: `--shadow-sm` on buttons and cards, `--shadow` on what sits over an artifact, `--shadow-lg` on panels, dialogs and toasts.

## Shapes

**Borders** are 1px, and the colour says what you can do:

| Border | Meaning |
| --- | --- |
| `--line` | Groups or separates. Nothing to press. |
| `--line-strong` | Can be clicked: buttons, chips, option cards. |
| `--line-field` | Can be filled in or chosen from: text boxes, lists, search. 3:1 contrast. |

**Corners:** `xs` for marks inside a control, `sm` for controls, `md` (`--radius`) for cards and panels, `lg` for dialogs and full-page cards, `full` for chips, badges and round marks.

## Components

- **Destructive actions** are outlined with red text (`.btn-danger-ghost`). Solid red (`.btn-danger`) appears only in the confirmation dialog, on the button that does it.
- **Nothing to do right now** (`.btn-quiet`, such as "Sharing is up to date") has no border, so it reads as a status.
- **Tabs** are underlined and switch what the page shows. **Chips** are pills and filter or toggle. On a phone, a tab list too long for one row wraps as chips (`.tabs-wrap`).
- **Empty states** use a plain border. A dashed one means "drop files here", which the dashboard doesn't support.
- **Icon-only buttons** always have an `aria-label` and a `title`.

## Do's and Don'ts

- Do let long rows of filters wrap on wide screens, so nothing is hidden past an edge.
- Do give the page or artifact name a row of its own on a phone before shortening it.
- Don't mark a row with a coloured bar down its side; use the neutral fill.
- Don't add a one-off size. If no step fits, the grouping is probably wrong.
