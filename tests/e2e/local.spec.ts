import { test, expect, type Page } from "@playwright/test";
import type { LocalSettings, Track } from "../../src/lib/local/types";

function wav(seconds: number) {
  const rate = 24000, frames = Math.floor(rate * seconds);
  const result = Buffer.alloc(44 + frames * 2);
  result.write("RIFF", 0); result.writeUInt32LE(result.length - 8, 4); result.write("WAVEfmt ", 8);
  result.writeUInt32LE(16, 16); result.writeUInt16LE(1, 20); result.writeUInt16LE(1, 22);
  result.writeUInt32LE(rate, 24); result.writeUInt32LE(rate * 2, 28);
  result.writeUInt16LE(2, 32); result.writeUInt16LE(16, 34); result.write("data", 36);
  result.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) result.writeInt16LE(Math.round(3000 * Math.sin(2 * Math.PI * 440 * i / rate)), 44 + i * 2);
  return result;
}

async function localSetup(page: Page) {
  const tracks: Track[] = ["Primera", "Segunda", "Tercera"].map((title, i) => ({
    id: `track-${i}`, title, artist: "Artista local", album: "Sesión", genre: "Test",
    year: "2026", duration: 6, favorite: false, available: true, has_cover: false,
  }));
  let prefs: LocalSettings = { personality: "Natural", language: "es", frequency: 3, automatic_consent: false,
    model: "", voice_id: "default", exaggeration: .5, cfg_weight: .5, speed: 1,
    crossfade: 2, ducking: .25, daily_request_limit: 30, plan_notice_seen: false };
  let queue: string[] = [];
  const plays: { id: string; track_id: string; at: number }[] = [];
  const progress: { listened: number; skipped: boolean; finished: boolean }[] = [];
  let aiCalls = 0;
  await page.addInitScript(() => {
    const captured: number[] = [];
    Object.defineProperty(window, "__gainTargets", { value: captured });
    const original = AudioParam.prototype.linearRampToValueAtTime;
    AudioParam.prototype.linearRampToValueAtTime = function(value, endTime) {
      captured.push(value);
      return original.call(this, value, endTime);
    };
  });
  await page.route("**/api/local/**", async route => {
    const req = route.request(), path = new URL(req.url()).pathname.replace("/api/local", "");
    const method = req.method();
    let result: unknown = {};
    if (path.endsWith("/audio")) {
      return route.fulfill({ contentType: "audio/wav", body: wav(path.startsWith("/voice/") ? .8 : 6) });
    }
    if (path === "/health") result = { ok: true, voice: { installed: true, loaded: false, device: "cpu", pending: 0 } };
    else if (path === "/auth/status") result = { accounts: [], active: null, account: null };
    else if (path === "/dj/status") result = { today_requests: 0, paused: false, cooldown_seconds: 0, last_error: null };
    else if (path === "/library/tracks") result = tracks;
    else if (path === "/playlists") result = method === "GET" ? [] : { id: "playlist-1" };
    else if (path === "/voices") result = [{ id: "default", name: "Chatterbox V3 · voz incluida" }];
    else if (path === "/settings") {
      if (method === "PUT") prefs = req.postDataJSON();
      result = prefs;
    } else if (path === "/queue") {
      if (method === "PUT") queue = req.postDataJSON().track_ids;
      result = { track_ids: queue };
    } else if (path === "/plays") {
      plays.push({ ...req.postDataJSON(), at: Date.now() }); result = { id: req.postDataJSON().id };
    } else if (path.startsWith("/plays/")) progress.push(req.postDataJSON());
    else if (path.endsWith("/favorite")) tracks.find(t => path.includes(t.id))!.favorite = req.postDataJSON().favorite;
    else if (path === "/voice/preview" || path === "/voice/jobs/preview") result = {
      id: "preview", text: "Hola", status: "ready", audio_url: "/api/local/voice/jobs/preview/audio",
    };
    else if (path === "/dj/prepare") {
      aiCalls++;
      return route.fulfill({ status: 503, json: { detail: "ChatGPT offline" } });
    } else if (path === "/analytics") result = {
      summary: { plays: plays.length, seconds: 10, skips: 1, artists: 1 },
      daily: [{ day: "2026-11-27", minutes: 1, plays: 2, skips: 1 }],
      artists: [{ artist: "Artista local", minutes: 1, plays: 2 }], tracks: [],
    };
    await route.fulfill({ json: result });
  });
  return { tracks, plays, progress, get aiCalls() { return aiCalls; } };
}

test("local music crosses tracks without ChatGPT and records actual listening", async ({ page }) => {
  const state = await localSetup(page);
  await page.goto("/studio");
  await expect(page.getByRole("button", { name: "Reproducir todo" })).toBeEnabled();
  await page.getByRole("button", { name: "Reproducir todo" }).click();
  await expect.poll(() => state.plays.length).toBe(1);
  await expect.poll(() => state.plays.length, { timeout: 9000 }).toBe(2);
  expect(state.plays[1].at - state.plays[0].at).toBeLessThan(5900);
  await page.getByRole("button", { name: "Pausar", exact: true }).click();
  const position = await page.getByRole("slider", { name: "Posición de reproducción" }).inputValue();
  await page.waitForTimeout(650);
  expect(await page.getByRole("slider", { name: "Posición de reproducción" }).inputValue()).toBe(position);
  await page.getByRole("button", { name: "Reanudar", exact: true }).click();
  await page.getByRole("button", { name: "Siguiente canción" }).click();
  await expect.poll(() => state.plays.length).toBe(3);
  await expect.poll(() => state.progress.some(p => p.listened > 0 && p.skipped)).toBe(true);
  expect(state.aiCalls).toBe(0);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
  expect(overflow).toBe(false);
});

test("YouTube Music links persist, reject foreign hosts and pause local playback", async ({ page }) => {
  await localSetup(page);
  await page.route("https://www.youtube.com/embed/**", route => route.fulfill({
    contentType: "text/html", body: "<html><body>Embedded player fixture</body></html>",
  }));
  await page.goto("/studio");
  await page.getByRole("button", { name: "Reproducir todo" }).click();
  await expect(page.getByRole("button", { name: "Pausar", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "YouTube Music", exact: true }).click();
  await page.getByLabel("Enlace de YouTube Music").fill("https://example.com/watch?v=abcdefghijk");
  await page.getByRole("button", { name: "Abrir reproductor" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "enlace HTTPS" })).toBeVisible();
  await page.getByLabel("Enlace de YouTube Music").fill("https://music.youtube.com/watch?v=abcdefghijk&list=PLabcdefghijk");
  await page.getByRole("button", { name: "Abrir reproductor" }).click();
  await expect(page.getByTitle("Reproductor YouTube Music")).toHaveAttribute("src", /youtube\.com\/embed\/abcdefghijk.*list=PLabcdefghijk/);
  await expect(page.getByRole("button", { name: "Reanudar", exact: true })).toBeDisabled();
  await page.getByLabel("Nombre del enlace").fill("Mi playlist");
  await page.getByRole("button", { name: "Guardar enlace" }).click();
  await page.reload();
  await page.getByRole("button", { name: "YouTube Music", exact: true }).click();
  await expect(page.getByRole("button", { name: "Mi playlist", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Mi playlist", exact: true }).click();
  await expect(page.getByTitle("Reproductor YouTube Music")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(false);
  await page.getByRole("button", { name: "Biblioteca", exact: true }).click();
  await expect(page.getByTitle("Reproductor YouTube Music")).toHaveCount(0);
});

test("local voice is visible without keys and preview restores ducked music", async ({ page }) => {
  await localSetup(page);
  await page.goto("/studio");
  await page.getByRole("button", { name: "Reproducir todo" }).click();
  await page.getByRole("button", { name: "DJ & voces", exact: true }).click();
  await expect(page.getByLabel("Voz local")).toHaveValue("default");
  await expect(page.getByRole("button", { name: "Continue with ChatGPT" })).toBeVisible();
  await expect(page.getByText("Chatterbox Multilingual V3", { exact: false }).first()).toBeVisible();
  await page.getByRole("button", { name: "Escuchar voz", exact: true }).click();
  await expect.poll(async () => page.evaluate(() =>
    (window as unknown as { __gainTargets: number[] }).__gainTargets.includes(.25))).toBe(true);
  await expect.poll(async () => page.evaluate(() => {
    const values = (window as unknown as { __gainTargets: number[] }).__gainTargets;
    return values.slice(values.indexOf(.25) + 1).includes(1);
  })).toBe(true);
  await expect(page.getByRole("button", { name: "Pausar", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Estadísticas", exact: true }).click();
  await expect(page.getByText("Minutos escuchados por día")).toBeVisible();
});
