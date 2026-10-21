---
name: SkyPath Airlines
description: Clear, reassuring flight booking with identity-secured confirmation.
colors:
  navy: "#1B3A6B"
  navy-dark: "#122850"
  sky: "#3B82F6"
  sky-light: "#EFF6FF"
  green: "#16A34A"
  green-bg: "#DCFCE7"
  amber: "#B45309"
  amber-bg: "#FEF3C7"
  red: "#DC2626"
  red-bg: "#FEE2E2"
  gray-50: "#F9FAFB"
  gray-100: "#F3F4F6"
  gray-200: "#E5E7EB"
  gray-400: "#9CA3AF"
  gray-600: "#4B5563"
  gray-800: "#1F2937"
  white: "#FFFFFF"
typography:
  display:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
    fontSize: "clamp(2.4rem, 5vw, 3.6rem)"
    fontWeight: 800
    lineHeight: 1.1
    letterSpacing: "-0.03em"
  headline:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
    fontSize: "1.9rem"
    fontWeight: 800
    lineHeight: 1.2
  title:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
    fontSize: "1.35rem"
    fontWeight: 700
    lineHeight: 1.3
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
    fontSize: "0.95rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
    fontSize: "0.8rem"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "0.05em"
rounded:
  sm: "8px"
  md: "10px"
  pill: "20px"
spacing:
  xs: "6px"
  sm: "14px"
  md: "24px"
  lg: "36px"
  xl: "64px"
components:
  button-primary:
    backgroundColor: "{colors.sky}"
    textColor: "{colors.white}"
    rounded: "{rounded.md}"
    padding: "9px 22px"
  button-primary-lg:
    backgroundColor: "{colors.sky}"
    textColor: "{colors.white}"
    rounded: "{rounded.md}"
    padding: "13px 32px"
  button-success:
    backgroundColor: "{colors.green}"
    textColor: "{colors.white}"
    rounded: "{rounded.md}"
    padding: "9px 22px"
  button-outline:
    backgroundColor: "transparent"
    textColor: "{colors.gray-600}"
    rounded: "{rounded.md}"
    padding: "9px 22px"
  button-hero:
    backgroundColor: "{colors.white}"
    textColor: "{colors.navy}"
    rounded: "{rounded.md}"
    padding: "14px 34px"
  input-field:
    backgroundColor: "{colors.white}"
    textColor: "{colors.gray-800}"
    rounded: "{rounded.sm}"
    height: "46px"
    padding: "0 14px"
  card:
    backgroundColor: "{colors.white}"
    textColor: "{colors.gray-800}"
    rounded: "{rounded.md}"
    padding: "28px 32px"
---

# Design System: SkyPath Airlines

## Overview

**Creative North Star: "Clear Skies, Clear Steps"**

SkyPath's current visual system is crisp and reassuring: a cool blue airline identity paired with generous white space, readable system typography, and plainly signposted actions. It feels designed to help a traveler move confidently through a practical task, not to compete with the booking itself. Deep navy establishes trust and orientation; clear-sky blue draws the eye to actions; pale surfaces keep the experience light and legible.

The system uses layered, lifted surfaces to make grouping obvious. White cards rest on a soft gray canvas with restrained shadows, while borders and tonal backgrounds reinforce structure. Security is communicated through clarity and familiar status colors rather than alarmist decoration. Controls are confident and clear: solid buttons, visible labels, strong focus states, and enough padding for comfortable interaction.

**Key Characteristics:**
- Cool, dependable airline palette with navy as the anchor
- Clear hierarchy and system-native typography
- Lifted white cards over pale gray surfaces
- Practical status colors for secure, warning, and error states
- Action-forward controls with explicit labels

## Colors

The palette is **Runway Navy + Clear-Sky Blue**: deep navy carries trust and navigation, blue marks action, and quiet neutrals preserve focus. Green, amber, and red are reserved for semantic status.

### Primary
- **Runway Navy** (`#1B3A6B`): Primary navigation, headings, prices, and trust-bearing brand surfaces.
- **Clear-Sky Blue** (`#3B82F6`): Primary actions, interactive emphasis, focus borders, and active affordances.
- **Deep Runway Navy** (`#122850`): Footer and deepest brand surfaces where stronger contrast is needed.

### Secondary
- **Secure Green** (`#16A34A`): Approved actions, nonstop badges, and confirmed booking states.
- **Caution Amber** (`#B45309`): One-stop badges and other attention-needed but non-blocking states.
- **Signal Red** (`#DC2626`): Errors, low-seat urgency, and destructive or denied outcomes.

### Neutral
- **Cloud White** (`#FFFFFF`): Card and control surfaces.
- **Mist** (`#F9FAFB`): Page canvas and quiet content panels.
- **Pale Gray** (`#F3F4F6`): Secondary surface layering.
- **Divider Gray** (`#E5E7EB`): Borders and separators.
- **Muted Gray** (`#9CA3AF`): Supporting metadata and secondary labels.
- **Slate Gray** (`#4B5563`): Body copy, form labels, and supporting descriptions.
- **Charcoal** (`#1F2937`): Primary readable text.

**The Signal-Sparingly Rule.** Semantic green, amber, and red communicate state; they do not become decorative accents or competing brand colors.

## Typography

**Display Font:** System sans stack (`-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif`)
**Body Font:** The same system sans stack for continuity and fast rendering.

**Character:** Direct, familiar, and highly legible. Weight and size establish hierarchy more than ornamental type treatment, keeping the booking task calm and scannable.

### Hierarchy
- **Display** (800, `clamp(2.4rem, 5vw, 3.6rem)`, 1.1): Landing-page hero headline; bold and compact with tight tracking.
- **Headline** (800, `1.9rem`, 1.2): Confirmation and high-emphasis page messages.
- **Title** (700, `1.35rem`, 1.3): Section headings such as Search Flights and Available Flights.
- **Body** (400, `0.95rem`, 1.5): Supporting copy and form values; keep paragraphs comfortably readable.
- **Label** (600, `0.8rem`, 1.2, `0.05em`): Form labels and compact metadata; uppercase treatment is reserved for small labels.

**The Familiar Stack Rule.** Use the system sans stack throughout; do not introduce a decorative face that would make a practical booking flow feel editorial or ornamental.

## Layout

The system uses a centered content frame with a maximum width of `1080px` and `24px` horizontal padding. The default rhythm moves in compact steps (`6px`, `14px`, `24px`) and opens out for sections (`36px`, `64px`). The landing page is a full-width sequence of hero, feature grid, CTA band, and footer; the authenticated flow uses a full-width search band followed by vertically stacked results, review, and confirmation states.

Desktop flight results are horizontal, with airline identity, route, and price/action columns aligned in one scan. At `700px` and below, each flight card becomes a vertical stack, the price row becomes a flexible action row, and form groups expand to the available width. CTA content also stacks on smaller screens. Preserve the order of information when adapting; only change the geometry.

## Elevation & Depth

SkyPath is layered and lifted. White cards sit above the `#F9FAFB` canvas; borders provide crisp containment and shadows provide modest separation. Shadows are ambient rather than dramatic, used to distinguish surfaces and reward hover or emphasis without making the interface feel floaty.

### Shadow Vocabulary
- **Ambient low** (`0 1px 3px rgba(0,0,0,.10), 0 1px 2px rgba(0,0,0,.06)`): Resting cards and flight results.
- **Raised medium** (`0 4px 12px rgba(0,0,0,.10), 0 2px 4px rgba(0,0,0,.06)`): Sticky navigation and hover emphasis.
- **Focused large** (`0 10px 25px rgba(0,0,0,.12), 0 4px 8px rgba(0,0,0,.08)`): Hero CTA, search panel, and confirmation card.

**The Lift-With-Purpose Rule.** Elevation clarifies a surface or its state. Do not add shadows to every element or use depth as decoration.

## Shapes

Forms are gently rounded but not playful: `8px` for fields and compact panels, `10px` for cards and buttons, and `20px` for semantic pill badges. Borders are light gray at rest and shift to clear-sky blue on focus or hover. Cards clip their contents with the same rounded silhouette. The recurring geometry is rectangular, stable, and easy to scan.

## Components

### Buttons
- **Shape:** Confident rounded rectangles (`10px`) with `2px` transparent borders to preserve layout across states.
- **Primary:** Clear-sky blue with white text; standard padding is `9px 22px`, large actions use `13px 32px`.
- **Success:** Secure green with white text for confirm and approve actions.
- **Outline / Ghost:** Transparent with slate text and divider-gray border; white outline variant is used against navy navigation.
- **Hero:** White with navy text and a lifted shadow for the landing-page action.
- **Hover / Focus:** Darken the background slightly on hover; use a `3px` clear-sky focus outline with `2px` offset.

### Chips
- **Style:** Compact pill shape (`20px`) with semantic tinted background and matching text.
- **State:** Green denotes nonstop or successful; amber denotes a one-stop or caution state.

### Cards / Containers
- **Corner Style:** Gently curved, generally `10px`.
- **Background:** Cloud white on a mist canvas; pale blue for CTA bands.
- **Shadow Strategy:** Ambient at rest, raised on hover, focused large for primary panels.
- **Border:** `1px` or `1.5px` divider gray; semantic borders may use green or red tints.
- **Internal Padding:** Commonly `20px–32px`; feature cards use `28px 24px`.

### Inputs / Fields
- **Style:** White background, `1.5px` divider-gray border, `8px` radius, `46px` height, and `14px` horizontal padding.
- **Focus:** Clear-sky border with a subtle blue focus halo (`0 0 0 3px rgba(59,130,246,.15)`).
- **Behavior:** Labels sit above fields, use compact uppercase typography, and controls retain comfortable touch height on narrow screens.

### Navigation
- **Style:** Sticky `64px` navy bar with white brand lockup and restrained shadow.
- **Default / Hover:** Brand is white; sign-in and sign-out use white outline buttons with translucent hover fill.
- **Mobile:** Keep the compact horizontal bar; allow greeting and action spacing to compress without hiding the account action.

### Flight Result
- **Style:** A white, bordered, lightly lifted row that organizes airline, route timing, status badge, total price, seat urgency, and Book Now action.
- **Responsive behavior:** Convert to a vertical card at `700px`, retaining the same content order and making the price/action row full-width.

## Do's and Don'ts

### Do:
- **Do** use navy for orientation and trust, clear-sky blue for actions, and neutral surfaces for breathing room.
- **Do** keep headings, labels, and prices visually distinct so travelers can scan without re-reading.
- **Do** use semantic color only when it communicates booking or authorization state.
- **Do** preserve visible focus treatment and comfortable control heights.
- **Do** use layered white cards and restrained shadows to clarify grouping.

### Don't:
- **Don't** introduce a second visual identity or replace the system sans stack with decorative typography.
- **Don't** use gradients, illustrations, or saturated color as a substitute for hierarchy in authenticated booking screens.
- **Don't** make security states ambiguous through color alone; pair semantic color with explicit labels or copy.
- **Don't** turn every surface into a floating card or use heavy shadows that compete with flight information.
- **Don't** hide the route, date, passenger count, total, or authorization step behind decorative treatment.
