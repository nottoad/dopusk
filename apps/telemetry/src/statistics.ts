export type Breakdown = "deployment" | "country" | "connector" | "people" | "grants";

type Statistic = {
  metric: "total" | "daily" | "new" | "version" | Breakdown;
  day: string;
  value: string;
  installations: number;
  total: number;
};

export async function readStatistics(db: D1Database) {
  const { results } = await db
    .prepare(`
    WITH RECURSIVE calendar(day) AS (
      SELECT date('now', '-30 days')
      UNION ALL
      SELECT date(day, '+1 day') FROM calendar WHERE day < date('now', '-1 day')
    ), periods(days) AS (
      VALUES (1), (7), (30)
    ), recent AS MATERIALIZED (
      SELECT installation_id, day, body, country FROM report
      WHERE day >= date('now', '-30 days') AND day < date('now')
    ), installations AS (
      SELECT installation_id, min(day) AS first_day, max(day) AS latest_day
      FROM recent GROUP BY installation_id
    ), latest_reports AS (
      SELECT body, country FROM installations JOIN recent USING (installation_id)
      WHERE day = latest_day
    ), daily AS (
      SELECT day, count(*) AS installations FROM recent GROUP BY day
    ), weeks AS (
      SELECT DISTINCT date(day, 'weekday 0', '-6 days') AS start FROM calendar
    ), first_reports AS (
      SELECT date(first_day, 'weekday 0', '-6 days') AS week, count(*) AS installations
      FROM installations AS seen
      WHERE NOT EXISTS (
        SELECT 1 FROM report
        WHERE installation_id = seen.installation_id AND day < seen.first_day
      )
      GROUP BY week
    ), breakdowns AS (
      SELECT 'deployment' AS metric, json_extract(body, '$.deployment') AS value FROM latest_reports
      UNION ALL SELECT 'country', coalesce(country, 'unknown') FROM latest_reports
      UNION ALL SELECT 'connector', connector.key
        FROM latest_reports, json_each(body, '$.connectors') AS connector WHERE connector.atom <> '0'
      UNION ALL SELECT 'people', json_extract(body, '$.size.people') FROM latest_reports
      UNION ALL SELECT 'grants', json_extract(body, '$.size.activeGrants') FROM latest_reports
    )
    SELECT 'total' AS metric, '' AS day, CAST(days AS TEXT) AS value,
           count(installation_id) AS installations, 0 AS total
    FROM periods LEFT JOIN installations ON latest_day >= date('now', '-' || days || ' days')
    GROUP BY days
    UNION ALL SELECT 'daily', calendar.day, '', coalesce(daily.installations, 0), 0
      FROM calendar LEFT JOIN daily USING (day)
    UNION ALL SELECT 'new', weeks.start, '', coalesce(first_reports.installations, 0), 0
      FROM weeks LEFT JOIN first_reports ON weeks.start = first_reports.week
    UNION ALL SELECT 'version', recent.day, coalesce(json_extract(body, '$.version'), 'unknown'),
                     count(*), daily.installations
      FROM recent JOIN daily USING (day) GROUP BY recent.day, 3
    UNION ALL SELECT metric, '', coalesce(value, 'unknown'), count(*), 0
      FROM breakdowns GROUP BY metric, value
    ORDER BY metric, day DESC, installations DESC, value
  `)
    .all<Statistic>();
  return results;
}

export type SiteStatistic = {
  metric: "page_view" | "demo_screen";
  value: string;
  day1: number;
  day7: number;
  day30: number;
  all_time: number;
};

export async function readSiteStatistics(db: D1Database) {
  const { results } = await db
    .prepare(`
      SELECT
        metric,
        value,
        SUM(CASE WHEN day >= date('now', '-1 days') AND day < date('now') THEN count ELSE 0 END) AS day1,
        SUM(CASE WHEN day >= date('now', '-7 days') AND day < date('now') THEN count ELSE 0 END) AS day7,
        SUM(CASE WHEN day >= date('now', '-30 days') AND day < date('now') THEN count ELSE 0 END) AS day30,
        SUM(count) AS all_time
      FROM site_daily_metric
      WHERE metric IN ('page_view', 'demo_screen')
      GROUP BY metric, value
      ORDER BY metric, day30 DESC, all_time DESC, value
    `)
    .all<SiteStatistic>();
  return results;
}
