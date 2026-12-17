-- ============================================================
-- PATHFINDER PORTAL — teacher dashboard: stop timing out
--
-- Reported (Dec 2026): several teachers see "canceling statement due to
-- statement timeout" right after marking attendance; it can take 6-10
-- refreshes to get back into the schedule.
--
-- Cause: after every mark the dashboard re-ran FOUR scans of
-- schedule_view at once. The worst was the "Unmarked" tile, which asked
-- schedule_view for every lesson since 1 Oct and filtered in the browser.
-- schedule_view works out each lesson's roster and attendance (through
-- row-level security) for every row it returns, and that range grows by
-- a week every week — so the query keeps getting slower, and when it
-- overlapped the other three the database cancelled one of them. Hence
-- "sometimes fixes itself".
--
-- The page now (a) loads the schedule first and reuses its rows for the
-- Today / This week tiles, (b) retries by itself when a query times out,
-- and (c) asks the database to do the "Unmarked" count — this function.
--
-- No data is changed. The page keeps working (the old way) until this is
-- run, so it is safe to deploy the page first.
--
-- ⚠ RUN ONE STATEMENT AT A TIME and check each result.
-- ============================================================


-- ------------------------------------------------------------
-- 1. The "Unmarked" count, done in the database.
--
-- Same rule as before: a lesson counts if it is not cancelled, has
-- ended, and is not "fully marked" (it has students, and an attendance
-- mark for each). Whoever is actually teaching it counts (the substitute
-- where there is one). It only ever counts the CALLER's own lessons
-- (get_my_teacher_id()), and SECURITY DEFINER keeps it from re-running
-- row-level security on every row — the same pattern as
-- my_owned_occurrence_ids().
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION my_unmarked_lesson_count(
  p_from  date,
  p_today date,
  p_now   time
)
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COUNT(*)::int
  FROM lesson_occurrences lo
  JOIN lessons l ON l.id = lo.lesson_id
  CROSS JOIN LATERAL (
    SELECT COUNT(*) AS n
    FROM lesson_students x
    WHERE x.lesson_id = l.id
      AND (x.added_for_occurrence_id IS NULL OR x.added_for_occurrence_id = lo.id)
  ) roster
  CROSS JOIN LATERAL (
    SELECT COUNT(*) AS n FROM attendance a WHERE a.lesson_occurrence_id = lo.id
  ) att
  WHERE COALESCE(lo.substitute_teacher_id, l.teacher_id) = get_my_teacher_id()
    AND lo.date >= p_from
    AND lo.date <= p_today
    AND lo.status <> 'cancelled'
    AND ( lo.date < p_today
          OR EXTRACT(EPOCH FROM l.start_time) / 60 + l.duration_mins
             <= EXTRACT(EPOCH FROM p_now) / 60 )
    AND NOT (roster.n > 0 AND att.n >= roster.n);
$$;

GRANT EXECUTE ON FUNCTION my_unmarked_lesson_count(date, date, time) TO authenticated;

NOTIFY pgrst, 'reload schema';


-- ------------------------------------------------------------
-- 2. Refresh the planner's statistics. lesson_occurrences, attendance
--    and lesson_students have grown a lot since the last time they were
--    analysed, and the planner picks plans from those numbers. Harmless
--    and quick.
-- ------------------------------------------------------------
ANALYZE lesson_occurrences;

ANALYZE attendance;

ANALYZE lesson_students;

ANALYZE lessons;


-- ============================================================
-- VERIFY — run each separately
-- ============================================================

-- a. The function exists
SELECT proname FROM pg_proc WHERE proname = 'my_unmarked_lesson_count';

-- b. Compare with what the dashboard showed, as one affected teacher.
--    The two numbers should be equal. Put in her user id, today's date
--    and the current time (Sydney), and compare with the old route below.
-- BEGIN;
--   SET LOCAL role TO authenticated;
--   SET LOCAL request.jwt.claims TO '{"sub":"<her-user-id>","role":"authenticated"}';
--   EXPLAIN (ANALYZE, BUFFERS)
--   SELECT my_unmarked_lesson_count('2026-10-01', CURRENT_DATE, LOCALTIME);
-- ROLLBACK;
-- Look at "Execution Time" — it should be a few tens of milliseconds.


-- ============================================================
-- IF IT STILL HAPPENS — find what is actually slow
-- (needs the pg_stat_statements extension, which Supabase has on by
-- default). Run it, and send me the top rows.
-- ============================================================
-- SELECT round(mean_exec_time) AS mean_ms, round(max_exec_time) AS max_ms,
--        calls, left(query, 160) AS query
--   FROM pg_stat_statements
--  ORDER BY total_exec_time DESC
--  LIMIT 15;


-- ============================================================
-- REVERT — nothing depends on it except the dashboard's fast path,
-- which falls back to the old way on its own
-- ============================================================
-- DROP FUNCTION IF EXISTS my_unmarked_lesson_count(date, date, time);
