import { expect, test, type Page, type Route } from "@playwright/test"

function json(route: Route, body: unknown) {
  return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) })
}

async function openMine(page: Page, when: string) {
  await page.clock.install({ time: new Date(when) })
  await page.addInitScript(() => {
    localStorage.setItem("access_token", "test-access")
    localStorage.setItem("refresh_token", "test-refresh")
    localStorage.setItem("auth_user", JSON.stringify({ role: "auditor", name: "Lea Babe", userId: "lea-user", vaId: "lea-va" }))
  })
  await page.route("http://localhost:8090/**", async (route) => {
    const pathName = new URL(route.request().url()).pathname
    if (pathName === "/profile/photo") return route.fulfill({ status: 404, body: "" })
    if (pathName === "/profile/me") {
      return json(route, { id: "lea-user", email: "leyah@example.com", role: "auditor", display_name: "Lea Babe", has_profile_photo: false, must_change_password: false })
    }
    if (pathName === "/va/earnings") {
      return json(route, { currency: "PHP", va_name: "Lea Babe", this_week: { hours: "0", earned: "0", entries: 0, currency: "PHP" }, this_month: { hours: "0", earned: "0", entries: 0, currency: "PHP" }, all_time: { hours: "0", earned: "0", entries: 0, currency: "PHP" }, range: null, by_client: [], entries: [] })
    }
    if (pathName === "/va/timesheets") return json(route, [])
    if (pathName === "/va/payroll-history") return json(route, { year: 2026, months: [], total_paid_php: "0", paid_count: 0, unpaid_count: 0 })
    if (pathName === "/time-clock/current") return json(route, null)
    if (pathName.startsWith("/notifications")) return json(route, { items: [], unread: 0, total: 0 })
    if (pathName === "/settings" || pathName === "/settings/display") {
      return json(route, { company_name: "Sunny Hue Creatives", hide_pricing: false, default_va_hourly_rate: "3.00" })
    }
    return json(route, [])
  })
  await page.goto("/admin/my-pay")
}

test("the second half in Manila starts on the 16th", async ({ page }) => {
  await openMine(page, "2026-11-30T10:00:00+08:00")
  await expect(page.getByLabel("From")).toHaveValue("2026-11-16")
  await expect(page.getByLabel("To")).toHaveValue("2026-11-30")
})

test("a Manila morning that is still the previous day in UTC uses the Manila half", async ({ page }) => {
  // 12:30 AM on Dec 1 in Manila is still Nov 30 in UTC. The new half is Dec 1 to Dec 15.
  await openMine(page, "2026-12-01T00:30:00+08:00")
  await expect(page.getByLabel("From")).toHaveValue("2026-12-01")
  await expect(page.getByLabel("To")).toHaveValue("2026-12-15")
})
