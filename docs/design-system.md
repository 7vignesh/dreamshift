# Design system

How Dreamshift keeps one look on the web, the desktop app and the phone apps, and how to build new UI that fits in
by itself. The rules for what a screen looks like are in [ui.md](ui.md); this page is about where the parts are and
what checks them.

## Where things are

| What | Where |
| --- | --- |
| Tokens: colors (light and dark), type scale, radii, spacing, layers (z-index), motion, focus ring | `design/tokens.json`, the one source |
| The tokens as CSS variables | `web/tokens.css`, generated: `node scripts/tokens.mjs` (never edit it by hand) |
| shadcn components (Radix + Tailwind v4 on our tokens) | `web/components/ui/`: button, badge, toggle, toggle-group, tabs, switch, checkbox, radio-group, select, dropdown-menu, context-menu, popover, dialog, tooltip, input, textarea, label, separator, collapsible, card; `cn()` in `web/lib/utils.ts` |
| Tailwind's theme | `web/tailwind.css`: shadcn's colour names and Tailwind's type, radius and shadow steps point at the tokens; layers below the app's own CSS, so a page's rule still wins; only the parts are scanned (`@source`) |
| Shared React parts (the app's props over the shadcn components) | `web/ui.tsx`: `Button`, `IconButton` (sizes xs, sm, md; `glass` over photos and videos), `CloseX` (the × that closes or removes), `Badge` (status labels: tones neutral, outline, ok, bad, warn, now; `sm`), `Dot` (status dots: ok, wait, bad, info, warn, prio, muted, accent; `pulse`), `Progress` (a bar from 0 to 100: tones neutral, muted, accent, ok, info, warn, bad; sizes xs, sm, md; `moving`, `meter`), `Empty` (empty and loading states: md, `sm`, `center`, `boxed`, `page` with icon, title and actions), `Chip` (a round toggle or small action in a row of choices: `on`, `tab`, `sm`, `square`), `Segmented` (one pick out of a few, or `tabs` over one view; `count` per option), `Card` (a surface for content, or with `onClick` a whole card that is a choice: `sm`, `selected`), `Menu` + `MenuSep` (a popover of plain buttons: ⋯ menus, sort, context menus; `up`, `.menu-label` for a heading, `danger` items, a `<Kbd hint>` at the right; placement stays with the caller), `Notice` (tones neutral, info, warn, danger; `inline` for an error under a field), `Kbd` (inside a control use `hint` and put `aria-keyshortcuts` on the control, or use `Button kbd`), `SidebarRow` (full-width navigation and section-head rows in the sidebar, with aligned 16 px icons, trailing counts, optional hover actions and `sm` / `open` for folded drawers), `Switch`, `Icon`, `Spinner`, `Select`, `InfoTip`, `Dialog`, `CloseButton` |
| Their class names (tested) | `web/ui/classes.ts` |
| Icons | `web/icons.tsx`, used by name: `<Icon name="archive" />` |
| The app's own CSS | `web/styles.css` (base rules), one file per feature in `web/css/`; the old part classes (`.btn`, `.chip-btn`, `.badge`, `.seg`) sit in `@layer components` for the hook classes pages still restyle |
| Every token and part in all its states | the gallery in the app: `#/design`, G D, ⌘K "Design system" |
| iPhone and Android | `ios/Dreamshift/Theme.swift`, `android/…/ui/Theme.kt`: their values must match `design/tokens.json`. Both have the web's `Notice`, `Chip`, `Dot` and `Progress` with the same tones and sizes (Swift: `Notice`, `Chip`, `Dot`, `PartProgress`; Kotlin: `Notice`, `Chip`, `Dot`, `Progress`); `web/ui/parts.cases.json` is their spec, checked by `web/ui/parts.test.ts` (the CSS), `PartsTests` (iOS) and `PartsTest` (Android) |

## Building new UI

1. Look at the gallery (`#/design`) first. Use a shared part when there is one: `<Button variant="ghost" kbd="esc">`,
   not a `<button className="btn ghost">` with its own styles. An icon-only button is `<IconButton label="…">`, so it
   always has a name for screen readers.
   Use small icon-only buttons for recurring actions in rows, cards and toolbars, including run now, pause,
   resume, stop and settings. Give each control a localized accessible name and a tooltip describing what it
   does in its current state. Distinguish the scope of similar actions, such as pausing checks and pausing
   optimization. Keep keyboard focus visible and the touch target easy to hit. Spell out commitments and
   destructive consequences in the confirmation step. Keep command names searchable in the command palette.
2. Style with tokens only: `var(--ink-muted)`, `var(--fs-sm)`, `var(--radius-sm)`, `var(--space-3)`,
   `var(--z-float)`. No hex or rgb colors, no pixel font sizes or radii, no z-index of 10 or more as a number.
   Layers: everything that opens over the app (popover, menu, select, dialog and its scrim, the ⓘ card, the lightbox)
   is on the one layer `--z-float`, in a portal on `<body>`, so whatever opened last is on top, also when it opens
   from inside another one. Only the app's own screens and bars sit below it (`--z-sticky` … `--z-top` or a small
   number), only toasts (`--z-toast`) and the hover pill (`--z-tooltip`, never clickable) above it. No layer per kind:
   a lower kind opened from a higher one went under it. `web/layers.test.ts` checks it.
3. New CSS goes into a file of its own in `web/css/` (loaded by itself, `web/featurestyles.ts`), not at the end of
   `web/styles.css`.
4. A value that is not a token yet: add it to `design/tokens.json`, run `node scripts/tokens.mjs`, and use the
   variable. A phone app that needs another value names why in the token's `mobile` entry.
5. A new shared part is a shadcn component: copy shadcn's source into `web/components/ui/` (Radix from the
   `radix-ui` package, classes on our theme names: `bg-primary`, `text-ink-muted`, `rounded-sm`, `h-control`), wrap
   it in `web/ui/parts.tsx` when the app needs its own props (classes in `web/ui/classes.ts`, with a test), and add it
   to the gallery (`web/DesignGallery.tsx`). A part the phones draw too: its tones, sizes and colour tokens go into
   `web/ui/parts.cases.json`, and Theme.swift and Theme.kt get it under the same name. Add its class to the lint's `part-class` rule (`scripts/design-lint.mjs`), so new code
   uses the component instead of the class.
6. Status dots and loading marks follow the state, never a brand colour: ink (black in light, white in dark) while
   something loads or connects, `live` green only once it is really live or connected, `danger` red on an error. A
   green dot while it still connects would say "all fine" too early. This holds outside the web too: the desktop
   app's own pages (`electron/connect.cjs`, `install.cjs`, `setuppage.cjs`, `createpage.cjs`, their `:root` copies
   the tokens), the window's colour before its page draws (`windowBackground` in `electron/window.cjs`), the disk
   image's background and the Windows install animation. Claude's orange belongs only to Claude's own logo.
7. Sub texts: a small grey second line under a label only when the person needs it to decide or act; otherwise a
   badge, the value, or an ⓘ tip. A row says what it is in its label and shows its state as a badge or its value; an
   explanation that is nice to know goes behind an ⓘ (`InfoTip`). Example: Settings › AI cost (rows with a name, one
   badge, a cost and a share bar, no second line).
8. Something that truly cannot follow a rule (a brand color of another product, a canvas drawing): put
   `design-lint: allow <reason>` on that line.

## The checks

All three ratchet: a baseline file holds today's counts per file (or page), and a count may only go down. A new
problem fails; a fixed one asks you to lower the baseline (`--update`), so it cannot come back.

| Check | Command | Baseline | Runs in |
| --- | --- | --- | --- |
| Tokens: web, iOS and Android match `design/tokens.json` | `node scripts/tokens.mjs --check` | none (must match) | CI, `pnpm design:check` |
| Design lint: raw colors, sizes, radii, z-index, inline styles, raw buttons and dialogs, unknown tokens (web, Swift, Kotlin); one-off parts: buttons with their own class, hand-written part classes, `all: unset`, selectors defined twice, new rules in `web/styles.css` | `node scripts/design-lint.mjs` | `design/lint-baseline.json` | CI, `pnpm design:check` |
| Design audit: every main page and the main dialogs in headless Chrome, desktop, 760 px and phone width, light and dark: axe-core (WCAG 2.2 AA), colors, sizes and radii on screen that are no token, sideways overflow, page errors | `pnpm build && pnpm design:audit` | `design/audit-baseline.json` | workflow "Design audit" after merges that touch the web UI |
| Screenshots: each page compared with master's newest ones | `pnpm design:audit --shots <dir> --compare <old dir>` | none (for the reviewer) | the same workflow: changed screens in the job summary, images in the artifact |

`--list` on the lint and the audit prints every finding with its place. Details: [ui.md](ui.md), "Design lint" and
"Design audit".

## Open points

- The phone apps use the web's zinc colors. Their page background is the web's `--sidebar` tone, so white cards
  stand off it. The named differences (each with its reason in `design/tokens.json`, `mobile`): the amber of priority
  chats (`prio`, `prio-soft`), darker on the phones, because there the ⚡ and the time left are small text; `live`,
  the phones' green for a running chat; `action`, ink on the phones (no blue accent there).
- On the phones the status dots, usage bars, error notes and loading states use the parts (loading:
  `ios/Dreamshift/Loading.swift`, `android/…/ui/Loading.kt`, docs/ui.md "Loading and motion"). Still drawn by hand on
  purpose: the animated dots of a working row, the voice recorder's light and player bar, and colour swatches of
  people, groups and labels (their colour is data, not a tone).
- What is left in the baselines is the backlog: fix it file by file and lower the baseline in the same PR.
