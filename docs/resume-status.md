# Development resume status — 2026-12-01

Repository: `toxicyou25-afk/GugakSignage`  
Baseline: `origin/main` `b1ba34447efedb3dac684689ca0b1565ed4791c9` (fetched 2026-12-01).

## Re-entry findings

- The original local `main` was 142 commits behind GitHub `main`. It has an untracked `package-lock.json`; preserve it and do not reset or overwrite that checkout. Active work is isolated in Orca worktrees.
- Main already contains the previous product, monitor, installer and runtime work described in README/docs and roadmap issue #13. Do not repeat completed features.
- Open implementation PRs at re-entry: #66 (runtime role settings; draft; installer lifecycle failing), #69 (partial monitor targets; CI passed), #70 (playlist save payload; CI passed), #74 (monitor freshness; CI passed), #75 (Inno settings-launcher self-copy; code checks passed but installer lifecycle fails), #76 (safe diagnostics for Player pairing; code checks passed but lifecycle fails). PR #75/#76 are based on #66 and are not independently mergeable to main as-is.
- Open related issues: #72 (Player remains in pairing state in CI), #77 (initial Player state file timing), #78 (Manager remains stopped after Inno upgrade with `/NOSTART`), #68/#71 field defects. Their prior CI/evidence is recorded in the issue threads and PR descriptions.

## Current resumed work

- DeepSeek: focused investigation/fix for #78 on `toxicyou25-afk/resume-pr75`.
- GLM: root-cause investigation/fix plus regression test for #72 on `toxicyou25-afk/resume-pairing72`.
- LunaFast: independent read-only review of #75/#76 and regression-risk assessment.
- Luna coordinates integration, conflict review, CI, and merge eligibility. No changes to the original checkout.

## Verification and merge policy

- Prefer GitHub Actions Windows CI for installer/runtime behavior. Do not infer passing installer lifecycle from a passing code-validation job.
- Keep PRs #75/#76 draft until their respective blockers are addressed and the required CI plus independent review pass. Merge only after base/branch dependencies and repository merge requirements are confirmed.
- Do not close field checklist items based on mocks or CI. Latest recorded office test confirms two-screen same-image and A/B independent playback on one PC; separate-PC isolated LAN, reconnection/reboot recovery, sustained 24-hour operation, and deployment remain NOT_RUN.

## Remaining priority

1. Resolve #72 and #78, rerun relevant Windows CI, and update/sequence dependent PRs #66/#75/#76.
2. Re-run field verification for #68/#71 fixes after merge on the actual two-monitor installation.
3. Continue issue #13 v1.0 gaps: multi-PC isolated-LAN operation, trust/pairing operations, reboot/reconnect/cache recovery, and deployment/long-run validation. Keep physical tests explicitly NOT_RUN until performed.
4. Preserve all relevant outcomes in this file, PR descriptions, and issue #13/issue threads so a later session can resume without repeating completed work.
