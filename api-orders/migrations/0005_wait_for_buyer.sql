-- Founder 12 Dec (final): a silent buyer is not closed at 30 days.
--  first_look_at:  when the preview was last sent (status set to first_look). Original photos are deleted
--                  30 days after it; the 6-month no-reply close counts from it.
--  close_todo_at:  when the cron emailed support@ "send the closing email from Zoho"; the order is
--                  closed (closed_no_reply, data deleted) 7 days later.
--  alert7_at, alert14_at: when the cron emailed support@ that a received / in_progress order is
--                  7 days old (theme due) and 14 days old (finish it or refund). Never auto-closed.
ALTER TABLE orders ADD COLUMN first_look_at INTEGER;
ALTER TABLE orders ADD COLUMN close_todo_at INTEGER;
ALTER TABLE orders ADD COLUMN alert7_at INTEGER;
ALTER TABLE orders ADD COLUMN alert14_at INTEGER;
UPDATE orders SET first_look_at = COALESCE(activity_at, updated_at) WHERE status = 'first_look';
