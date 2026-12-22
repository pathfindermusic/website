-- ============================================================
-- PATHFINDER PORTAL — row-level security: stop re-running the helper
-- functions on every row
--
-- Why: EXPLAIN ANALYZE of schedule_view as a signed-in admin took
-- ~1,770 ms (the same query without row-level security: 20 ms). Nearly
-- all of it was two passes over the 582-row lessons table, where the
-- lessons security rule calls get_my_role(), get_my_teacher_id(),
-- get_my_student_id(), my_lesson_ids() and my_covered_lesson_ids() FOR
-- EVERY ROW — and the admin test is the LAST of them, so an admin pays
-- for all the others first. The students, attendance, lesson_notes and
-- lesson_occurrences rules do the same. The cost grows with every
-- lesson and student added, which is why the timeouts keep returning.
--
-- Fix: the standard Supabase one — wrap each helper call as
-- (SELECT fn()). Postgres then evaluates it ONCE per query instead of
-- once per row. Nothing about WHO can see or change WHAT is altered; the
-- expressions are identical apart from the wrapping (the array helpers
-- are also cast ::uuid[] so "= ANY(...)" keeps its array meaning).
--
-- Uses ALTER POLICY, so every policy stays in place the whole time — there
-- is no moment when a table is unprotected. The whole script is one
-- transaction: if any statement fails, none of it is applied. Run it as a
-- WHOLE, outside busy lesson times (it takes a brief lock on each table).
--
-- Tested on a local copy (admin, three teachers incl. substitutes, six
-- students, and a user with no role): identical rows visible and the same
-- attendance rows updatable before and after. With slowed-down helper
-- functions, reading 240 lesson occurrences as an admin went from over 30
-- seconds (cancelled) to 0.3 seconds.
--
-- Not changed: the profiles policies. One of them ("Authenticated users can
-- search profiles by email") ends in "OR true", so every signed-in user can
-- already read every profile; that is intentional-looking but worth knowing.
-- ============================================================

BEGIN;

ALTER POLICY "Teacher marks attendance for own lessons" ON attendance
  USING (lesson_occurrence_id = ANY ((SELECT my_owned_occurrence_ids())::uuid[]))
  WITH CHECK (lesson_occurrence_id = ANY ((SELECT my_owned_occurrence_ids())::uuid[]));

ALTER POLICY "admins manage attendance" ON attendance
  USING ((SELECT get_my_role()) = ANY (ARRAY['superuser'::text, 'admin'::text]))
  WITH CHECK ((SELECT get_my_role()) = ANY (ARRAY['superuser'::text, 'admin'::text]));

ALTER POLICY "student_reads_own_attendance" ON attendance
  USING (student_id IN ( SELECT students.id FROM students WHERE (students.user_id = (SELECT auth.uid()))));

ALTER POLICY "teacher_marks_covered_attendance" ON attendance
  USING (lesson_occurrence_id = ANY ((SELECT my_covered_occurrence_ids())::uuid[]))
  WITH CHECK (lesson_occurrence_id = ANY ((SELECT my_covered_occurrence_ids())::uuid[]));

ALTER POLICY "Admin and superuser read all notes" ON lesson_notes
  USING ((SELECT get_my_role()) = ANY (ARRAY['superuser'::text, 'admin'::text]));

ALTER POLICY "Student reads own lesson notes" ON lesson_notes
  USING (lesson_occurrence_id IN ( SELECT lo.id FROM (lesson_occurrences lo JOIN lessons l ON ((l.id = lo.lesson_id))) WHERE (l.student_id = (SELECT get_my_student_id()))));

ALTER POLICY "Teacher manages own notes" ON lesson_notes
  USING (teacher_id = (SELECT get_my_teacher_id()));

ALTER POLICY "student_reads_own_notes" ON lesson_notes
  USING (lesson_occurrence_id IN ( SELECT lesson_occurrences.id FROM lesson_occurrences WHERE (lesson_occurrences.lesson_id = ANY ((SELECT my_lesson_ids())::uuid[]))));

ALTER POLICY "teacher_reads_covered_notes" ON lesson_notes
  USING (lesson_occurrence_id IN ( SELECT lo.id FROM lesson_occurrences lo WHERE (lo.lesson_id = ANY ((SELECT my_covered_lesson_ids())::uuid[]))));

ALTER POLICY "teacher_updates_covered_notes" ON lesson_notes
  USING (lesson_occurrence_id = ANY ((SELECT my_covered_occurrence_ids())::uuid[]))
  WITH CHECK (lesson_occurrence_id = ANY ((SELECT my_covered_occurrence_ids())::uuid[]));

ALTER POLICY "teacher_writes_covered_notes" ON lesson_notes
  WITH CHECK (lesson_occurrence_id = ANY ((SELECT my_covered_occurrence_ids())::uuid[]));

ALTER POLICY "Admin and superuser manage all occurrences" ON lesson_occurrences
  USING ((SELECT get_my_role()) = ANY (ARRAY['superuser'::text, 'admin'::text]));

ALTER POLICY "Student views own lesson occurrences" ON lesson_occurrences
  USING (lesson_id IN ( SELECT lessons.id FROM lessons WHERE (lessons.student_id = (SELECT get_my_student_id()))));

ALTER POLICY "Teacher views and updates own lesson occurrences" ON lesson_occurrences
  USING (lesson_id IN ( SELECT lessons.id FROM lessons WHERE (lessons.teacher_id = (SELECT get_my_teacher_id()))));

ALTER POLICY "student_reads_own_occurrences" ON lesson_occurrences
  USING (lesson_id = ANY ((SELECT my_lesson_ids())::uuid[]));

ALTER POLICY "teacher_reads_covered_occurrences" ON lesson_occurrences
  USING (lesson_id = ANY ((SELECT my_covered_lesson_ids())::uuid[]));

ALTER POLICY "Admin and superuser manage all lesson_students" ON lesson_students
  USING ((SELECT get_my_role()) = ANY (ARRAY['superuser'::text, 'admin'::text]));

ALTER POLICY "Student views own lesson memberships" ON lesson_students
  USING (student_id = (SELECT get_my_student_id()));

ALTER POLICY "Teacher views own lesson students" ON lesson_students
  USING (lesson_id IN ( SELECT lessons.id FROM lessons WHERE (lessons.teacher_id = (SELECT get_my_teacher_id()))));

ALTER POLICY "teacher_reads_covered_lesson_students" ON lesson_students
  USING (lesson_id = ANY ((SELECT my_covered_lesson_ids())::uuid[]));

ALTER POLICY "Admin and superuser manage all lessons" ON lessons
  USING ((SELECT get_my_role()) = ANY (ARRAY['superuser'::text, 'admin'::text]));

ALTER POLICY "Student views own lessons" ON lessons
  USING (student_id = (SELECT get_my_student_id()));

ALTER POLICY "Teacher views own lessons" ON lessons
  USING (teacher_id = (SELECT get_my_teacher_id()));

ALTER POLICY "student_reads_own_lessons" ON lessons
  USING (id = ANY ((SELECT my_lesson_ids())::uuid[]));

ALTER POLICY "teacher_reads_covered_lessons" ON lessons
  USING (id = ANY ((SELECT my_covered_lesson_ids())::uuid[]));

ALTER POLICY "Admins and superuser manage all students" ON students
  USING ((SELECT get_my_role()) = ANY (ARRAY['superuser'::text, 'admin'::text]))
  WITH CHECK ((SELECT get_my_role()) = ANY (ARRAY['superuser'::text, 'admin'::text]));

ALTER POLICY "Students view own record" ON students
  USING (user_id = (SELECT auth.uid()));

ALTER POLICY "Teacher reads own students" ON students
  USING (id IN ( SELECT ls.student_id FROM (lesson_students ls JOIN lessons l ON ((l.id = ls.lesson_id))) WHERE (l.teacher_id = (SELECT get_my_teacher_id()))));

ALTER POLICY "teacher_reads_covered_students" ON students
  USING (id = ANY ((SELECT my_covered_student_ids())::uuid[]));

ALTER POLICY "Only superuser can insert/update/delete studios" ON studios
  USING ((SELECT get_my_role()) = 'superuser'::text);

ALTER POLICY "Superuser and admin can view studios" ON studios
  USING ((SELECT get_my_role()) = ANY (ARRAY['superuser'::text, 'admin'::text, 'teacher'::text, 'student'::text]));

ALTER POLICY "Admins and superuser can view and manage all teachers" ON teachers
  USING ((SELECT get_my_role()) = ANY (ARRAY['superuser'::text, 'admin'::text]));

ALTER POLICY "Students can view teachers (name only via join)" ON teachers
  USING ((SELECT get_my_role()) = 'student'::text);

ALTER POLICY "Teachers can view their own record" ON teachers
  USING (user_id = (SELECT auth.uid()));

ALTER POLICY "teacher_reads_covered_original_teacher" ON teachers
  USING (id = ANY ((SELECT my_covered_original_teacher_ids())::uuid[]));

COMMIT;


-- ============================================================
-- VERIFY (run each separately)
-- ============================================================
-- a. Re-run the EXPLAIN as an admin (put an admin's user id in). Execution
--    Time should drop from ~1,770 ms to well under 100 ms.
-- BEGIN;
-- SET LOCAL role TO authenticated;
-- SET LOCAL request.jwt.claims TO '{"sub":"<admin-user-id>","role":"authenticated"}';
-- EXPLAIN (ANALYZE, BUFFERS)
-- SELECT * FROM schedule_view
--  WHERE date >= '2026-12-01' AND date <= '2026-12-31'
--    AND lesson_id IN ('46c459b8-2fca-4e57-abbb-9a41f0e30396',
--                      'e74a7c2c-487c-4268-9e03-19052684430a',
--                      'c10cdf38-b68c-42a5-8fb8-4e7ae49bb38a');
-- ROLLBACK;
--
-- b. Then check the site as each kind of user: an admin (Lessons, Students,
--    Tasks), a teacher (My Schedule, mark an attendance), and — if you have
--    a test login — a student (their own lessons only).


-- ============================================================
-- REVERT — puts every policy back exactly as it was
-- ============================================================
/*
BEGIN;

ALTER POLICY "Teacher marks attendance for own lessons" ON attendance
  USING (lesson_occurrence_id = ANY (my_owned_occurrence_ids()))
  WITH CHECK (lesson_occurrence_id = ANY (my_owned_occurrence_ids()));

ALTER POLICY "admins manage attendance" ON attendance
  USING (get_my_role() = ANY (ARRAY['superuser'::text, 'admin'::text]))
  WITH CHECK (get_my_role() = ANY (ARRAY['superuser'::text, 'admin'::text]));

ALTER POLICY "student_reads_own_attendance" ON attendance
  USING (student_id IN ( SELECT students.id FROM students WHERE (students.user_id = auth.uid())));

ALTER POLICY "teacher_marks_covered_attendance" ON attendance
  USING (lesson_occurrence_id = ANY (my_covered_occurrence_ids()))
  WITH CHECK (lesson_occurrence_id = ANY (my_covered_occurrence_ids()));

ALTER POLICY "Admin and superuser read all notes" ON lesson_notes
  USING (get_my_role() = ANY (ARRAY['superuser'::text, 'admin'::text]));

ALTER POLICY "Student reads own lesson notes" ON lesson_notes
  USING (lesson_occurrence_id IN ( SELECT lo.id FROM (lesson_occurrences lo JOIN lessons l ON ((l.id = lo.lesson_id))) WHERE (l.student_id = get_my_student_id())));

ALTER POLICY "Teacher manages own notes" ON lesson_notes
  USING (teacher_id = get_my_teacher_id());

ALTER POLICY "student_reads_own_notes" ON lesson_notes
  USING (lesson_occurrence_id IN ( SELECT lesson_occurrences.id FROM lesson_occurrences WHERE (lesson_occurrences.lesson_id = ANY (my_lesson_ids()))));

ALTER POLICY "teacher_reads_covered_notes" ON lesson_notes
  USING (lesson_occurrence_id IN ( SELECT lo.id FROM lesson_occurrences lo WHERE (lo.lesson_id = ANY (my_covered_lesson_ids()))));

ALTER POLICY "teacher_updates_covered_notes" ON lesson_notes
  USING (lesson_occurrence_id = ANY (my_covered_occurrence_ids()))
  WITH CHECK (lesson_occurrence_id = ANY (my_covered_occurrence_ids()));

ALTER POLICY "teacher_writes_covered_notes" ON lesson_notes
  WITH CHECK (lesson_occurrence_id = ANY (my_covered_occurrence_ids()));

ALTER POLICY "Admin and superuser manage all occurrences" ON lesson_occurrences
  USING (get_my_role() = ANY (ARRAY['superuser'::text, 'admin'::text]));

ALTER POLICY "Student views own lesson occurrences" ON lesson_occurrences
  USING (lesson_id IN ( SELECT lessons.id FROM lessons WHERE (lessons.student_id = get_my_student_id())));

ALTER POLICY "Teacher views and updates own lesson occurrences" ON lesson_occurrences
  USING (lesson_id IN ( SELECT lessons.id FROM lessons WHERE (lessons.teacher_id = get_my_teacher_id())));

ALTER POLICY "student_reads_own_occurrences" ON lesson_occurrences
  USING (lesson_id = ANY (my_lesson_ids()));

ALTER POLICY "teacher_reads_covered_occurrences" ON lesson_occurrences
  USING (lesson_id = ANY (my_covered_lesson_ids()));

ALTER POLICY "Admin and superuser manage all lesson_students" ON lesson_students
  USING (get_my_role() = ANY (ARRAY['superuser'::text, 'admin'::text]));

ALTER POLICY "Student views own lesson memberships" ON lesson_students
  USING (student_id = get_my_student_id());

ALTER POLICY "Teacher views own lesson students" ON lesson_students
  USING (lesson_id IN ( SELECT lessons.id FROM lessons WHERE (lessons.teacher_id = get_my_teacher_id())));

ALTER POLICY "teacher_reads_covered_lesson_students" ON lesson_students
  USING (lesson_id = ANY (my_covered_lesson_ids()));

ALTER POLICY "Admin and superuser manage all lessons" ON lessons
  USING (get_my_role() = ANY (ARRAY['superuser'::text, 'admin'::text]));

ALTER POLICY "Student views own lessons" ON lessons
  USING (student_id = get_my_student_id());

ALTER POLICY "Teacher views own lessons" ON lessons
  USING (teacher_id = get_my_teacher_id());

ALTER POLICY "student_reads_own_lessons" ON lessons
  USING (id = ANY (my_lesson_ids()));

ALTER POLICY "teacher_reads_covered_lessons" ON lessons
  USING (id = ANY (my_covered_lesson_ids()));

ALTER POLICY "Admins and superuser manage all students" ON students
  USING (get_my_role() = ANY (ARRAY['superuser'::text, 'admin'::text]))
  WITH CHECK (get_my_role() = ANY (ARRAY['superuser'::text, 'admin'::text]));

ALTER POLICY "Students view own record" ON students
  USING (user_id = auth.uid());

ALTER POLICY "Teacher reads own students" ON students
  USING (id IN ( SELECT ls.student_id FROM (lesson_students ls JOIN lessons l ON ((l.id = ls.lesson_id))) WHERE (l.teacher_id = get_my_teacher_id())));

ALTER POLICY "teacher_reads_covered_students" ON students
  USING (id = ANY (my_covered_student_ids()));

ALTER POLICY "Only superuser can insert/update/delete studios" ON studios
  USING (get_my_role() = 'superuser'::text);

ALTER POLICY "Superuser and admin can view studios" ON studios
  USING (get_my_role() = ANY (ARRAY['superuser'::text, 'admin'::text, 'teacher'::text, 'student'::text]));

ALTER POLICY "Admins and superuser can view and manage all teachers" ON teachers
  USING (get_my_role() = ANY (ARRAY['superuser'::text, 'admin'::text]));

ALTER POLICY "Students can view teachers (name only via join)" ON teachers
  USING (get_my_role() = 'student'::text);

ALTER POLICY "Teachers can view their own record" ON teachers
  USING (user_id = auth.uid());

ALTER POLICY "teacher_reads_covered_original_teacher" ON teachers
  USING (id = ANY (my_covered_original_teacher_ids()));

COMMIT;
*/
