# Retro Console implementation plan

Goal: carry the approved early-2000s in-game presentation into real screens without copying fixtures, changing game rules, or activating financial features.

Baseline: verified GitHub main 83baa47c51c00ec16ac982aa751ee0c1cb6e00c7. Work in an independent clone to leave existing launch and assessment worktrees untouched.

1. Add optional native retro presentation and real tab directory using the existing TABS/getState/navigate contract. Default and classic remain unchanged. Tests cover route parity, signed-out gating and no competing mutations.
2. Integrate district/suburb → Deed discovery through the existing map, Deed eligibility and investigation surfaces. Preserve server truth and distinguish discovery, claim, mint, extraction and rewards. Verify in clean in-memory fixture and on mobile viewport.
3. Extend specialized components on the principal in-game and public surfaces. Verify every existing tab render plus representative real actions on local disposable data. Run existing UI, city, Deeds and relevant release gates. Do not merge from failed or stale baselines or use test values as production.
4. Open a reviewable change on the exact protected branch, verify the production target and rollback, and follow approval/CI before merging. Verify the production deployment and smoke after any authorized merge.
