-- A creator may own a meeting before joining it. Bind their live identity on
-- join, and replace the grant (including its credential) on each transfer.
ALTER TABLE host_sessions ADD COLUMN participant_identity TEXT;

-- Older schemas permitted duplicate grants. Retain the newest one only.
UPDATE host_sessions SET revoked_at = created_at
WHERE rowid IN (
  SELECT rowid FROM (
    SELECT rowid, row_number() OVER (PARTITION BY meeting_id ORDER BY created_at DESC, rowid DESC) AS position
    FROM host_sessions WHERE revoked_at IS NULL
  ) WHERE position > 1
);
CREATE UNIQUE INDEX one_current_meeting_host ON host_sessions(meeting_id) WHERE revoked_at IS NULL;
