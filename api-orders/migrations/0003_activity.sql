-- Doctor Strange review 12 Dec (finding 3): unfinished orders are wiped after 30 days with no activity.
-- activity_at = last time the order was created or we worked on it (status, preview, pack). Unix ms.
ALTER TABLE orders ADD COLUMN activity_at INTEGER;
UPDATE orders SET activity_at = updated_at WHERE activity_at IS NULL;
