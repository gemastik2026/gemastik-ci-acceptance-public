import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  expect,
  type APIResponse,
  type BrowserContext,
  type FrameLocator,
  type Locator,
  type Page,
} from "playwright/test";
import { loadConfig, type HarnessConfig, type HarnessState } from "../config.ts";

export function config(): HarnessConfig {
  return loadConfig();
}

export function readState(): HarnessState {
  const cfg = config();
  const empty: HarnessState = { institutions: {}, connections: {} };
  if (!existsSync(cfg.stateFile)) return empty;
  const parsed: unknown = JSON.parse(readFileSync(cfg.stateFile, "utf8"));
  if (!isRecord(parsed)) return empty;
  const state: HarnessState = { institutions: {}, connections: {} };
  if (isRecord(parsed["institutions"])) {
    for (const [key, value] of Object.entries(parsed["institutions"])) {
      if (
        isRecord(value) &&
        typeof value["id"] === "string" &&
        typeof value["slug"] === "string" &&
        typeof value["name"] === "string"
      ) {
        state.institutions[key] = { id: value["id"], slug: value["slug"], name: value["name"] };
      }
    }
  }
  if (isRecord(parsed["connections"])) {
    for (const [key, value] of Object.entries(parsed["connections"])) {
      if (typeof value === "string") state.connections[key] = value;
    }
  }
  for (const key of [
    "ppidTicket",
    "ppidSourceId",
    "firecrawlSourceId",
    "controlledPageToken",
    "knowledgeToken",
  ] as const) {
    const value = parsed[key];
    if (typeof value === "string") state[key] = value;
  }
  return state;
}

export function writeState(state: HarnessState): void {
  const cfg = config();
  mkdirSync(path.dirname(cfg.stateFile), { recursive: true });
  writeFileSync(cfg.stateFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export function updateState(updater: (state: HarnessState) => void): void {
  const state = readState();
  updater(state);
  writeState(state);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function responseJson(response: APIResponse): Promise<unknown> {
  const value: unknown = await response.json();
  return value;
}

export async function platformRequest(
  context: BrowserContext,
  pathname: string,
  init: { method?: string; headers?: Record<string, string>; data?: unknown } = {},
): Promise<APIResponse> {
  const cfg = config();
  const headers: Record<string, string> = {
    Origin: cfg.platformWebUrl,
    ...(init.headers ?? {}),
  };
  if (init.data !== undefined) headers["Content-Type"] = "application/json";
  return context.request.fetch(`${cfg.platformApiUrl}/api${pathname}`, {
    method: init.method ?? (init.data === undefined ? "GET" : "POST"),
    headers,
    ...(init.data === undefined ? {} : { data: JSON.stringify(init.data) }),
  });
}

export async function loginPlatform(page: Page): Promise<void> {
  const cfg = config();
  await page.goto(`${cfg.platformWebUrl}/login`, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Email", { exact: true }).fill(cfg.platformAdmin.email);
  await page.getByLabel("Password", { exact: true }).fill(cfg.platformAdmin.password);
  await Promise.all([
    page.waitForURL((url) => url.pathname === "/platform", { timeout: 60_000 }),
    page.getByRole("button", { name: "Masuk", exact: true }).click(),
  ]);
}

export async function loginPlatformApi(context: BrowserContext): Promise<void> {
  const cfg = config();
  const response = await context.request.post(`${cfg.platformApiUrl}/api/auth/login`, {
    headers: { Origin: cfg.platformWebUrl, "Content-Type": "application/json" },
    data: JSON.stringify({ email: cfg.platformAdmin.email, password: cfg.platformAdmin.password }),
  });
  expect(response.ok(), `login API platform gagal ${String(response.status())}`).toBeTruthy();
}

export async function loginPpid(page: Page): Promise<void> {
  const cfg = config();
  await page.goto(`${cfg.ppidWebUrl}/admin/login`, { waitUntil: "domcontentloaded" });
  await page.locator("#admin-username").fill(cfg.ppidAdmin.username);
  await page.locator("#admin-password").fill(cfg.ppidAdmin.password);
  await Promise.all([
    page.waitForURL((url) => url.pathname.startsWith("/admin"), { timeout: 60_000 }),
    page.getByRole("button", { name: "Masuk", exact: true }).click(),
  ]);
}

export async function waitFor<T>(
  label: string,
  check: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  timeoutMs = 60_000,
  intervalMs = 500,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const result = await Promise.resolve(check());
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, intervalMs);
    });
  }
  const detail = lastError instanceof Error ? `: ${lastError.message}` : "";
  throw new Error(`Timeout menunggu ${label}${detail}`);
}

export async function openGovAgent(page: Page): Promise<void> {
  const cfg = config();
  await page.goto(cfg.platformWebUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  const trigger = page.getByRole("button", { name: /buka percakapan gov-agent/i }).first();
  await trigger.waitFor({ timeout: 60_000 });
  await trigger.click();
  await page.getByRole("dialog", { name: /gov-agent/i }).waitFor({ timeout: 30_000 });
}

export async function sendChat(page: Page, text: string): Promise<void> {
  const composer = page.getByLabel("Ketik pertanyaan Anda");
  await composer.waitFor({ timeout: 30_000 });
  await composer.fill(text);
  await page.getByLabel("Kirim pesan").click();
}

export async function assistantLastText(page: Page): Promise<string> {
  const messages = page.locator('[data-testid="gov-agent-message"]');
  const count = await messages.count();
  if (count === 0) return "";
  return (await messages.last().innerText()).replace(/\s+/g, " ").trim();
}

export async function waitForAssistantText(
  page: Page,
  pattern: RegExp,
  timeout = 90_000,
): Promise<string> {
  const locator = page
    .locator('[data-testid="gov-agent-message"]')
    .filter({ hasText: pattern })
    .last();
  await locator.waitFor({ timeout });
  return (await locator.innerText()).replace(/\s+/g, " ").trim();
}

export async function waitForServiceOffer(page: Page, serviceName: string): Promise<Locator> {
  const card = page
    .locator('[data-testid="review-card"][data-kind="service_offer"]')
    .filter({ hasText: serviceName })
    .last();
  await card.waitFor({ timeout: 90_000 });
  return card;
}

export async function acceptServiceOffer(page: Page, serviceName: string): Promise<void> {
  const card = await waitForServiceOffer(page, serviceName);
  const activate = card.getByRole("button", {
    name: new RegExp(`^(?:Aktifkan|Beralih ke) ${serviceName}`),
  });
  await activate.click();
  await page
    .getByTestId("active-service")
    .filter({ hasText: serviceName })
    .waitFor({ timeout: 90_000 });
}

export async function openFormDraft(page: Page): Promise<FrameLocator> {
  const formTab = page.getByRole("tab", { name: /Formulir/ });
  await formTab.waitFor({ timeout: 90_000 });
  if ((await formTab.getAttribute("aria-selected")) !== "true") {
    await formTab.click();
  }
  const frame = page.frameLocator('iframe[title="Aplikasi formulir layanan"]');
  await frame.getByLabel(/Nama lengkap/).waitFor({ timeout: 60_000 });
  return frame;
}
