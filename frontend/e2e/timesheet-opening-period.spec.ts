import path from "node:path"
import { expect, test, type Page, type Route } from "@playwright/test"

function json(route: Route, body: unknown) {
  return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) })
}

async function install(page: Page) {
  const calls: { date_from?: string | null; date_to?: string | null; period?: string }[] = []
  await page.addInitScript(() => {
    localStorage.setItem("access_token", "test-access")
    localStorage.setItem("refresh_token", "test-refresh")
    localStorage.setItem("auth_user", JSON.stringify({ role: "admin", name: "Jane", userId: "user-1", vaId: "admin-va" }))
  })
  await page.route("http://localhost:8090/**", async (route) => {
    const url = new URL(route.request().url())
    const pathName = url.pathname
    const method = route.request().method()
    if (pathName === "/profile/photo") return route.fulfill({ status: 404, body: "" })
    if (pathName === "/profile/me") return json(route, { id: "profile", email: "jane@example.com", role: "admin", display_name: "Jane", has_profile_photo: false, must_change_password: false })
    if (pathName === "/payroll/calculate" && method === "POST") {
      const body = route.request().postDataJSON() as { date_from?: string | null; date_to?: string | null; period?: string }
      calls.push(body)
      return json(route, {
        period_start: "2026-11-16",
        period_end: "2026-11-30",
        total_php: "0.00",
        total_usd: "40.50",
        total_hours: "9.00",
        total_pending_hours: "0",
        vas: [{
          va_id: "va-1",
          va_name: "Ivory Dela Pena",
          currency: "USD",
          total_hours: "9.00",
          total_pay: "40.50",
          entry_count: 2,
          days_worked: 2,
          avg_hours_per_day: "4.50",
          clock_hours: "0",
          manual_hours: "9.00",
          tasks_done: 0,
          pending_hours: "0",
          pending_count: 0,
          timesheet_submitted: true,
          timesheet_status: "submitted",
          timesheet_id: "sheet-1",
          is_paid: false,
          daily: [],
          by_client: [],
          entries: [
            { id: "log-1", work_date: "2026-11-18", client_name: "Morgan King", description: "Inbox", task_name: "Inbox", hours: "9.00", rate: "4.50", pay: "40.50", currency: "USD", source: "manual", status: "approved", entry_mode: "duration" },
          ],
        }],
      })
    }
    if (pathName === "/payroll/timesheets" && url.searchParams.get("status_filter") === "submitted") {
      return json(route, [{
        id: "sheet-1",
        va_id: "va-1",
        va_name: "Ivory Dela Pena",
        period_start: "2026-11-16",
        period_end: "2026-11-30",
        status: "submitted",
        total_hours: "9.00",
        entry_count: 1,
      }])
    }
    if (pathName === "/payroll/timesheets/sheet-1/entries") {
      return json(route, {
        timesheet: {
          id: "sheet-1",
          va_id: "va-1",
          va_name: "Ivory Dela Pena",
          period_start: "2026-11-16",
          period_end: "2026-11-30",
          status: "submitted",
          entry_count: 1,
          total_hours: "9.00",
        },
        entries: [{
          id: "log-1",
          work_date: "2026-11-18",
          client_name: "Morgan King",
          project_name: "Operations",
          task_name: "Inbox",
          description: "Email and calendar",
          hours: "9.00",
          source: "manual",
          status: "approved",
          entry_mode: "duration",
          attachments: [],
        }],
        is_paid: false,
      })
    }
    if (pathName === "/dashboard/overview") return json(route, {
      role: "admin", today: "2026-12-01", week_start: "2026-11-30", week_end: "2026-12-06",
      counts: { total_tasks: 0, todo: 0, in_progress: 0, in_review: 0, approved: 0, done: 0, blocked: 0, overdue: 0, due_today: 0, unassigned: 0, done_this_week: 0 },
      hours_today: "0", hours_this_week: "0", today_tasks: [], backlog: [], upcoming: [], needs_attention: [], prepare: [], live_clock: [], projects: [], recent_comments: [], team_load: [], tomorrow_tasks: [],
    })
    if (pathName === "/dashboard/summary") return json(route, { pending_logs: [], pending_entries: 0, approved_hours: "0", active_clients: 0, active_vas: 0, total_invoiced: "0", paid_by_clients: "0", total_va_payout: "0", estimated_profit: "0", this_week_va_pay: "0", invoices_issued: 0, hours_by_client: [], va_pay_this_week: [] })
    if (pathName === "/dashboard/productivity/team") return json(route, { counts: { on_track: 0, behind: 0, no_hours: 0 }, members: [] })
    if (pathName === "/settings" || pathName === "/settings/display") {
      return json(route, { company_name: "Sunny Hue Creatives", principal_name: "Jane", location: "", wise_email: "", paypal_email: "", hide_pricing: false, booking_url: "", booking_hide_pricing: true, default_va_hourly_rate: "3.00" })
    }
    if (pathName === "/payroll/payday-rate") return json(route, { period_start: "2026-11-16", period_end: "2026-11-30", usd_php_rate: null, confirmed: false, prefill_rate: null, confirmed_label: null })
    if (pathName === "/vas") return json(route, [{ id: "va-1", name: "Ivory Dela Pena", currency: "USD", is_active: true }])
    if (pathName === "/time-clock/current" || pathName === "/time-clock/live" || pathName === "/time-clock") return json(route, pathName.endsWith("/current") ? null : [])
    if (pathName.startsWith("/notifications")) return json(route, { items: [], unread: 0, total: 0 })
    return json(route, [])
  })
  return calls
}

test("on December 1 in Manila the approval view opens on November 16 to 30", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "The clock is set inside the test")
  await page.clock.install({ time: new Date("2026-12-01T00:34:00+08:00") })
  const calls = await install(page)
  await page.goto("/admin/payroll")
  const waiting = page.getByText("waiting for review")
  await waiting.scrollIntoViewIfNeeded()
  await expect(waiting).toBeVisible()
  await expect(page.getByRole("heading", { name: "Ivory Dela Pena" })).toBeVisible()
  await expect(page.getByText("Showing the period paid today")).toBeVisible()
  await expect.poll(() => calls.some((call) => call.date_from === "2026-11-16" && call.date_to === "2026-11-30")).toBe(true)
  if (testInfo.project.name === "desktop") {
    await page.screenshot({ path: path.join("/opt/cursor/artifacts", "timesheets-nov-16-30.png") })
  }
})
