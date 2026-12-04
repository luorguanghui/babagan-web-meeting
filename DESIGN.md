# Babagan Web & Client Design System

## 1. Direction & Aesthetic Identity

**Direction:** Bauhaus Porcelain & Print Cobalt (Light-Only Architectural Utility)

Babagan is a real-time screen sharing, meeting, and personal Windows remote-control tool. Its visual language behaves like a precision desktop instrument rather than a marketing site or a dark gaming overlay:

- **Light porcelain ground (`#F4F5F8`) + pure ceramic surfaces (`#FFFFFF`)** separated by disciplined `1px` structural hairlines (`#DFE3EB`), never blurred glassmorphism or heavy drop shadows.
- **Strict accent restraint (< 5% of viewport):** Print Cobalt (`#1B4ED8`) reserved exclusively for primary CTAs, active navigation/selection states, and keyboard focus rings. Zero purple/indigo gradients, zero neon glows, zero competing multi-page color palettes.
- **Stage-first layout geometry:** Remote desktop and shared screen frames receive maximum unobstructed viewport area. Control bars are slim and anchored outside the media frame—**no permanently visible floating pill overlay** covers the video on desktop or mobile.
- **Authentic product controls only:** Every visible control maps to a real Babagan workflow (open meetings, invitation join, personal device remote control with default-off `优先服务器中继` / `Prefer server relay`, audio/share settings, and live WebRTC/MoQ diagnostics).

---

## 2. Color Tokens & Verified Contrast Pairs

All color values are defined once in `:root` inside `apps/web/src/styles.css`. Page stylesheets inherit these tokens and never redeclare competing palettes.

### Surface & Border Roles

| Token | Value | Role |
| :--- | :--- | :--- |
| `--canvas` | `#F4F5F8` | Application ground / porcelain mist |
| `--surface` | `#FFFFFF` | Primary cards, top bar, sidebars, dialogs, inputs |
| `--surface-subtle` | `#F8F9FB` | Recessed segmented tracks, secondary surfaces, table headers |
| `--surface-hover` | `#EEF1F6` | Hover state for subtle / ghost controls |
| `--border` | `#DFE3EB` | Structural `1px` hairlines between surfaces |
| `--border-strong` | `#8B95A5` | Interactive control borders (inputs, selects, checkboxes, switches) — **3.06:1** on `#FFFFFF` (WCAG 1.4.11 AA) |
| `--stage-frame` | `#0F141E` | Neutral minimal letterbox bed strictly behind active `<video>` frames |

### Typography & Ink Roles

| Token | Value | Contrast on `--surface` (`#FFF`) | Contrast on `--canvas` (`#F4F5F8`) |
| :--- | :--- | :---: | :---: |
| `--text` | `#111827` | **17.7:1** (AAA) | **16.2:1** (AAA) |
| `--text-secondary` | `#374151` | **10.3:1** (AAA) | **9.4:1** (AAA) |
| `--muted` | `#555E6D` | **6.5:1** (AA+) | **5.9:1** (AA+) |

### Accent & Semantic Signal Roles

| Token | Value | Companion Surface / Ink | Contrast |
| :--- | :--- | :--- | :---: |
| `--accent` | `#1B4ED8` | `--on-accent: #FFFFFF` | **7.0:1** (AAA) |
| `--accent-hover` | `#1640B3` | `--on-accent: #FFFFFF` | **8.9:1** (AAA) |
| `--accent-soft` | `#EEF3FF` | `--accent: #1B4ED8` / `--accent-border: #B8CCFC` | **6.2:1** (AA+) |
| `--ok` | `#15803D` | `--ok-soft: #ECFDF3` / `--ok-border: #B7E4C7` | **5.1:1** (AA) |
| `--warn` | `#B45309` | `--warn-soft: #FEF3C7` / `--warn-border: #F5D08A` | **5.0:1** (AA) |
| `--danger` | `#C92A2A` | `--danger-soft: #FEF2F2` / `--danger-border: #F5C2C2` | **5.7:1** (AA) |
| `--danger-hover` | `#A61E1E` | `--on-accent: #FFFFFF` | **7.7:1** (AAA) |

---

## 3. Typography & Tabular Numerals

- **UI sans:** `'Segoe UI Variable Text', 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', system-ui, -apple-system, sans-serif`
- **Display headings:** `'Segoe UI Variable Display', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', system-ui, sans-serif` (`letter-spacing: -0.02em`)
- **Monospace / Telemetry:** `'Cascadia Mono', 'JetBrains Mono', ui-monospace, 'SFMono-Regular', Consolas, monospace`
- **Tabular numerals:** `font-variant-numeric: tabular-nums` is enforced on meeting durations, device/room short codes, participant counts, bitrates, FPS, RTT, jitter, and resolution readouts.

### Type Scale

| Role | Size | Weight | Line Height |
| :--- | :--- | :--- | :--- |
| Page Title (`h1`) | `24px` (`1.5rem`) | `650` | `1.25` |
| Section Heading (`h2`) | `16px` (`1rem`) | `650` | `1.35` |
| Card / Control Title (`h3`) | `14.5px` (`0.90625rem`) | `600` | `1.4` |
| Body / Input | `14px` (`0.875rem`) | `400` | `1.5` |
| Compact Meta / Badge | `12px` (`0.75rem`) | `550` | `1.3` |

---

## 4. Layout Geometry, Spacing & Radii

### Closed Spacing Scale
`4px` · `8px` · `12px` · `16px` · `20px` · `24px` · `32px`

### Closed Radius Set (4 Values Only)
- `--r-sm: 6px` — buttons, inputs, selects, tags, segmented active item
- `--r-md: 8px` — cards, workspace panels, segmented track, stage frame
- `--r-lg: 10px` — drawers, popovers, modal task surfaces
- `--r-pill: 999px` — status badges, toggle switches, live dots

### Elevation (Hairline-First, 3 Controlled Stops)
- `--shadow-sm: 0 1px 2px rgba(17, 24, 39, 0.05)` — elevated sliding active segment pill
- `--shadow-card` / `--shadow-lift` — crisp subtle ceramic rest depth and tactile hover elevation on device/workspace cards
- `--shadow-md: 0 12px 30px rgba(17, 24, 39, 0.10)` — popovers, UU side sheet, and floating stage drawers only

### Chrome Heights & Layout Stability
- Root viewport reserves `html { scrollbar-gutter: stable; overflow-x: clip; }` so switching between short and tall routes never triggers a 17px OS scrollbar horizontal jump.
- Application top bar (`AppShell`): `52px` (desktop) using a symmetric `minmax(0, 1fr) auto minmax(0, 1fr)` grid so the centered segmented navigation control stays pixel-locked across every route even when contextual right-side controls mount/unmount; wraps cleanly on mobile (`≤ 760px`).
- Meeting room top bar (`MeetingTopBar`): `52px` (desktop), `48px` (compact/mobile).
- Meeting control dock (`MeetingControls`): `60px` anchored bottom bar (desktop), safe-area-aware compact dock on mobile—never overlaid across the shared screen.

---

## 5. Motion, Interaction & Accessibility

- **Duration tokens:** `--motion-press: 80ms`, `--motion-quick: 150ms`, `--motion-enter: 200ms`, `--motion-exit: 150ms`, `--motion-release: 360ms`, `--motion-spring-duration: 460ms`.
- **Physics-based nonlinear easing:** `--ease-spring` uses a critically underdamped CSS `linear(...)` spring curve inside `@supports (transition-timing-function: linear(0, 1))` (with `cubic-bezier(0.22, 1, 0.36, 1)` fallback). Used for:
  - Sliding ceramic active indicator (`.app-nav-indicator`) gliding across `我的设备` / `工作台` / `创建会议` via GPU `translate3d(var(--nav-pill-x), 0, 0)`.
  - Reusable `.segmented-switch-indicator` on Account Login/Register switcher and Mobile `触控板 | 指哪点哪` control-mode switcher.
  - Tactile toggle thumb spring (`优先服务器中继`) and subtle ceramic card hover lift (`translate3d(0, -2px, 0)` + `↗` directional nudge).
- **Explicit transitions only:** Every `transition` declares exact properties (`background-color`, `border-color`, `color`, `transform`, `opacity`, `box-shadow`, `width`); `transition: all` is banned.
- **Focus visibility:** `:focus-visible` renders `2px solid var(--accent)` with `outline-offset: 2px`.
- **Touch targets:** Interactive controls maintain `min-block-size: 36px` on desktop (`min-block-size: 44px` on `pointer: coarse` and mobile breakpoints).
- **Reduced motion & High contrast:** `@media (prefers-reduced-motion: reduce)` preserves color/opacity feedback while disabling spatial transform/slide/spring motion; `@media (forced-colors: active)` switches focus rings and active states to system `Highlight` / `CanvasText` tokens.

---

## 6. Android Client & UU-Style Mobile Remote Control

- **Native Android Shell Theme (`apps/android`):** Status bar, navigation bar, splash window, and WebView backdrop use Proposal C Porcelain (`#F4F5F8`) with Print Cobalt (`#1B4ED8`) accent and dark system icons, while `WindowViewportInsets` dynamically shrinks viewport height above the Android soft keyboard.
- **Windowed Mobile Remote Control:**
  - Crisp 16:9 remote desktop frame on top; anchored porcelain control deck directly below (zero overlapping banner).
  - Nonlinear sliding `触控板 | 指哪点哪` mode toggle.
  - UU-style micro-dot Touchpad Deck (`滑动移光标 · 轻点左键 · 长按拖拽`) paired with dedicated physical-style `左键` / `右键` hold-capable mouse buttons underneath.
  - Click ripple feedback on virtual touch cursor (`[data-clicking="true"]`).
  - UU-style 2-tier Keyboard & IME Accessory Dispatcher: horizontally scrollable quick-keycap strip (`Esc`, `Tab`, `退格`, `回车`, `删除`, arrows, `Win`, `Alt+Tab`, `Ctrl+A/C/V/Z` using `onPointerDown` focus preservation so Android IME stays open) + compact single-row IME input with Cobalt `发送` button. Automatically highlights the `键盘` button with a `可输入` badge whenever the remote PC reports `IDC_IBEAM` (`cursor === 'text'`).
- **Fullscreen Mobile Remote Control:**
  - Unobstructed edge-to-edge desktop canvas (`100dvw × 100dvh`) with **zero wide permanent floating bar**.
  - Compact `42×42px` UU-style edge-docked collapsible handle on the right edge (plus optional contextual IME shortcut pill when `IDC_IBEAM` is active) that expands with `--ease-spring` into a 2-column Porcelain Quick-Control Sheet (`.remote-control-tool-panel`).
  - Opening the keyboard docks the UU IME bar cleanly along the bottom viewport edge (`.remote-control-ime-dock`), floating directly above the native Android IME.
