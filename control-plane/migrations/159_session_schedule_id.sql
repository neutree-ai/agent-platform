-- Which schedule started a session, so a schedule's runs can be looked up.
-- Set only when `source = 'schedule'`; sessions older than this column stay NULL.
--
-- Deliberately not a foreign key: a session keeps the id of the schedule that
-- started it after that schedule is deleted.
ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS schedule_id uuid;

CREATE INDEX IF NOT EXISTS idx_sessions_schedule
    ON public.sessions (schedule_id, last_active_at DESC) WHERE schedule_id IS NOT NULL;
