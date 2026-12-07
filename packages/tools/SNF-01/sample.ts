const HEADER =
  'START_TIME,END_TIME,WAREHOUSE_ID,WAREHOUSE_NAME,CREDITS_USED,CREDITS_USED_COMPUTE,CREDITS_USED_CLOUD_SERVICES,CREDITS_ATTRIBUTED_COMPUTE_QUERIES';

function meteringSample(): string {
  const rows = [HEADER];
  for (let day = 1; day <= 14; day++) {
    for (let hour = 0; hour < 24; hour++) {
      const start = new Date(Date.UTC(2026, 10, day, hour));
      const end = new Date(Date.UTC(2026, 10, day, hour + 1));
      const append = (id: number, name: string, compute: number, attributed: number | '') => {
        rows.push([start.toISOString(), end.toISOString(), id, name, compute, compute, 0, attributed].join(','));
      };

      const weekday = start.getUTCDay() >= 1 && start.getUTCDay() <= 5;
      if (weekday && hour >= 8 && hour < 18) {
        const variation = (day + hour) % 4 / 4;
        append(1, 'ANALYTICS_WH', 4 + variation, hour < 10 ? 2.75 : 3.5 + variation);
      }
      if (hour >= 1 && hour < 5) {
        const variation = day % 4 / 4;
        append(2, 'NIGHTLY_ETL_WH', 6 + variation, day === 14 && hour >= 3 ? '' : 5.5 + variation);
      }
      // This warehouse stays online, with one small weekday workload.
      append(3, 'SANDBOX_WH', 1, weekday && hour === 14 ? 0.75 : 0);
    }
  }
  return rows.join('\n');
}

export const sample = meteringSample();
