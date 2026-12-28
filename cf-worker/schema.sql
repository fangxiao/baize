CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL,
  ts INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  event TEXT NOT NULL,
  target TEXT DEFAULT '',
  app_version TEXT DEFAULT '',
  meta TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_events_day ON events(day);
CREATE INDEX IF NOT EXISTS idx_events_event_day ON events(event, day);
CREATE INDEX IF NOT EXISTS idx_events_device_day ON events(device_id, day);
