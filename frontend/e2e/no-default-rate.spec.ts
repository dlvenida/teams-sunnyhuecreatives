import { expect, test, type Page, type Route } from "@playwright/test"
import path from "node:path"

const MESSAGE = "Your rate for this client isn't approved yet. Please ask Jane or your PM to approve it in My Rates, then log your hours."
const WARNING = "This log still has $75.00 saved on it. The approved rate is $4.50."

async function installShell(page: Page, role: "admin" | "auditor" | "va") {
  await page.addInitScript((user) => {
    localStorage.setItem("access_token", "test-access")
    localStorage.setItem("refresh_token", "test-refresh")
    localStorage.setItem("auth_user", JSON.stringify(user))
  }, {
    role,
    name: role === "va" ? "Ivory" : role === "admin" ? "Jane" : "Leah",
    userId: "user-1",
    vaId: "va-1",
  })
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })
}

test("a VA without an approved rate cannot save a manual log or a clock-out log", async ({ page }, testInfo) => {
  let logPosts = 0
  let clockOuts = 0
  await installShell(page, "va")
  await page.route("http://localhost:8090/**", async (route) => {
    const url = new URL(route.request().url())
    const pathName = url.pathname
    const method = route.request().method()
    if (pathName === "/profile/photo") return route.fulfill({ status: 404, body: "" })
    if (pathName === "/profile/me") return json(route, { id: "profile", email: "ivory@example.com", role: "va", display_name: "Ivory", has_profile_photo: false, must_change_password: false })
    if (pathName.startsWith("/notifications")) return json(route, { items: [], unread: 0, total: 0 })
    if (pathName === "/settings/display") return json(route, { hide_pricing: false, booking_url: "", booking_hide_pricing: true, default_va_hourly_rate: "3.00" })
    if (pathName === "/va/clients" || pathName === "/clients") return json(route, [{ id: "client-1", name: "Morgan King", billing_type: "hourly", default_rate: null, is_active: true }])
    if (pathName === "/va-rates/mine/for-client/client-1") return json(route, null)
    if (pathName === "/va/month-pay") return json(route, { month_label: "November 2026", month_pay: "0.00", month_hours: "0", period_label: "Nov 1 to Nov 15", period_pay: "0.00", period_hours: "0", currency: "USD" })
    if (pathName === "/va/usd-php-rate") return json(route, { usd_php_rate: null })
    if (pathName === "/dashboard/productivity") return json(route, { va_name: "Ivory", percentage: 0, status: "no_hours", status_label: "No hours yet", summary: "Nothing logged yet.", days_logged: 0, expected_workdays: 5, hours_this_week: "0", tasks_done_this_week: 0, tasks_open: 0, week_start: "2026-11-09", week_end: "2026-11-15", counts: { overdue: 0, due_today: 0, due_soon: 0, pending: 0, timesheet: 0, still_open: 0 }, dues: { overdue: [], due_today: [], due_soon: [], pending: [], timesheets: [] } })
    if (pathName === "/time-clock/current") {
      return json(route, { id: "clock-1", va_id: "va-1", client_id: "client-1", client_name: "Morgan King", status: "running", clock_in: new Date().toISOString(), elapsed_seconds: 600, duration_seconds: null })
    }
    if (pathName === "/time-clock/clock-out" && method === "POST") {
      clockOuts += 1
      return json(route, { detail: MESSAGE }, 400)
    }
    if (pathName === "/va/work-logs" && method === "POST") {
      logPosts += 1
      return json(route, { detail: MESSAGE }, 400)
    }
    return json(route, [])
  })

  await page.goto("/va/time-log")
  await page.locator("select").first().selectOption("client-1")
  await expect(page.getByTestId("rate-not-approved")).toHaveText(MESSAGE)
  await expect(page.getByRole("button", { name: "Submit Entry" })).toBeDisabled()
  expect(logPosts).toBe(0)
  if (testInfo.project.name === "desktop") {
    await page.getByTestId("rate-not-approved").screenshot({ path: "/opt/cursor/artifacts/va-rate-blocked-log.png" })
  }

  await page.goto("/va/time-clock")
  await expect(page.getByTestId("rate-not-approved")).toHaveText(MESSAGE)
  await expect(page.getByRole("button", { name: /Clock Out/ })).toBeDisabled()
  expect(clockOuts).toBe(0)
  if (testInfo.project.name === "desktop") {
    await page.getByTestId("rate-not-approved").screenshot({ path: "/opt/cursor/artifacts/va-rate-blocked-clock.png" })
  }
})

test("a VA with an approved rate saves the log at that rate", async ({ page }) => {
  const posts: unknown[] = []
  const logs: unknown[] = []
  await installShell(page, "va")
  await page.route("http://localhost:8090/**", async (route) => {
    const url = new URL(route.request().url())
    const pathName = url.pathname
    const method = route.request().method()
    if (pathName === "/profile/photo") return route.fulfill({ status: 404, body: "" })
    if (pathName === "/profile/me") return json(route, { id: "profile", email: "ivory@example.com", role: "va", display_name: "Ivory", has_profile_photo: false, must_change_password: false })
    if (pathName.startsWith("/notifications")) return json(route, { items: [], unread: 0, total: 0 })
    if (pathName === "/settings/display") return json(route, { hide_pricing: false, booking_url: "", booking_hide_pricing: true, default_va_hourly_rate: "3.00" })
    if (pathName === "/va/clients") return json(route, [{ id: "client-1", name: "Morgan King", billing_type: "hourly", default_rate: null, is_active: true }])
    if (pathName === "/va-rates/mine/for-client/client-1") return json(route, { id: "rate-1", pay_type: "hourly", currency: "USD", amount: "4.50" })
    if (pathName === "/va/month-pay") return json(route, { month_label: "November 2026", month_pay: "0.00", month_hours: "0", period_label: "Nov 1 to Nov 15", period_pay: "0.00", period_hours: "0", currency: "USD" })
    if (pathName === "/dashboard/productivity") return json(route, { va_name: "Ivory", percentage: 0, status: "no_hours", status_label: "No hours yet", summary: "Nothing logged yet.", days_logged: 0, expected_workdays: 5, hours_this_week: "0", tasks_done_this_week: 0, tasks_open: 0, week_start: "2026-11-09", week_end: "2026-11-15", counts: { overdue: 0, due_today: 0, due_soon: 0, pending: 0, timesheet: 0, still_open: 0 }, dues: { overdue: [], due_today: [], due_soon: [], pending: [], timesheets: [] } })
    if (pathName === "/time-clock/current") return json(route, null)
    if (pathName === "/va/work-logs" && method === "POST") {
      posts.push(route.request().postDataJSON())
      const saved = {
        id: "log-new",
        work_date: "2026-11-04",
        va_id: "va-1",
        client_id: "client-1",
        client_name: "Morgan King",
        task_name: "Inbox triage",
        description_plain: "Sorted the inbox",
        hours: "8.00",
        va_rate: "4.50",
        va_pay: "36.00",
        status: "submitted",
        source: "manual",
        entry_mode: "range",
        start_time: "09:00:00",
        end_time: "17:00:00",
        created_at: "2026-11-04T08:00:00Z",
      }
      logs.unshift(saved)
      return json(route, saved, 201)
    }
    if (pathName === "/va/work-logs") return json(route, logs)
    return json(route, [])
  })

  await page.goto("/va/time-log")
  await page.locator("select").first().selectOption("client-1")
  await expect(page.getByTestId("rate-not-approved")).toHaveCount(0)
  await page.getByPlaceholder("e.g. 2027 Calendar Graphic Draft").fill("Inbox triage")
  await page.locator("[contenteditable='true']").click()
  await page.locator("[contenteditable='true']").pressSequentially("Sorted the inbox")
  await page.getByRole("button", { name: "Submit Entry" }).click()
  await expect.poll(() => posts.length).toBe(1)
  const sent = posts[0] as { va_rate?: string; hourly_rate?: string }
  expect(sent.va_rate).toBeUndefined()
  expect(sent.hourly_rate).toBeUndefined()
  await expect(page.getByText("$4.50").first()).toBeVisible()
})

function payrollFixture(showMoney: boolean) {
  return {
    period_start: "2026-11-01",
    period_end: "2026-11-15",
    total_php: showMoney ? "0.00" : null,
    total_usd: showMoney ? "9.00" : null,
    total_hours: "2.00",
    total_pending_hours: "0",
    vas: [{
      va_id: "va-1",
      va_name: "Ivory",
      currency: "USD",
      total_hours: "2.00",
      total_pay: showMoney ? "9.00" : null,
      entry_count: 1,
      days_worked: 1,
      avg_hours_per_day: "2.00",
      clock_hours: "0",
      manual_hours: "2.00",
      tasks_done: 0,
      pending_hours: "0",
      pending_count: 0,
      timesheet_submitted: true,
      timesheet_status: "submitted",
      timesheet_id: "sheet-1",
      is_paid: false,
      by_client: [],
      daily: [],
      entries: [{
        id: "log-old",
        work_date: "2026-11-04",
        client_name: "Morgan King",
        description: "Saved before the rate was read again",
        hours: "2.00",
        task_name: "Inbox triage",
        source: "manual",
        status: "approved",
        entry_mode: "duration",
        ...(showMoney ? { rate: "4.50", pay: "9.00", rate_warning: WARNING } : {}),
      }],
    }],
  }
}

async function installPayroll(page: Page, role: "admin" | "auditor") {
  const showMoney = role === "admin"
  await installShell(page, role)
  await page.route("http://localhost:8090/**", async (route) => {
    const url = new URL(route.request().url())
    const pathName = url.pathname
    if (pathName === "/profile/photo") return route.fulfill({ status: 404, body: "" })
    if (pathName === "/profile/me") return json(route, { id: "profile", email: "jane@example.com", role, display_name: role === "admin" ? "Jane" : "Leah", has_profile_photo: false, must_change_password: false })
    if (pathName.startsWith("/notifications")) return json(route, { items: [], unread: 0, total: 0 })
    if (pathName === "/settings/display") return json(route, { hide_pricing: false, booking_url: "", booking_hide_pricing: true, default_va_hourly_rate: "3.00" })
    if (pathName === "/settings") return json(route, { company_name: "Sunny Hue Creatives", principal_name: "Jane", location: "", wise_email: "", paypal_email: "", hide_pricing: false, booking_url: "", booking_hide_pricing: true, default_va_hourly_rate: "3.00" })
    if (pathName === "/payroll/calculate") return json(route, payrollFixture(showMoney))
    if (pathName === "/payroll/timesheets" && url.searchParams.get("status_filter") === "submitted") {
      return json(route, [{ id: "sheet-1", va_id: "va-1", va_name: "Ivory", period_start: "2026-11-01", period_end: "2026-11-15", status: "submitted", total_hours: "2.00", entry_count: 1 }])
    }
    if (pathName === "/payroll/timesheets/sheet-1/entries") {
      return json(route, {
        timesheet: { id: "sheet-1", va_id: "va-1", va_name: "Ivory", period_start: "2026-11-01", period_end: "2026-11-15", status: "submitted", entry_count: 1, total_hours: "2.00" },
        entries: [{
          id: "log-old",
          work_date: "2026-11-04",
          client_name: "Morgan King",
          project_name: "Operations",
          task_name: "Inbox triage",
          description: "Saved before the rate was read again",
          hours: "2.00",
          source: "manual",
          status: "approved",
          entry_mode: "duration",
          attachments: [],
          ...(showMoney ? { va_rate: "4.50", va_pay: "9.00", rate_warning: WARNING } : {}),
        }],
      })
    }
    if (pathName === "/payroll/payday-rate") return json(route, { usd_php_rate: null })
    if (pathName === "/vas") return json(route, [{ id: "va-1", name: "Ivory", currency: "USD", is_active: true }])
    return json(route, [])
  })
}

test("an admin sees the old $75 warning and a project manager sees no money", async ({ page }, testInfo) => {
  await installPayroll(page, "admin")
  await page.goto("/admin/payroll")
  const warning = page.getByText(WARNING)
  await expect(warning).toBeVisible()
  await expect(page.getByTestId("rate-warning").first()).toContainText("$75.00")
  if (testInfo.project.name === "desktop") {
    const shot = path.join("/opt/cursor/artifacts", "admin-rate-warning.png")
    await warning.screenshot({ path: shot })
  }

  await installPayroll(page, "auditor")
  await page.goto("/admin/payroll")
  await expect(page.getByRole("button", { name: "View timesheet for Ivory" })).toBeVisible()
  await expect(page.getByTestId("rate-warning")).toHaveCount(0)
  await expect(page.getByText("$75.00")).toHaveCount(0)
  await expect(page.getByText("$4.50")).toHaveCount(0)
  await expect(page.getByText("$9.00")).toHaveCount(0)
})
