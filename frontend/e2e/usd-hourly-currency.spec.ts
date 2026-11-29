import path from "node:path"
import { expect, test, type Page, type Route } from "@playwright/test"

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })
}

const francisLines = [
  { id: "a", work_date: "2026-11-10", hours: "0.22", pay: "0.77" },
  { id: "b", work_date: "2026-11-11", hours: "1.25", pay: "4.38" },
  { id: "c", work_date: "2026-11-12", hours: "1.03", pay: "3.61" },
  { id: "d", work_date: "2026-11-17", hours: "1.70", pay: "5.95" },
  { id: "e", work_date: "2026-11-18", hours: "0.73", pay: "2.56" },
]

function entry(line: (typeof francisLines)[number], currency: "USD" | "PHP") {
  return {
    id: line.id,
    work_date: line.work_date,
    client_name: currency === "USD" ? "Lindsey Mangold" : "Local Client",
    description: "Client work",
    task_name: "Inbox",
    hours: line.hours,
    rate: currency === "USD" ? "3.50" : "120.00",
    pay: currency === "USD" ? line.pay : "240.00",
    currency,
    source: "manual",
    status: "approved",
    entry_mode: "duration",
  }
}

function person(name: string, currency: "USD" | "PHP", profile: "USD" | "PHP") {
  const lines = currency === "USD" ? francisLines.map((line) => entry(line, "USD")) : [entry({ id: "php", work_date: "2026-11-10", hours: "2.00", pay: "240.00" }, "PHP")]
  const total = currency === "USD" ? "17.27" : "240.00"
  return {
    va_id: currency === "USD" ? "francis" : "mara",
    va_name: name,
    currency: profile,
    total_hours: currency === "USD" ? "4.93" : "2.00",
    total_pay: total,
    entry_count: lines.length,
    days_worked: lines.length,
    avg_hours_per_day: "1.00",
    clock_hours: "0",
    manual_hours: currency === "USD" ? "4.93" : "2.00",
    tasks_done: 0,
    pending_hours: "0",
    pending_count: 0,
    timesheet_submitted: true,
    timesheet_status: "reviewed",
    timesheet_id: currency === "USD" ? "sheet-francis" : "sheet-mara",
    is_paid: false,
    daily: [],
    by_client: [{
      label: currency === "USD" ? "Lindsey Mangold" : "Local Client",
      hours: currency === "USD" ? "4.93" : "2.00",
      pay: total,
      rate: currency === "USD" ? "3.50" : "120.00",
      pay_type: "hourly",
      currency,
    }],
    entries: lines,
  }
}

async function openPayroll(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem("access_token", "test-access")
    localStorage.setItem("refresh_token", "test-refresh")
    localStorage.setItem("auth_user", JSON.stringify({ role: "admin", name: "Jane", userId: "user-1", vaId: "admin-va" }))
  })
  await page.route("http://localhost:8090/**", async (route) => {
    const url = new URL(route.request().url())
    const pathName = url.pathname
    if (pathName === "/profile/photo") return route.fulfill({ status: 404, body: "" })
    if (pathName === "/profile/me") return json(route, { id: "profile", email: "jane@example.com", role: "admin", display_name: "Jane", has_profile_photo: false, must_change_password: false })
    if (pathName.startsWith("/notifications")) return json(route, { items: [], unread: 0, total: 0 })
    if (pathName === "/settings" || pathName === "/settings/display") {
      return json(route, { company_name: "Sunny Hue Creatives", principal_name: "Jane", location: "Dumaguete City, Philippines", wise_email: "", paypal_email: "", hide_pricing: false, booking_url: "", booking_hide_pricing: true, default_va_hourly_rate: "3.00" })
    }
    if (pathName === "/payroll/calculate") {
      return json(route, {
        period_start: "2026-11-09",
        period_end: "2026-11-29",
        total_php: "240.00",
        total_usd: "17.27",
        total_hours: "6.93",
        total_pending_hours: "0",
        vas: [
          person("Francis Kyle Somoza Bulabon", "USD", "USD"),
          person("Mara Hourly", "PHP", "PHP"),
        ],
      })
    }
    if (pathName === "/payroll/timesheets") return json(route, [])
    if (pathName === "/payroll/payday-rate") return json(route, { usd_php_rate: null })
    if (pathName === "/vas") return json(route, [])
    return json(route, [])
  })
  await page.goto("/admin/payroll")
}

test("a dollar hourly rate shows $ on the by-week timesheet, payroll, and payslip", async ({ page }, testInfo) => {
  await openPayroll(page)
  await expect(page.getByText("$17.27").first()).toBeVisible()
  await page.getByRole("button", { name: "View timesheet for Francis Kyle Somoza Bulabon" }).click()
  const detail = page.locator("#va-week-detail")
  await expect(detail.getByText("Lindsey Mangold").first()).toBeVisible()
  await expect(detail.getByText("$3.50").first()).toBeVisible()
  await expect(detail.getByText("$17.27")).toBeVisible()
  await expect(detail.getByText("₱3.50")).toHaveCount(0)
  await expect(detail.getByText("₱17.27")).toHaveCount(0)
  if (testInfo.project.name === "desktop") {
    await detail.screenshot({ path: path.join("/opt/cursor/artifacts", "francis-timesheet-dollars.png") })
  }
  await page.getByRole("button", { name: "Payslip" }).first().click()
  const frame = page.frameLocator("iframe")
  await expect(frame.getByText("$3.50").first()).toBeVisible()
  await expect(frame.getByText("₱3.50")).toHaveCount(0)
})

test("a peso hourly rate still shows the peso sign", async ({ page }) => {
  await openPayroll(page)
  await page.getByRole("button", { name: "View timesheet for Mara Hourly" }).click()
  const detail = page.locator("#va-week-detail")
  await expect(detail.getByText("₱120.00").first()).toBeVisible()
  await expect(detail.getByText("₱240.00").first()).toBeVisible()
  await expect(detail.getByText("$120.00")).toHaveCount(0)
})
