CREATE TABLE IF NOT EXISTS site_daily_metric (
  day TEXT NOT NULL,
  metric TEXT NOT NULL,
  value TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (day, metric, value)
) WITHOUT ROWID;
