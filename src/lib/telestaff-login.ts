import type { Page } from "playwright";

// Telestaff's login form (UKG redesign, Nov 2026) has no stable ids: inputs are named
// "ukg-input-id-..." and the page has several "Sign in" buttons. Keep the old #username /
// #password ids as a fallback. A bare getByRole(...).click() throws (strict mode) when more
// than one button matches, so click the first visible one, or press Enter in the password box.
export const LOGIN_USER_SEL = '#username, input[name^="ukg-input-id"][type="text"]';
export const LOGIN_PASS_SEL = '#password, input[name^="ukg-input-id"][type="password"]';

export async function fillLoginForm(page: Page, username: string, password: string) {
  const user = page.locator(LOGIN_USER_SEL).first();
  const pass = page.locator(LOGIN_PASS_SEL).first();
  await user.waitFor({ state: "visible", timeout: 30000 });
  await user.fill(username);
  await pass.fill(password);
  const visible = page.getByRole("button", { name: /sign in/i }).filter({ visible: true });
  if (await visible.count()) {
    await visible.first().click({ timeout: 10000 }).catch(() => pass.press("Enter"));
  } else {
    await pass.press("Enter");
  }
}
