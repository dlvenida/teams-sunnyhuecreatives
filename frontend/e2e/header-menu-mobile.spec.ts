import path from "node:path"
import { expect, test, type Locator, type Page, type Route } from "@playwright/test"

const NOTE = "An amber banner will let you exit back to Admin at any time."
const WIDTHS = [320, 375, 390, 430]

function json(route: Route, body: unknown) {
  return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) })
}

async function install(page: Page) {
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
    if (pathName === "/auth/users") return json(route, [
      { id: "va-1", name: "Ivory Dela Pena", email: "ivory@example.com", role: "va", is_active: true },
      { id: "va-2", name: "Francis Kyle Somoza Bulabon", email: "francis@example.com", role: "va", is_active: true },
    ])
    if (pathName === "/time-clock/current") return json(route, null)
    if (pathName === "/time-clock/live") return json(route, [
      { id: "run", va_name: "Ivory Dela Pena", status: "running", elapsed_seconds: 90, client_name: "Lindsey Mangold", task_title: "Inbox", clock_in: "2026-11-18T01:00:00Z" },
      { id: "pause", va_name: "Francis Kyle Somoza Bulabon", status: "paused", elapsed_seconds: 40, client_name: "Lindsey Mangold", task_title: "Calendar", clock_in: "2026-11-18T01:10:00Z" },
    ])
    if (pathName === "/time-clock") return json(route, [])
    if (pathName === "/notifications") return json(route, {
      unread: 1,
      total: 1,
      items: [{ id: "n1", type: "task", title: "Calendar draft is ready", body: "Please review the November pages.", is_read: false, created_at: "2026-11-18T02:00:00Z", link: "/admin/tasks" }],
    })
    if (pathName === "/dashboard/overview") return json(route, {
      role: "admin", today: "2026-11-18", week_start: "2026-11-16", week_end: "2026-11-22",
      counts: { total_tasks: 0, todo: 0, in_progress: 0, in_review: 0, approved: 0, done: 0, blocked: 0, overdue: 0, due_today: 0, unassigned: 0, done_this_week: 0 },
      hours_today: "0", hours_this_week: "0", today_tasks: [], backlog: [], upcoming: [], needs_attention: [], prepare: [], live_clock: [], projects: [], recent_comments: [], team_load: [], tomorrow_tasks: [],
    })
    if (pathName === "/dashboard/summary") return json(route, { pending_logs: [], pending_entries: 0, approved_hours: "0", active_clients: 0, active_vas: 0, total_invoiced: "0", paid_by_clients: "0", total_va_payout: "0", estimated_profit: "0", this_week_va_pay: "0", invoices_issued: 0, hours_by_client: [], va_pay_this_week: [] })
    if (pathName === "/dashboard/productivity/team") return json(route, { counts: { on_track: 0, behind: 0, no_hours: 0 }, members: [] })
    if (pathName.startsWith("/notifications")) return json(route, { items: [], unread: 0, total: 0 })
    return json(route, [])
  })
}

async function expectInside(page: Page, panel: Locator) {
  await expect(panel).toBeVisible()
  const box = await panel.boundingBox()
  const viewport = page.viewportSize()
  expect(box).toBeTruthy()
  expect(viewport).toBeTruthy()
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.y).toBeGreaterThanOrEqual(0)
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport!.width + 1)
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height + 1)
}

test("switch user menu stays on the phone screen", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "This test sets its own widths")
  await install(page)
  await page.goto("/admin/dashboard")
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 844 })
    await page.getByRole("button", { name: "Switch user" }).click()
    const panel = page.getByTestId("switch-user-panel")
    await expectInside(page, panel)
    await expect(panel.getByText("Ivory Dela Pena")).toBeVisible()
    await expect(panel.getByText(NOTE)).toBeVisible()
    if (width === 390) {
      await page.screenshot({ path: path.join("/opt/cursor/artifacts", "header-switch-user-390.png") })
    }
    await page.locator(".fixed.inset-0").click()
    await expect(panel).toBeHidden()

    await page.getByRole("button", { name: "Team time clock" }).click()
    await expectInside(page, page.getByTestId("team-clock-panel"))
    await expect(page.getByTestId("team-clock-panel").getByText("Ivory Dela Pena")).toBeVisible()
    await page.locator(".fixed.inset-0").click()

    const bell = page.getByRole("button", { name: "Notifications", exact: true })
    await bell.evaluate((node: HTMLButtonElement) => node.click())
    await expectInside(page, page.getByTestId("notifications-panel"))
    await expect(page.getByTestId("notifications-panel").getByText("Calendar draft is ready")).toBeVisible()
    await bell.evaluate((node: HTMLButtonElement) => node.click())
  }
})

test("switch user menu stays beside the button on a wide screen", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Desktop layout only")
  await install(page)
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto("/admin/dashboard")
  await page.getByRole("button", { name: "Switch user" }).click()
  const panel = page.getByTestId("switch-user-panel")
  await expectInside(page, panel)
  const box = await panel.boundingBox()
  expect(box!.width).toBeLessThanOrEqual(320)
  expect(box!.width).toBeGreaterThan(240)
  expect(box!.x).toBeGreaterThan(200)
})
