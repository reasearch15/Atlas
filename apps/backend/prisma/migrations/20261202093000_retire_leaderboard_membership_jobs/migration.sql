-- Keep historical attempt and error details for incident review.
UPDATE leaderboard_telegram_outbox
SET status = 'CANCELLED', cancelled_at = CURRENT_TIMESTAMP, next_attempt_at = NULL, updated_at = CURRENT_TIMESTAMP
WHERE job_type = 'VERIFY_MEMBERSHIP'
  AND status IN ('QUEUED', 'DISPATCHING', 'RETRY_SCHEDULED');
