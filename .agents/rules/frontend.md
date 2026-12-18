---
trigger: glob
globs: "frontend/*"
description: "UI conventions for the Leaflet.js FogRelay web client."
---

# FogRelay Frontend UI Rules

- Keep the client zero-build static HTML/CSS/JS + Leaflet.js suitable for direct AWS Amplify hosting.
- **Confidence-Linked Opacity:** Tie every corridor/report marker's opacity directly to `confidence` clamped in `[0.25, 1.0]`.
- **Severity Color Palette:**
  - `CLEAR`: Green (`#22c55e`)
  - `HAZE`: Amber (`#f59e0b`)
  - `MODERATE`: Orange (`#f97316`)
  - `DENSE_FOG`: Red (`#ef4444`)
- **Report Popups:** Include an interactive **Raw vs. CLAHE** before/after comparison slider inside every report popup, alongside `"Still foggy"` (`confirm`) and `"Cleared up"` (`clear`) voting buttons.
- **Time-Warp Demo Control:** Provide a non-mutating `"Time-Warp (+15 / +30 / +60 min)"` control that previews exponential confidence decay client-side without mutating backend state.
- **Ergonomics & Demo Legibility:** Use touch-friendly controls (`>= 44px` hit targets), clear high-contrast badges (including low-light and conflict warnings), and typography/spacing legible in 1080p OBS screen recordings.
