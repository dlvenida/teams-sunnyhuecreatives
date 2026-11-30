import { localISODate } from "@/lib/utils"

export type HalfMonth = "first_half" | "second_half"

/** Calendar date in Asia/Manila, as a local Date whose year/month/day match Manila. */
export function manilaCalendarDate(now = new Date()): Date {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now)
  const year = Number(parts.find((part) => part.type === "year")?.value)
  const month = Number(parts.find((part) => part.type === "month")?.value)
  const day = Number(parts.find((part) => part.type === "day")?.value)
  return new Date(year, month - 1, day)
}

/**
 * What the approval page should open on.
 * On the 1st in Manila, the new 1st-15th period is empty and the 16th-end
 * that is paid today is still last month. Open that period.
 */
export function approvalOpeningWindow(now = new Date()): { period: string; from: string; to: string } {
  const today = manilaCalendarDate(now)
  if (today.getDate() !== 1) return { period: "this_month", from: "", to: "" }
  const end = new Date(today.getFullYear(), today.getMonth(), 0)
  const start = new Date(end.getFullYear(), end.getMonth(), 16)
  return { period: "custom", from: localISODate(start), to: localISODate(end) }
}

/** 1st-15th or 16th through the last day of the current Manila month. */
export function halfMonthRange(which: HalfMonth, now = new Date()): { from: string; to: string } {
  const today = manilaCalendarDate(now)
  const year = today.getFullYear()
  const month = today.getMonth()
  if (which === "first_half") {
    return {
      from: localISODate(new Date(year, month, 1)),
      to: localISODate(new Date(year, month, 15)),
    }
  }
  return {
    from: localISODate(new Date(year, month, 16)),
    to: localISODate(new Date(year, month + 1, 0)),
  }
}
