export type Track = {
  id: string; title: string; artist: string; album: string; genre: string; year: string;
  duration: number; favorite: boolean; available: boolean; has_cover: boolean;
};
export type LocalSettings = {
  personality: string; language: "es" | "en"; frequency: number; automatic_consent: boolean;
  model: string; voice_id: string; exaggeration: number; cfg_weight: number; speed: number;
  crossfade: number; ducking: number; daily_request_limit: number; plan_notice_seen: boolean;
};
export type VoiceJob = { id: string; status: string; text: string; error?: string; audio_url?: string };
export type Playlist = { id: string; name: string; track_ids: string[] };
export type Account = { id: string; email: string; label: string; connected: boolean; plan_enabled: boolean };
export type Auth = { accounts: Account[]; active: string | null; account: Account | null; error?: string };
export type Stats = {
  summary: { plays: number; seconds: number; skips: number; artists: number };
  daily: { day: string; minutes: number; plays: number; skips: number }[];
  artists: { artist: string; minutes: number; plays: number }[];
  tracks: { track_id: string; title: string; artist: string; minutes: number; plays: number; skips: number }[];
};

export async function localApi<T>(path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`/api/local${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.detail === "string" ? result.detail : "No se pudo completar la operación");
  return result as T;
}
