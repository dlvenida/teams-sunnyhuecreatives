import path from "node:path"
import { expect, test, type Page, type Route } from "@playwright/test"

function json(route: Route, body: unknown) {
  return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) })
}

const PEOPLE = [
  { vaId: "va-dave", sheetId: "sheet-dave", name: "Dave Cruz", task: "Dave roster check", client: "North Client" },
  { vaId: "va-ivory", sheetId: "sheet-ivory", name: "Ivory Dela Pena", task: "Ivory client recap", client: "Morgan King" },
  { vaId: "va-kyla", sheetId: "sheet-kyla", name: "Kyla Santos", task: "Kyla story edits", client: "South Client" },
]

function person(item: (typeof PEOPLE)[number]) {
  return {
    va_id: item.vaId,
    va_name: item.name,
    currency: "USD",
    total_hours: "4.00",
    total_pay: "18.00",
    entry_count: 1,
    days_worked: 1,
    avg_hours_per_day: "4.00",
    clock_hours: "0",
    manual_hours: "4.00",
    tasks_done: 0,
    pending_hours: "0",
    pending_count: 0,
    timesheet_submitted: true,
    timesheet_status: "submitted",
    timesheet_id: item.sheetId,
    is_paid: false,
    daily: [],
    by_client: [],
    entries: [{
      id: `pay-${item.vaId}`,
      work_date: "2026-11-18",
      client_name: item.client,
      description: item.task,
      task_name: item.task,
      hours: "4.00",
      rate: "4.50",
      pay: "18.00",
      currency: "USD",
      source: "manual",
      status: "approved",
      entry_mode: "duration",
    }],
  }
}

function sheet(item: (typeof PEOPLE)[number]) {
  return {
    id: item.sheetId,
    va_id: item.vaId,
    va_name: item.name,
    period_start: "2026-11-16",
    period_end: "2026-11-30",
    status: "submitted",
    total_hours: "4.00",
    entry_count: 1,
    submitted_at: item.vaId === "va-dave" ? "2026-11-30T16:00:00Z" : "2026-11-30T12:00:00Z",
  }
}

function review(item: (typeof PEOPLE)[number]) {
  return {
    timesheet: {
      id: item.sheetId,
      va_id: item.vaId,
      va_name: item.name,
      period_start: "2026-11-16",
      period_end: "2026-11-30",
      status: "submitted",
      entry_count: 1,
      total_hours: "4.00",
    },
    entries: [{
      id: `log-${item.vaId}`,
      work_date: "2026-11-18",
      client_name: item.client,
      project_name: "Operations",
      task_name: item.task,
      description: item.task,
      hours: "4.00",
      source: "manual",
      status: "submitted",
      entry_mode: "duration",
      attachments: [],
    }],
    is_paid: false,
  }
}

async function install(page: Page) {
  const approved: string[] = []
  const entryCalls: string[] = []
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
      return json(route, {
        period_start: "2026-11-16",
        period_end: "2026-11-30",
        total_php: "0.00",
        total_usd: "54.00",
        total_hours: "12.00",
        total_pending_hours: "0",
        vas: PEOPLE.map(person),
      })
    }
    if (pathName === "/payroll/timesheets" && url.searchParams.get("status_filter") === "submitted") {
      return json(route, PEOPLE.map(sheet))
    }
    const entry = pathName.match(/^\/payroll\/timesheets\/([^/]+)\/entries$/)
    if (entry && method === "GET") {
      entryCalls.push(pathName)
      const item = PEOPLE.find((row) => row.sheetId === entry[1])
      if (!item) return route.fulfill({ status: 404, body: "missing" })
      return json(route, review(item))
    }
    const approve = pathName.match(/^\/payroll\/timesheets\/([^/]+)\/review$/)
    if (approve && method === "POST") {
      approved.push(approve[1])
      return json(route, { id: approve[1], status: "reviewed" })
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
    if (pathName === "/payroll/runs") return json(route, [])
    if (pathName === "/vas") return json(route, PEOPLE.map((item) => ({ id: item.vaId, name: item.name, currency: "USD", is_active: true })))
    if (pathName === "/time-clock/current" || pathName === "/time-clock/live" || pathName === "/time-clock") return json(route, pathName.endsWith("/current") ? null : [])
    if (pathName.startsWith("/notifications")) return json(route, { items: [], unread: 0, total: 0 })
    return json(route, [])
  })
  return { approved, entryCalls }
}

async function expectOnly(page: Page, item: (typeof PEOPLE)[number]) {
  const reviewPanel = page.locator(`#timesheet-${item.sheetId}`)
  await expect(reviewPanel.getByRole("heading", { name: item.name })).toBeVisible()
  await expect(reviewPanel.getByText(item.task).first()).toBeVisible()
  for (const other of PEOPLE) {
    if (other.sheetId === item.sheetId) continue
    await expect(page.getByText(other.task)).toHaveCount(0)
  }
}

test("clicking a VA opens that VA's submitted timesheet", async ({ page }, testInfo) => {
  const { approved, entryCalls } = await install(page)
  await page.goto("/admin/payroll")
  await expect(page.getByText("waiting for review")).toBeVisible()
  await expect(page.getByText("Dave roster check")).toHaveCount(0)
  await expect(page.getByText("Ivory client recap")).toHaveCount(0)
  await expect(page.getByText("Kyla story edits")).toHaveCount(0)

  await page.getByRole("button", { name: "View timesheet for Ivory Dela Pena" }).click()
  await expectOnly(page, PEOPLE[1])
  await expect.poll(() => entryCalls.some((call) => call === "/payroll/timesheets/sheet-ivory/entries")).toBe(true)
  await page.getByRole("button", { name: "Approve timesheet" }).click()
  await expect.poll(() => approved.at(-1)).toBe("sheet-ivory")

  await page.getByRole("button", { name: "Open submitted timesheet for Kyla Santos" }).click()
  await expectOnly(page, PEOPLE[2])
  await expect.poll(() => entryCalls.some((call) => call === "/payroll/timesheets/sheet-kyla/entries")).toBe(true)
  await page.getByRole("button", { name: "Approve timesheet" }).click()
  await expect.poll(() => approved.at(-1)).toBe("sheet-kyla")
  if (testInfo.project.name === "desktop") {
    const opened = page.locator("#timesheet-sheet-kyla")
    await opened.getByRole("heading", { name: "Kyla Santos" }).scrollIntoViewIfNeeded()
    await page.screenshot({ path: path.join("/opt/cursor/artifacts", "timesheet-kyla-opened.png") })
  }

  await page.getByRole("button", { name: "View timesheet for Dave Cruz" }).click()
  await expectOnly(page, PEOPLE[0])
  await page.getByRole("button", { name: "Approve timesheet" }).click()
  await expect.poll(() => approved.at(-1)).toBe("sheet-dave")
  await expect.poll(() => entryCalls.some((call) => call === "/payroll/timesheets/sheet-dave/entries")).toBe(true)
})
