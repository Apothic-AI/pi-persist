# Decisions — pi-persist

Why each change to this component was made. Read this before changing the component;
append an entry after landing a change. A few lines per entry, not an essay.

## Template

- **Date:** YYYY-MM-DD
- **Problem:** what was wrong or what was needed
- **Change:** what was done
- **Why this approach:** why this way, and what was rejected
- **Tested:** what it was tested against, and what happened
- **If reverted:** what breaks

## Entries

## 2026-12-03 — the state boundary is tested across a real process and a real second copy

- **Problem:** the session boundary was only tested by simulation: a "restart" was a call to
  `resetEnabled()`, and a "second copy of the package" was the factory run twice in one module
  instance. Neither crosses the boundary it claims to test. Separately, the README said a hand edit
  of `piPersist.enabled` takes effect on the next `/reload` *or session start*; the code caches the
  global default per process and re-reads it only when the factory runs again, which `/new` does not do.
- **Change:** added `test/state-boundary.test.ts` — a real second OS process, a physically copied
  package imported as a second module instance, the shared-symbol protocol guard, and a reload that
  re-reads the ceiling while keeping the session mark — and corrected the README sentence to the
  measured refresh point. No runtime behaviour changed.
- **Why this approach:** a boundary property proven inside one module instance is a statement about
  the test harness, not about the boundary. Spawning a disposable process and importing a copied tree
  is the cheapest real crossing of each boundary. Rejected: a stub module registry and a fake settings
  watcher, which would test the same simulation twice. The FIFO eviction of the 33rd session's "off"
  mark (`MAX_SESSIONS`) silently re-enables the oldest session; it is recorded in the FT-35 design as
  a recommendation, not changed here, because this entry is about evidence, not behaviour.
- **Tested:** `bun test` 147/147 (141 existing + 6 new), `bun run typecheck` rc 0.
- **If reverted:** the README again promises a refresh that does not happen, and the cross-process and
  duplicate-package properties go back to being asserted only by simulation.
