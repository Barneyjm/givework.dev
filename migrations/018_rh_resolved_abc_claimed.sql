-- 018: Bring the live board in line with the November–December 2026 news.
--
-- The seeders are run by hand and never touch `status`, and deploys only run
-- migrations, so a seed edit alone never reaches production. This applies the
-- same `significance` text the wiki seeder now carries (so a later re-seed is a
-- no-op), and marks the Riemann hypothesis resolved: its Claude-assisted Lean
-- proof was certified by the Lean and Mathlib communities on 2026-11-21.
--
-- abc, Vojta and Bombieri–Lang were only *claimed* on 2026-12-07 (statements,
-- no proof yet), so their status stays as is; only the blurb says "claimed".
--
-- Each UPDATE matches by slug, so on a fresh database (CI, tests) it is a no-op.

UPDATE targets SET significance = 'RESOLVED Nov 2026: Alpöge’s Claude-assisted Lean proof (with GRH for Dirichlet L-functions) was certified by the Lean and Mathlib communities; no human-readable paper or peer review yet. It was the Millennium Prize problem — the exact error term of the prime number theorem.'
 WHERE slug = 'riemann-hypothesis';

UPDATE targets SET status = 'resolved'
 WHERE slug = 'riemann-hypothesis' AND status IN ('open', 'partially_resolved');

UPDATE targets SET significance = 'CLAIMED Dec 2026, unverified: Alpöge and an unnamed colleague announced abc over number fields with Claude; only statements are public so far. A single inequality that would unify Diophantine number theory — Fermat-type equations, Mordell, and dozens more follow from it.'
 WHERE slug = 'abc';

UPDATE targets SET significance = 'CLAIMED Dec 2026, unverified: announced by Alpöge and an unnamed colleague with Claude, statements only so far. The Rosetta stone between value distribution theory and Diophantine geometry — abc and Bombieri–Lang are corollaries.'
 WHERE slug = 'vojta';

UPDATE targets SET significance = 'CLAIMED Dec 2026, unverified: announced as a corollary of a claimed proof of Vojta’s conjecture (statements only so far). Geometry would dictate arithmetic: it implies uniform bounds on rational points of curves.'
 WHERE slug = 'bombieri-lang';
