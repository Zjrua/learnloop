/** 本地日历日期（YYYY-MM-DD）：避免东八区凌晨 00:00–08:00 用 UTC 切日落到前一天。 */
export function localDate(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
