// The runner has already verified the Debian version through the guest PTY.
export default async function ({ page }) {
  await page.locator('nav a[href="#agents"]').click();
  const heading = page.getByRole("heading", { name: "Agents", exact: true }).first();
  await heading.waitFor();
  return { heading: await heading.innerText() };
}
