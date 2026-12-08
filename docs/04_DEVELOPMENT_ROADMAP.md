# AQUADIVE DEVELOPMENT ROADMAP

## Purpose

This document defines the long-term development roadmap for the AQUADIVE platform.

AQUADIVE is not just a game.

It is an enterprise-grade multiplayer HTML5 Crash Game Platform.

Development must follow this roadmap.

Never skip phases.

Never work ahead without approval.

---

## Product Decisions

This section is the canonical record of owner decisions on product scope. Other documents point here and do not restate these decisions.

### D-0 — Classic V1.0 product scope (APPROVED by the owner, 2026-11-27)

**Decision (approved):**

1. **AQUADIVE Classic V1.0** must be a complete, **server-authoritative, online multiplayer, PLAY-MONEY-ONLY** game.
2. The existing local Classic (the browser game with its per-browser `LocalRoundAuthority` and in-memory play-money wallet) is a **development baseline, not the final product**. Its preserved behaviour is pinned by the E0 baseline tests (`0c543b5`).
3. **Endless V2** (the proposed Endless Ocean V2 game mode, analysed so far only in read-only reports that are not part of `/docs`) may not be developed: no code, engine or fairness-version change, route, stub or feature flag, until Classic V1.0 is fully completed, verified, accepted **and** approved by the owner.

**What D-0 approves:** the product target and the order of products (Classic V1.0 first; Endless V2 only afterwards). Nothing else.

**What D-0 does not approve (still needs separate owner authorization):**

- **Implementation.** D-0 authorizes no work package. Every Phase 8 milestone and work package (docs/09 §29, §47), including P8-4b-3, Stage 2 and the network, identity, ledger and betting milestones, stays subject to its own individual authorization gate, as do the economy analysis E-A and any phase-gate exception. D-0 starts no live multiplayer or Endless implementation.
- **The detailed scope.** The Phase 8 MVP list (docs/09 §3.1) stays **RECOMMENDED**. The Phase 8 owner decisions OD-1 … OD-21 (docs/09 §31.3, §34.14) stay as recorded; D-0 matches the play-money recommendation of OD-2 and the owner directive of 2026-11-18 (docs/09 §34), but does not change OD-2's recorded status.
- **A Definition of Done.** The acceptance criteria that make Classic V1.0 "complete, verified and accepted" are not yet written. They need a separate, owner-approved documentation step.
- **Real money.** Real-money operation stays excluded (docs/09 §3.2, §30).

**Phase status, unchanged by D-0:** Phase 7 is **IN PROGRESS** and **TASK 008** stays the active task; P7-C is not authorized. Phase 8 advances only through individually authorized exceptions. The phase order ("Never skip phases") is unchanged.

### D-1 — Phase 7 QA and P7-C deferred to the final QA stage (APPROVED by the owner, 2026-11-28)

*D-1 belongs to the owner product-decision series (D-0, D-1, …). It is unrelated to the P8-4-0 engineering decisions D-1 – D-3 in docs/09 §41.*

**Decision (approved; a scheduling decision only):**

1. The owner confirms that the implemented Phase 7 audio and visual features are **satisfactory for continued development**.
2. The remaining Phase 7 QA and the **P7-C** closeout are **deferred** to the final, project-wide QA stage before Classic V1.0 acceptance.

**What D-1 changes:** only when the remaining Phase 7 work is done. Other work no longer waits for the Phase 7 closeout, but each package still needs its own authorization (below).

**What D-1 does not change:**

- **Phase status.** Phase 7 stays **IN PROGRESS** and **TASK 008** stays the active task. P7-C stays **not authorized**.
- **Gates.** No Phase 7 acceptance gate (docs/08 §15; the gate matrix in docs/19 §11) is passed or waived. "Satisfactory for continued development" is not owner acceptance of any step, gate or asset.
- **Phase 8.** D-1 authorizes no implementation. Every Phase 8 milestone and work package (docs/09 §29, §47), including P8-4b-3 and Stage 2, keeps its own approval requirement.
- **Audio commercial rights** stay **BLOCKED** until verified (docs/19 §6). D-1 clears no audio file for commercial use.
- **D-0.** Classic V1.0 stays **play-money-only**; Endless V2 development stays **prohibited**.

**Condition for Classic V1.0 acceptance:** every deferred Phase 7 requirement must be resolved before Classic V1.0 can be accepted. That covers the open gates in docs/19 §11 (audio quality and listening acceptance, audio commercial rights, physical-device QA including the Android device still to be selected under Q14, owner visual acceptance of the seven-size screenshot matrix and the full gameplay loop, accessibility on a device, performance), the record reconciliation (docs/19 §10), the owner review of the deferred Q12 toggle and A5 sliders (docs/08 §1.3), and P7-C itself. When the Classic V1.0 Definition of Done is written (a separate step, see D-0), it must include these items.

---

## Sprint Log

Sprints are the execution units of this roadmap; each sprint delivers into one or more phases.

- **Sprint 1 — Foundation Improvements (TASK 004): ✅ COMPLETED** (2026-07-17). Config/constants/types extraction, folder structure, shared utilities — feeds Phase 3. (Deferred: `sampleJackpot` move, scheduled as its own commit.)
- **Sprint 2 — Rendering Architecture (TASK 005): ✅ COMPLETED** (2026-07-18). `docs/05_RENDERING_ARCHITECTURE.md` blueprint (Phase 2 rendering deliverable) + extraction commits R1–R5 — delivers Phase 4 in full and advances Phase 3.
- **Sprint 3 — Game Engine (TASK 006): ✅ COMPLETED** (closed 2026-08-17; commits delivered 2026-07-18 → 2026-07-19). `docs/06_ENGINE_ARCHITECTURE.md` blueprint + extraction commits E1–E6 + bet-basis fix — delivers Phase 5 in full and advances Phase 3.
- **Sprint 4 — Phase 6 (User Interface) per `docs/07_UI_ARCHITECTURE.md` (TASK 007): ✅ COMPLETED** (closed 2026-11-15; blueprint approved 2026-08-17). *(Status before the close-out: 🔄 IN PROGRESS.)*
  - U1–U5 are committed. Browser QA for U4b and U5 is pending. *(2026-11-14: the owner reports 10 consolidated checks passed. The full 19-item gate for U4b, U5 and M1 is still pending; see docs/16.)* *(2026-11-14, later: the owner confirms **all 19/19 detailed browser QA checks passed** — U4b 6/6, U5 7/7, M1 6/6. The U4b and U5 browser QA is complete.)*
  - M1 (Money Integrity) is implemented, including W11 (approved and implemented 2026-11-14, docs/07 §23.21). Its browser QA passed (19/19, owner-confirmed 2026-11-14). It is uncommitted and not closed, pending only the owner's separate authorization of the local S1 commit (no push).
  - M2 is deferred. It includes the integer-cent ledger, B-R.
  - Next: U6, then U7, each after owner approval. *(Original line: "Sprint 4 — next: … status: proposed; its review/approval is Sprint 4's Commit 1".)*
  - *Reconciliation (2026-11-14), current state:*
    - **M1** landed as `e37b81c` (S1), with its held-back test suites in `e8b1b62`. The owner then **deferred M1** to the final stabilization phase. It is **not closed**. **M2**, which now includes **B-R**, is tracked separately and not started.
    - **U6 and U7** landed together in `4440009`. U7 includes the owner's two layout corrections (docs/07 §15). The U6 mobile pixel-compare and the U7 screenshot matrix are still pending (docs/07 §19 gates 7–8).
    - **Dual Bet (E-X3)**, an owner-approved engine freeze exception (docs/06 §13.2), landed in `be10b19`. Its owner browser QA is not yet recorded.
    - All of these commits are on `origin/develop`.
    - Next, in the original order: the Sprint 4 close-out. Phase 7 follows only after Sprint 4 closes and the owner approves.
  - *Close-out Step 2 (2026-11-14):* agent-run browser QA at all 7 matrix sizes, four `src/ui` QA fixes (uncommitted) and all automated gates are green. A draft completion report is in docs/15. **Phase 6 stays In Progress until the owner accepts** (QA fixes, §19 gates 7–8, the renderer-work decision).
  - *Close-out Step 3 (2026-11-15):* the owner accepted the visual implementation, the QA fixes D1–D4 and the renderer exception E-X4. Git reconciled: Step 2 landed in `c046b33`, the renderer visuals in `81eb985`; `develop` = `origin/develop` = `81eb985`. **Phase 6 stays In Progress:** §19 gates 7–8, the E-X3 browser QA, Git authorization and the retrospective remain. Phase 7 is not started.
  - *Official close-out (2026-11-15):* **OWNER APPROVED — 2026-11-15**: manual gameplay including Dual Bet (§19 gate 7, which also records the E-X3 browser QA) and the seven-size screenshot matrix (§19 gate 8). E-X4 formally ratified with its 19-file scope verified. Close-out commits G1 `6e28ce0` (Bonus Chest), G2 `9bded6b` (E-X4 renderer, rest), G3 `3346ed8` (`vite.config.ts`) and G4 (this documentation). Final gates: 572/572 tests across 42 files, `tsc` clean, ESLint 0 errors + 6 pre-existing warnings, build passes, SSR smoke 200. **Sprint 4 and Phase 6 are complete.** Still deferred: M1 (not closed), M2 and B-R (not started), recovery items 1–3. Retrospective in docs/15. **Phase 7 is the next planned phase. It is not started.**
- **Sprint 5 — Phase 7 (Audio & Visual Effects) per `docs/08_AUDIO_FX_ARCHITECTURE.md` (TASK 008): 🔄 IN PROGRESS** (started 2026-11-15).
  - *2026-11-15 — architecture approved; P7-0 authorized.* The owner approved the Phase 7 proposal as the basis for development: native Web Audio with a lightweight `AudioManager` (no dependency), the existing Canvas 2D renderer (no PixiJS), event-driven audio and FX, the approved underwater atmosphere preserved, and no change to the engine, RNG, money settlement, Dual Bet or gameplay outcomes. **Only P7-0 (the blueprint) is authorized.**
  - Approved sequence, one atomic commit per step: **P7-0 → A1–A4 → V1–V7 → A6 → A5 → P7-C** (docs/08 §12).
  - The renderer exception (proposed **E-X5**) and the UI exception (proposed **UI-X1**) are accepted in principle only. Their file scopes (docs/08 §13) must be ratified before those files change. `src/engine` and `src/shared` take no Phase 7 change.
  - Open owner decisions: Q3–Q12, Q14, Q15 (docs/08 §1.3), including audio assets and licensing (Q5) and device QA (Q14). No audio asset exists, and no licence is cleared.
  - **Next:** owner review of P7-0, then the owner's authorization of A1. A1 is not started. *(Superseded 2026-11-15: A1, the `AudioManager` core, is done and accepted (`3761062`). A1.1, the `AudioManager` decode interface (docs/08 §7.1), is authorized and delivered in its own commit. **A2 is next and not authorized.**)* *(Superseded 2026-11-15, later: A1.1 is in `ad9e959`. A1.2, voice pools and protected loops (docs/08 §7.2), is authorized and delivered in its own commit. **A2 is next and not authorized.**)* *(Superseded 2026-11-15, A2: the owner accepted A1.2 (`0de6d73`). A2, the sound bank and manifest (docs/08 §7.3), is authorized and delivered in its own commit. It is not wired and adds no asset. **A3 is next and not authorized.**)* *(Superseded 2026-11-15, A3: A2 is in `03bb7dc`. A3, the sound settings store (docs/08 §3.5), is authorized and delivered in its own commit. It is not wired. **A4 is next and not authorized.**)* *(Superseded 2026-11-15, A4a: A3 is in `16a6a40`, accepted with documented limitations, and A3.1 is in `e70fa22`. The owner split A4 into A4a and A4b. A4a, the Audio Director core (docs/08 §7.4), is authorized and delivered in its own commit, not pushed. It is not wired. Q7, Q8, Q9 and Q15 are approved for A4a. **A4b is next and not authorized.**)* *(Superseded 2026-11-15, A4a.1: A4a is in `289b849`. A4a.1, the loop startup correction (docs/08 §7.2, §7.4, §14 risks 15 and 15b), is authorized and delivered in its own commit. It is not wired. The Safari resume retry is deferred (docs/08 §14 risk 17). **A4b is next and not authorized.**)* *(Superseded 2026-11-15, A4b: A4a (`289b849`) and A4a.1 (`d8ab112`) are pushed to `origin/develop`; no owner acceptance of either is recorded. The owner accepted the final A4b architecture report and authorized A4b, the audio session integration (docs/08 §1.1, §7.5). It is delivered in one local commit, not pushed. **Nothing after A4b is authorized.**)*

---

# PHASE 1 — PROJECT DISCOVERY

Status: ✅ Completed

Objectives

- Understand the existing project.
- Analyze the current architecture.
- Identify strengths.
- Identify weaknesses.
- Identify technical debt.
- Produce a complete audit.

Deliverable

Project Audit Report.

---

# PHASE 2 — SYSTEM ARCHITECTURE

Status: 🔄 In Progress (Architecture Blueprint delivered in TASK 002; the rendering portion is persisted as `docs/05_RENDERING_ARCHITECTURE.md` — Sprint 2, Commit 1. Remaining portions, e.g. server protocol design, are persisted as their phases activate. *2026-11-18, P8-0 (documentation only): the server protocol design portion is drafted as a proposal in `docs/09_BACKEND_ARCHITECTURE.md` §8 and §12. It is not accepted, so Phase 2 stays In Progress.*)

Objectives

- Design the target architecture.
- Design scalable systems.
- Define responsibilities.
- Define project modules.
- Create migration strategy.

Deliverable

Complete Architecture Blueprint.

---

# PHASE 3 — CORE REFACTOR

Status: 🔄 In Progress (advanced by Sprints 1–3; the game component is now a UI shell — the remaining split is the Phase 6 UI extraction)

Objectives

- Split large components.
- Create modular architecture.
- Improve maintainability.
- Preserve existing gameplay.

Deliverable

Clean project structure.

---

# PHASE 4 — RENDERING ENGINE

Status: ✅ Completed (Sprint 2, TASK 005 — commits R1–R5, 2026-07-18)

All objectives delivered per `docs/05_RENDERING_ARCHITECTURE.md`: SceneRenderer (scene manager), Camera, five-layer model, AssetManager, RenderState contract, theme boundary, dev frame-time meter.

Objectives

- Rendering architecture
- Scene Manager
- Camera
- Layers
- Asset Manager

Deliverable

Professional rendering system.

---

# PHASE 5 — GAME ENGINE

Status: ✅ Completed (Sprint 3, TASK 006 — commits E1–E6 + bet-basis fix, closed 2026-08-17)

All objectives delivered per `docs/06_ENGINE_ARCHITECTURE.md`: fixed 60 Hz tick GameEngine facade, RoundStateMachine, DiveSimulation, typed EventBus, tick-boundary command queue, EngineDriver, snapshot/restore, RNG + RoundAuthority seams.

Objectives

- State Machine
- Round Engine
- Event System
- Multiplier Engine
- Physics
- Game Loop

Deliverable

Production-ready Game Engine.

---

# PHASE 6 — USER INTERFACE

Status: ✅ Completed (2026-11-15; Sprint 4, TASK 007, per `docs/07_UI_ARCHITECTURE.md`. U1–U7, Dual Bet (E-X3), the QA fixes D1–D4, the renderer visuals (E-X4) and the Bonus Chest redesign are committed; owner acceptance of §19 gates 7–8 recorded 2026-11-15. M1 remains deferred and not closed. *Reconciled 2026-11-14: this line read "Pending", which was stale. Before the 2026-11-15 close-out it read "🔄 In Progress … Sprint 4 close-out is pending gates 7–8".*)

Objectives

- UI Architecture
- HUD
- Betting Panel
- Notifications
- Responsive Layout

Deliverable

Professional UI Framework.

---

# PHASE 7 — AUDIO & VISUAL EFFECTS

Status: 🔄 In Progress (Sprint 5, TASK 008, started 2026-11-15, per `docs/08_AUDIO_FX_ARCHITECTURE.md`. Architecture approved by the owner 2026-11-15. P7-0, A1, A1.1, A1.2, A2, A3, A3.1, A4a and A4a.1 are done and pushed; A4b, the audio session integration, is authorized and delivered in one local commit, not pushed, awaiting the owner's review. A5, A6, V1–V7 and P7-C each need their own authorization. *(Until A4b, 2026-11-15, this read: "P7-0, A1, A1.1, A1.2, A2, A3, A3.1, A4a and A4a.1 are done; A4b, A5, A6, V1–V7 and P7-C each need their own authorization.")* *(Until A4a.1, 2026-11-15, this read: "P7-0, A1, A1.1, A1.2, A2, A3, A3.1 and A4a are done.")* *(Until A4a, 2026-11-15, this read: "P7-0, A1, A1.1, A1.2, A2 and A3 are done; A4–A6, V1–V7 and P7-C each need their own authorization.")* *(Until A3, 2026-11-15, this read: "P7-0, A1, A1.1, A1.2 and A2 are done; A3–A6, V1–V7 and P7-C each need their own authorization.")* *(Until A2, 2026-11-15, this read: "P7-0, A1, A1.1 and A1.2 are done; A2–A6, V1–V7 and P7-C each need their own authorization.")* *(Until A1.2, 2026-11-15, this read: "P7-0, A1 and A1.1 are done.")* *(Until A1.1, 2026-11-15, this read: "P7-0, the blueprint, is the only authorized step. A1–A6, V1–V7 and P7-C each need their own authorization.")* *Previous status: "Pending (next planned phase after Phase 6; not started. Planning begins only on the owner's instruction.)"*)

*2026-11-27, owner decisions Q12 = W and A5 = W (documentation only): V7's OS-follow reduced motion and the LA1 SOUND and MUSIC switches are the accepted current Phase 7 scope. The in-app "Reduce effects" toggle and the optional volume sliders are explicitly deferred: not implemented, not cancelled. The sequence is unchanged. Phase 7 stays **In Progress**; P7-C is not authorized, and its other gates (audio rights, physical-device QA, performance, the listening pass, the screenshot matrix, the full gameplay loop) stay open (docs/08 §15, docs/19 §11).*

Objectives

- Audio Manager
- Sound Effects
- Music
- Particle Effects
- Camera Effects

Deliverable

Immersive player experience.

---

# PHASE 8 — MULTIPLAYER BACKEND

**2026-11-28 Phase 8 exception.** The owner authorized P8-4b-3 Stage A for offline reveal development, including sparse-lookups under RV-11. Stage B required separate approval at that date. *2026-11-30: the owner authorized Stage A.1 (reveal corrections) and Stage B (manifest installation and E0 pin) and **accepted Stage A, Stage A.1 and Stage B for offline local development only**. P8-4b-3 is complete in that scope: offline post-round reveal, trusted manifest `072e17a6…` installed. Not production-ready, not live and not networked; Stage 2, P8-5 and every later milestone are **not** authorized; D10 / OD-11, SD-9, P8-7 and E-RISK-1 stay open. P8-4 as a whole is **not** complete (docs/09 §29). Phase 7 stays **In Progress**; AQUADIVE stays **play-money only**.* See the backend architecture §48.

**2026-11-30 Phase 8 exception, P8-4c-1.** The owner authorized P8-4c-1 Stage A (offline synthetic bet book, receipt-tick cashout timing and lag guard LG-1; OD-8 = L-0, C4 / F1 = ALLOW, OD-9 deferred), then Stage A.1 (tests and documentation only) and Stage B (manifest installation and E0 pin) separately, and **accepted Stage A, Stage A.1 and Stage B for offline local development only**. Trusted manifest `884e102b…` (46 files) installed, replacing `072e17a6…`; the Classic engine is unchanged. Offline only: not connected to live gameplay, the Authority protocol or networking. Not production-ready; Stage 2, P8-5 and every later milestone are **not** authorized. P8-4 as a whole is **not** complete: D7 (tick lag p99 < 10 ms) is NOT VERIFIED and D10 / OD-11, P8-7, P8-10 and E-RISK-1 stay open (docs/09 §29, §49). Phase 7 stays **In Progress** under D-1 (final QA deferred, not waived); Endless V2 stays deferred under D-0; AQUADIVE stays **play-money only**. See the backend architecture §49.

**Git checkpoints (recorded 2026-12-01).** P8-4b-3 was committed as `31a5fcd` and P8-4c-1 as `c19b3da`; both are pushed to `origin/develop`. The Lovable cleanup (owner labels "L-1" and "L-2", which are not the steps L-1 / L-2 of docs/09 §26.3) was committed and pushed as `0442835` on 2026-11-30. It establishes **code** independence from Lovable; the frontend host, Nitro target and CI (§26.3 L-4) are open, and the Lovable disconnection and GitHub App revocation are owner-reported, not independently verified. See docs/09 §51.

**2026-12-01 Phase 8 exception, P8-4c-2.** The owner authorized P8-4c-2 Stage A (bounded pull-only lag alerts, the live-record = precompute gate and the P8-4 benchmark harness), then Stage A.1 (audit conditions C-1 … C-5, tests and documentation only) and Stage B (manifest installation and E0 pin) separately. Stage A and Stage A.1 were completed, independently audited and accepted; Stage B was installed locally and **accepted by the owner for offline local development only** (2026-12-01), including the disclosed E0 header-comment update as a documentation-only deviation. Trusted manifest `02e0be24…` (46 files) installed, replacing `884e102b…`; the Classic engine is unchanged. **Stage B is not committed and not pushed.** No public event or protocol change; offline only. **D7 is NOT VERIFIED; precompute performance is PROVISIONAL; P8-4 is INCOMPLETE; Authority Stage 2 is OPEN; P8-5 is BLOCKED.** D10 / OD-11, network idempotency, wallet / ledger, Linux / Node 22 verification and operational monitoring stay open (docs/09 §50). Not production-ready. Phase 7 stays **In Progress** under D-1; Endless V2 stays deferred under D-0; AQUADIVE stays **play-money only**. See the backend architecture §50. *(Recorded 2026-12-01, P8-4d-0: P8-4c-2 was committed as `32c13b4` and pushed to `origin/develop`; the "not committed and not pushed" statement was true at acceptance. Docs/09 §51.1.)*

**2026-12-01 P8-4d-0, P8-4 closeout decision record (documentation only).** The owner accepted the P8-4 closeout readiness audit as a planning basis and authorized a decision record. It holds the P8-4 exit-criteria matrix and the proposals PERF-1 … PERF-4, SCOPE-1, SCOPE-2, ALERT-1, LG-1, NAMING-1 and GATE-1, all **PROPOSED — OWNER APPROVAL PENDING**; none is ratified. The future packages P8-4d-1 (Authority-placement diagnostics) and P8-4d-2 (reference-environment performance run) are described with entry criteria and are **not authorized**. No code, test, manifest or dependency changed. **P8-4 is INCOMPLETE; Authority Stage 2 is OPEN; P8-5 is BLOCKED.** Phase 7 stays **In Progress** under D-1; Endless V2 stays deferred under D-0; Classic V1.0 stays **play-money only**. See the backend architecture §52.

**2026-12-03 – 2026-12-08 P8-7 and P8-8 (recorded 2026-12-08, OD-18.18 Stage 5, documentation only).** *"OD-18.x" are owner directive numbers, not the float-determinism decision OD-18 (docs/09 §53.8).* **P8-7** (PostgreSQL persistence, fenced authority lease, protected drain and publication gate; OD-18.8 – OD-18.13) is committed and pushed as `fcdc165` with trusted manifest `1380a2b0…`; it stays **PARTIAL** (persistence p99 target not met on development hardware, OD-4 key custody, D10 / OD-11, Linux suspend, A-1, A-4, publisher fencing and P8-11 open). **FIX1** (Linux hard kill in the Authority end-to-end test, test-only) is committed as `7edca6b`, local, **not pushed**. **P8-8** (guest identity, WebSocket tickets and `auth.resume`; OD-18.14 – OD-18.18) is **PARTIAL and not accepted**; since the 2026-12-08 Git checkpoint it is **committed locally**, as `1910959` (C2, the 45 implementation paths) and `24ff55f` (C3, the five canonical documents), and **not pushed**. The OD-18.18 completion items S-2 (with the 168-hour DST correction), S-3, S-4, S-5 and N-1 and the Stage 3 cleanup are implemented; S-5 is conditionally accepted for play-money local development only. The earlier Linux PostgreSQL pass (95 / 95, OD-18.16) tested earlier bytes; **PostgreSQL qualification of the current implementation is NOT RUN**; full regression, performance and security qualification (Stage 4) are **DEFERRED** by the owner to the final fundamental QA milestone, not passed. OD-13 and OD-21 stay **OPEN**, plan item R-12 is **UNCONFIRMED**, and the rate limits are **PROVISIONAL**. Runtime identity wiring in `main.ts` is **IMPLEMENTED for local development only** (owner directive of 2026-12-08, after Stage 5) and **disabled by default** (it starts only with an explicit `AQUADIVE_IDENTITY_ENABLED=true`); real PostgreSQL runtime qualification is **NOT RUN**, production activation is not authorized, and P8-8 stays **PARTIAL and NOT FINALLY ACCEPTED**. Classic V1.0 is **not accepted**; Phase 7 stays **In Progress** under D-1; Endless V2 stays deferred under D-0; **play money only**. See the backend architecture §53. _(Until 2026-12-08, P8-8 post-checkpoint update, the P8-8 sentence read: "**P8-8** (guest identity, WebSocket tickets and `auth.resume`; OD-18.14 – OD-18.18) is **PARTIAL, uncommitted and not accepted.**")_

Status: Pending — **not started.** *2026-11-18, P8-0: the owner authorized Phase 8 architecture planning as an explicit documentation-only exception while the Phase 7 close-out gates stay open. The proposal is `docs/09_BACKEND_ARCHITECTURE.md` (P8-0 PROPOSAL, not approved). It authorizes no implementation; every milestone P8-1 … P8-14 (docs/09 §29) and the economy analysis E-A (docs/09 §17.4) needs its own authorization. Phase 7 remains In Progress; no Phase 7 gate is waived. Open high-priority risk E-RISK-1 (the economy, docs/09 §17) is recorded.*

*2026-11-18, P8-0E (documentation only): Phase 8 **planning** is authorized; Phase 8 **implementation** is not. Phase 7 remains **In Progress** and P7-C is not closed. P8-1 adds source files, so it would need an explicit owner **phase-gate exception** while Phase 7 is open ("Never skip phases", above), or the Phase 7 close first (docs/09 §35.1). Neither has been granted, and P8-1 has not started. E-RISK-1 is corrected to **Critical**: the never-cash-out return is ≈ 130.5× (≥ 117.4× rigorous) (docs/20 §2, docs/09 §34.1). **Owner directive:** the existing economic model is not approved for real-money operation, and AQUADIVE stays **play-money only** until a separately authorized economic redesign, independent verification and the applicable compliance reviews are complete.*

*2026-11-18, P8-1 (implementation exception): after the P8-0E documentation commits (`c110202`, `a96da57`, `6f2e2a7`, `c11ab64`), the owner authorized **P8-1 — Versioned Network Protocol Contracts** as a narrowly scoped Phase 8 implementation exception while Phase 7 remains open, and provisionally approved P1-D1 … P1-D13 (docs/09 §35.2) for implementation as **DRAFT protocol v1**. No Phase 7 gate is waived. The deliverable is the pure library `src/protocol/` (zod only; nothing in the app imports it; production build output unchanged). It is delivered in the working tree, **unstaged and uncommitted**, and awaits the owner's review. Protocol v1 stays a draft and is not released. OD-1 … OD-21 are not approved. No other Phase 8 milestone is authorized; Phase 8 as a phase is otherwise not started. AQUADIVE stays **play-money only**.*

*2026-11-18, P8-1 acceptance: the owner accepted P8-1 Draft v1 after a final safety verification and authorized one isolated local commit (not pushed). The performance gate stays **NOT VERIFIED**. Protocol v1 stays a draft; Phase 7 stays **In Progress**; P8-2 is not authorized.*

*2026-11-18, P8-2 (implementation exception): the owner authorized **P8-2 — Server skeleton** only, with decisions A–D (docs/09 §37), including a narrowly scoped protocol exception (optional `welcome.snapshot`). The deliverable is the independent npm package `server/` (Fastify health endpoints and the WebSocket `hello` → `welcome` handshake; no game, no money, not connected to the game). It is delivered in the working tree, **unstaged and uncommitted**, and awaits the owner's review. Protocol v1 stays a **DRAFT**; Phase 7 stays **In Progress**; Phase 8 is not complete; P8-3 is not authorized. AQUADIVE stays **play-money only**.*

*2026-11-18, P8-2 final acceptance: the owner accepted P8-2 for **local development only** (not production-ready) after a final security and regression review, ratified the dependencies and the welcome amendment (docs/09 §37), and authorized two isolated local commits: the protocol amendment (`060b18e`) and the server skeleton. Not pushed. Protocol v1 stays a **DRAFT**; Phase 7 stays **In Progress**; P8-3 is not authorized.*

*2026-11-18, P8-3a (implementation exception): after the P8-3 readiness and zod security report, the owner authorized **P8-3a only — seed chain and domain-separated cryptographic derivation** — with decisions D1 – D12 (docs/09 §38). P8-3 is split into P8-3a, P8-3b (`SeededRoundAuthority`, distribution tests) and P8-3c (server crypto adapter, chain store); only P8-3a is authorized. The deliverable is the pure module `src/fairness/` (fv = 1 **internal and experimental**: not frozen, published or activated; nothing in the app or the server imports it). Owner final acceptance (same day): **approved for local development** with documented limitations (D7 Class A / Class B targets observed but not verified, open secret-lifecycle hardening, Node 22 untested; docs/09 §38.1); not production fairness certification; one isolated local commit, **not pushed**. P8-3b and P8-3c are not authorized. P8-3 is **not** complete; Phase 7 stays **In Progress**; Phase 8 is not complete; E-RISK-1 stays open. AQUADIVE stays **play-money only**.*

*2026-11-18, P8-3b-0 + P8-3b (implementation exception): after the P8-3b implementation-readiness report, the owner authorized two work packages with decisions D-B1 – D-B10 (docs/09 §39): **P8-3b-0 — secret lifecycle hardening** (R1 – R4 in `src/fairness/`; no algorithm, encoding, vector or limit change) and **P8-3b — seeded round authority and deterministic verification** (the new binding module `src/seeded-round/`, a test-only reference runner on the real engine, fixed-seed replay, draw-order, exhaustion and distribution tests; 100,000- and 1,000,000-round full-engine QA). Both were **accepted by the owner for local development on 2026-11-19** (not production fairness certification) and committed locally as two isolated commits (`afc54c8` P8-3b-0, then P8-3b), **not pushed**. Status: **P8-3a completed** (committed `7124ec9`); **P8-3b-0 and P8-3b accepted for local development**; **P8-3c not started**; **P8-4 not started**. No engine, shared, rendering, UI, audio, protocol or server change; nothing in the game or the server uses the new module. P8-3 is **not** complete; Phase 7 stays **In Progress**; Phase 8 is not complete; E-RISK-1 stays open. AQUADIVE stays **play-money only**.*

*2026-11-19, P8-3c (implementation exception, local development only): after the P8-3c architecture and security readiness report, the owner authorized three isolated work packages with the decisions of docs/09 §40: **P8-3c-0 — CommonJS fairness build integration** (two import-extension options in `server/tsconfig.json`, one relative bridge to the public fairness barrel), **P8-3c-1 — Node.js cryptographic adapter** (verified node:crypto SHA-256 / HMAC-SHA256 / randomBytes) and **P8-3c-2 — development chain vault and in-memory store** (checkpointed chain secrets, monotonic idempotent index reservation, one-time round keys, verified reveals, allow-listed records, an in-memory audit sink; development-only, refuses production). A narrow, conditional Zod S-1 gate exception covers this offline infrastructure only; S-1 stays open. **Accepted by the owner for local development on 2026-11-23** (not production fairness certification) and committed locally as three isolated commits (`965487c` P8-3c-0, `2bf7f01` P8-3c-1, then P8-3c-2), **not pushed**. Nothing in the running server, the gateway or the game uses it; no engine, seeded-round, shared, rendering, UI, audio, protocol or `src/fairness` production change. D7 stays **NOT VERIFIED**; durable recovery is P8-7; P8-4 is not authorized. Phase 7 stays **In Progress**; Phase 8 is not complete. AQUADIVE stays **play-money only**.*

*2026-11-23, P8-4-0 (implementation exception, local development only — not production activation): the owner authorized **P8-4-0 — engine build integration**: the existing engine (`src/engine`) and seeded-round binding (`src/seeded-round`), unchanged, are bundled by the server's build into one CommonJS file, `server/dist/engine/engine.cjs`, that shares the server's single compiled fairness instance. Final hardening under owner decisions D-1 – D-3 (docs/09 §41): the authority constructors are no longer exported (seeded authority only through `SeededRound`), the bundle check is syntax-aware and fails closed. The bundle **exists but the running Fastify server does not load it**; no round orchestration, RoundScript, betting, endpoint or handler. Status: acceptance gates passed 2026-11-23 under the owner's authorization; committed locally as one isolated commit `build(server): integrate and harden engine bundle (P8-4-0)` on top of `aea9bcd`, not pushed. **P8-4a is not authorized.** Zod S-1, E-RISK-1, D7, durable secret persistence and the payout policy stay open. Phase 7 stays **In Progress**; Phase 8 is not complete. AQUADIVE stays **play-money only**.*

*2026-11-23, P8-4a (implementation exception, OFFLINE DEVELOPMENT ONLY — not production activation): after the P8-4a read-only architecture review, the owner authorized a narrow, uncommitted implementation of **P8-4a — offline deterministic RoundScript precomputation** under decisions K1 – K12 (docs/09 §42): a sealed round runner inside the engine bundle (whose exports shrink to that runner), a loader with fail-closed checks, an immutable redacted `RoundScript` with canonical encoding and an internal digest, an isolated offline environment over development chains with a documented offline-only disposition, fixed-code audit events and verification after a reveal. Delivered 2026-11-23; after the acceptance corrections M-1, M-2, M-2b (run-time construction guard) and L-1, **accepted for local development only** and committed locally as one isolated commit `feat(server): add offline RoundScript precomputation (P8-4a)` on top of `f62ccee`, not pushed. **M-3 (build-integrity verification) stays unresolved and blocks any live scheduler activation**; the A1 / B1 digest candidates are not independently owner-approved; P8-7 stays open. Not connected to the server's startup, routes, gateway or any live loop. P8-4b and every later milestone are **not** authorized; D7, D10 / OD-11, OD-5, OD-9, Zod S-1 and E-RISK-1 stay open; Phase 7 stays **In Progress**; AQUADIVE stays **play-money only**.*

*2026-11-23 / 24, P8-4a-1 (implementation exception, OFFLINE DEVELOPMENT ONLY — not production activation): the owner authorized **P8-4a-1 — build integrity hardening** under decisions I1 – I9 (docs/09 §43): a reviewed, Git-tracked trusted manifest of the offline round runtime, verification before and after loading, build-time verification that fails closed, expanded independent known answers and `.gitattributes`. Delivered uncommitted for review; after an independent final acceptance review **accepted for local development only (2026-11-24)** and committed locally as one isolated commit `feat(server): add build integrity verification (P8-4a-1)` on top of `011facc`, not pushed. **M-3 is addressed within the trusted-build model only** — the in-process check verifies itself and is no defence against deliberate tampering of the deployed build, same-process code, TOCTOU or a rewritten manifest (docs/09 §43). Linux reproducibility and Node 22 remain unverified; the live scheduler and P8-4b are **not** authorized; AQUADIVE stays **play-money only**.*

*2026-11-24, P8-4b-0 (implementation exception, OFFLINE DEVELOPMENT ONLY — not production activation): the owner authorized **P8-4b-0 — an offline preparation worker** (`worker_threads`) and, in its final hardening, the expansion of the trusted integrity manifest to the worker's three compiled files (29 → 32 files; docs/09 §44). Delivered and reviewed; after a final acceptance re-verification **ACCEPTED FOR OFFLINE LOCAL DEVELOPMENT ONLY (2026-11-24)** and committed locally as one isolated commit `feat(server): add isolated round preparation worker (P8-4b-0)` on top of `7ecfe67`, not pushed; P8-4b-1 and the live scheduler are **not** authorized. No scheduler, network integration, settlement or durable storage; D7 **NOT VERIFIED**; `MemoryChainStore` is not durable (P8-7); D10 / OD-11, C4 / OD-8, A-1 and A-2 stay open; AQUADIVE stays **play-money only**.*

*2026-11-24, P8-4b-1 (implementation exception, OFFLINE DEVELOPMENT ONLY — not production activation): the owner authorized **P8-4b-1 — hardened and bounded RoundScript verification** (docs/09 §45): one private copy before any read, a proved byte cap (196,608 B), a rejection-only prescan, verification resumable in bounded slices (`RoundScriptVerification`) used by the preparation controller through one serial event queue, plus the P8-4b-0 lifecycle fixes (halt mirroring, start timeout, bounded request ids). Trusted manifest: 32 files, 5 entries changed (owner-approved), bundle unchanged. After an independent acceptance audit **ACCEPTED FOR OFFLINE LOCAL DEVELOPMENT ONLY (2026-11-24)** and committed locally as one isolated commit `perf(server): harden and optimize RoundScript verification (P8-4b-1)` on top of `2994be1`, not pushed. The Global Scheduler and live scheduling are **not** authorized; D7 stays **NOT VERIFIED**; `MemoryChainStore` is not durable (P8-7); D10 / OD-11, C4 / OD-8, A-1 and A-2 stay open; AQUADIVE stays **play-money only**.*

*2026-11-25, P8-4b-2 (implementation exception, OFFLINE DEVELOPMENT ONLY — not production activation): the owner authorized **P8-4b-2 — the offline deterministic Global Round Scheduler** under decisions SD-1 … SD-10 (docs/09 §46). Implemented 2026-11-25; the independent acceptance audit concluded **ACCEPT ONLY AFTER SPECIFIC CORRECTIONS**; the owner-authorized security corrections H-1 (options read once: no source substitution), M-1 (module-private seal opener), L-1 (clock safety) and L-2 (contained asynchronous failures) are applied. Status: **IMPLEMENTED, SECURITY CORRECTIONS APPLIED, BUT NOT YET FINALLY ACCEPTED OR COMMITTED** (uncommitted, not pushed). Trusted manifest still 40 files, 5 scheduler entries changed (`421ca5ed…`), bundle unchanged. No reveal protocol (P8-4b-3 not authorized), network, betting or settlement; not production-ready. D7 (**NOT VERIFIED**), D10 / OD-11, P8-7, A-1 / A-2, F-1 / F-2 / F-4, SD-9 / F-6 and C4 / OD-8 stay open; AQUADIVE stays **play-money only**. The owner later committed P8-4b-2 as `5d90e5f`. R-1 (a replaced source `claim` let same-process code play a chosen 77.77×) was then remediated under an R-1-only authorization in `server/src/scheduler` (one-time binder, source-authenticated seals, frozen modules, references bound at load, process-wide one-scheduler record; docs/09 §46). **R-1b** (forged results through the controller's verifier path: RoundScript verification, canonical check, message parser, worker entry / class / environment) was then remediated under an R-1b authorization in `server/src/prep` and `server/src/round` (references bound at load, module-private worker entry, explicit worker environment, frozen modules); its candidate `d2704520…` supersedes the R-1 candidate `24d3b8df…`. After independent re-verification the owner approved the R-1 / R-1b checkpoint: candidate `d2704520…` installed as the trusted manifest; **R-1 and R-1b REMEDIATED FOR OFFLINE DEVELOPMENT**. Shared-built-in patches remain a limit only process isolation removes: the isolated authority process is the owner-approved direction — **Stage 1 — Isolated Authority Host (offline development)** is the next planned work package, **not implemented and not authorized**. Offline development only; P8-4b-2 is **not production-ready**.*

*2026-11-26, Stage 1 (implementation exception, OFFLINE DEVELOPMENT ONLY — not production activation): the owner authorized **Stage 1 — Isolated Authority Host** on baseline `e403f35` (docs/09 §47). The offline Global Round Scheduler, its preparation worker, verification, seals, disclosure, chain and clock now run in a dedicated Node.js child process (the Authority, `server/src/authority/`), launched with the Node permission model, a fixed environment and two one-way pipes; the application process holds only a relay that retrieves tick-public events by sequence number over a strictly validated, bounded IPC protocol, and fails closed on any loss or violation (no restart). Vectors A / B unchanged. Trusted manifest `b44264d2…` (44 files) installed (owner-approved) and verified. Status: **IMPLEMENTED; ACCEPTED WITH CONDITIONS FOR OFFLINE LOCAL DEVELOPMENT ONLY** (owner, 2026-11-27; server Vitest 986 passed + 5 todo, 0 failed; root Vitest 2,586 passed, 0 failed; scoped ESLint on the 15 Stage 1 code files 0 errors / 0 warnings, full-project ESLint not completed; one local checkpoint commit authorized, not pushed). **Not production-ready.** Same-OS-user isolation only: a separate OS user / supervisor (Stage 2) is required before any network activation and is not authorized; P8-4b-3, live gameplay and production stay out of scope; AQUADIVE stays **play-money only**.*

*2026-11-27, D-0 (owner product decision, documentation only): Classic V1.0 is the server-authoritative, online multiplayer, play-money-only game this phase works toward; Endless V2 is prohibited until Classic V1.0 is completed and approved. D-0 authorizes no milestone; each one keeps its own authorization gate. See "Product Decisions" above.*

Objectives

- WebSocket
- Fastify
- Redis
- PostgreSQL
- Authentication
- Wallet
- Round Engine

Deliverable

Server-authoritative multiplayer backend.

---

# PHASE 9 — ADMIN PLATFORM

Status: Pending

Objectives

- Dashboard
- Live Players
- Live Rounds
- Monitoring
- Configuration
- Logs

Deliverable

Professional Admin Panel.

---

# PHASE 10 — PRODUCTION

Status: Pending

Objectives

- Testing
- Security
- Docker
- CI/CD
- Monitoring
- Deployment

Deliverable

Production-ready release.
