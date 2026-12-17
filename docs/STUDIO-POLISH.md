# OMERTÀ — Studio Polish Gate (Player-Feel & Craft Loop)

Automated functional tests prove contracts hold, not that a screen feels crisp, clear, or joyful. For any player-facing UI, audio, motion, onboarding, or core-loop change in Omertà, run this studio polish gate before shipping:

## 1. The 5-Area Studio Polish Rubric (1–10)
Before opening or merging a player-facing PR, honestly grade the affected surfaces from `1` to `10` across all 5 areas. **Any flaw scoring under `8/10` must be listed, and the top 3 flaws must be fixed before sign-off** (without breaking fun core rules or server authority):

1. **Sound mix:** Single compressed audio bus (`OmertaAudio`), zero clipping/crackle, smooth attack ramps, pooled noise/SFX buffers, and working volume/fades on iOS Safari (never rely solely on `HTMLMediaElement.volume`).
2. **Motion and game feel:** Crisp press feedback, receipts that land where the player clicked, smooth transitions obeying `DESIGN.md` tokens and `prefers-reduced-motion`.
3. **UI and UX polish:** Calm hierarchy, clear primary action, `>= 44×44px` phone touch targets, `>= 16px` mobile inputs, zero overlapping labels, and **no primary gameplay loops hidden or auto-collapsed** by shell wrappers (`noir-shell.js`, `retro-console.js`).
4. **Edge-case bugs & runtime hygiene:** Zero native browser `alert()` popups, zero leaked `setInterval` / `MutationObserver` / audio-node churn across 15-minute sessions, zero stuck modals or dead-end tabs.
5. **First-10-seconds clarity:** A brand-new player at `375×667` (phone) and `1440×900` (desktop) immediately sees what to do next with zero wall of text.

## 2. The 10-Point Pre-Ship Studio Checklist
1. Can a brand-new player understand their next move in 10 seconds with zero wall of text?
2. Does the main action feel crisp with sound ON and sound OFF?
3. Does a 15-minute play session run without frame hitches, timer leaks, or growing DOM/observer churn?
4. Are all SFX and ambient beds clean, balanced, and free of clipping/crackle on desktop and mobile Safari?
5. Does every primary button and payout give clear tactile feedback and an honest receipt?
6. Is the HUD uncluttered and comfortable to tap on a narrow `375px` phone screen?
7. Do colors, typography, and plates belong to one coherent visual world without competing CSS overrides?
8. Are there zero native `alert()` popups, overlapping labels, stuck states, or collapsed primary loops?
9. Does the console stay fast and responsive on phones and older laptops (`npm run build:client` bundles up to date)?
10. Would you genuinely invite a friend to play tonight without making excuses?

## 3. Director Rules for UI & Feature Work
- **Obey the Fun Gate:** Never bury the 15-second core move (Streets) or 3-to-5-minute round loop (Daily Caper / 3-Horizon Rail) under secondary dossiers, raw decks, or collapsed `<details>` toggles.
- **Protect what already works:** When critiquing a screen or screenshot, explicitly state **2 things working well that must stay safe** alongside the concrete flaws, and compare **3 options (A, B, C)** at phone width before implementing major layout shifts.
- **Feed real player notes into polish waves:** Collect in-game friction notes (`GET /v1/mod/feedback`) and community notes with `npm run feedback:triage` (`tools/feedback-triage.js`), filter out the ~10% noise that fights Omertà's noir/permadeath soul, and turn the 90% signal into focused 5-fix polish waves.
