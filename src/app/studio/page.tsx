"use client";
/* eslint-disable @next/next/no-img-element */
import { useCallback, useEffect, useRef, useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { LocalPlayer, type PlayerState } from "@/lib/local/player";
import { YouTubeMusic } from "@/components/YouTubeMusic";
import { localApi, type Auth, type LocalSettings, type Playlist, type Stats, type Track, type VoiceJob } from "@/lib/local/types";

const control = "rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-sm outline-none focus:border-amber-200/60 disabled:opacity-40";
const button = control + " hover:bg-white/10 transition-colors";
const primary = "rounded-xl bg-[#f3efe8] px-4 py-2.5 text-sm font-medium text-[#0a0908] hover:bg-white disabled:opacity-40";
const initialPlayer: PlayerState = { track: null, playing: false, position: 0, duration: 0, queue: [], error: "", speaking: false };
const time = (seconds: number) => `${Math.floor(seconds / 60)}:${Math.floor(seconds % 60).toString().padStart(2, "0")}`;
type Health = { ok: boolean; voice: { installed: boolean; loaded: boolean; device: string; error: string | null; pending: number } };
type DJStatus = { today_requests: number; paused: boolean; cooldown_seconds: number; last_error: { message: string; code: string } | null };

export default function Studio() {
  const [tab, setTab] = useState<"library" | "dj" | "analytics" | "youtube">("library");
  const [tracks, setTracks] = useState<Track[]>([]);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [settings, setSettings] = useState<LocalSettings | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [auth, setAuth] = useState<Auth>({ accounts: [], active: null, account: null });
  const [models, setModels] = useState<{ slug: string; display_name: string }[]>([]);
  const [voices, setVoices] = useState<{ id: string; name: string }[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [djStatus, setDjStatus] = useState<DJStatus | null>(null);
  const [playerState, setPlayerState] = useState(initialPlayer);
  const [folder, setFolder] = useState("");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [playlistName, setPlaylistName] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [djText, setDjText] = useState("");
  const [job, setJob] = useState<VoiceJob | null>(null);
  const [voiceName, setVoiceName] = useState("");
  const [authorized, setAuthorized] = useState(false);
  const [voiceFile, setVoiceFile] = useState<File | null>(null);
  const [volume, setVolume] = useState(0.8);
  const engine = useRef<LocalPlayer | null>(null);
  const settingsRef = useRef<LocalSettings | null>(null);
  const prepareRef = useRef<(track: Track, automatic: boolean, kind?: string) => void>(() => {});
  const pendingSpeech = useRef<{ trackId: string; job: VoiceJob } | null>(null);
  const speechEpoch = useRef(0);
  const alive = useRef(true);
  const saveChain = useRef(Promise.resolve());

  const refreshStatus = useCallback(async () => {
    const [h, a, d] = await Promise.all([localApi<Health>("/health"), localApi<Auth>("/auth/status"), localApi<DJStatus>("/dj/status")]);
    setHealth(h); setAuth(a); setDjStatus(d);
    if (a.error) setError(`No se completó la autorización de ChatGPT: ${a.error}. Puedes volver a iniciar sesión.`);
  }, []);

  const refreshLibrary = useCallback(async () => {
    const [t, p] = await Promise.all([localApi<Track[]>("/library/tracks"), localApi<Playlist[]>("/playlists")]);
    setTracks(t); setPlaylists(p);
    return t;
  }, []);

  useEffect(() => {
    let cancelled = false;
    alive.current = true;
    const player = new LocalPlayer();
    engine.current = player;
    player.onState = setPlayerState;
    player.onTrack = (track, next, sequence) => {
      const pending = pendingSpeech.current;
      if (pending?.trackId === track.id && pending.job.audio_url) {
        if (settingsRef.current?.automatic_consent) void player.speak(pending.job.audio_url);
        pendingSpeech.current = null;
      }
      // Prepare the next intervention while music is playing, never block transport.
      if (next && settingsRef.current?.automatic_consent &&
          sequence % settingsRef.current.frequency === 0) prepareRef.current(next, true);
    };
    void Promise.all([refreshLibrary(), localApi<LocalSettings>("/settings"),
      localApi<{ track_ids: string[] }>("/queue"), localApi<{ id: string; name: string }[]>("/voices"), refreshStatus()])
      .then(([t, prefs, queue, v]) => {
        if (cancelled) return;
        setSettings(prefs); settingsRef.current = prefs;
        player.configure(prefs.crossfade, prefs.ducking);
        player.setQueue(queue.track_ids.map(id => t.find(track => track.id === id)).filter((x): x is Track => !!x));
        setVoices(v);
      }).catch(e => setError(e.message));
    const unload = () => player.dispose();
    window.addEventListener("pagehide", unload);
    return () => {
      cancelled = true;
      alive.current = false; speechEpoch.current++;
      window.removeEventListener("pagehide", unload); player.dispose(); engine.current = null;
    };
  }, [refreshLibrary, refreshStatus]);

  useEffect(() => {
    if (tab === "analytics") void localApi<Stats>("/analytics").then(setStats).catch(e => setError(e.message));
  }, [tab]);
  useEffect(() => {
    if (auth.account?.connected && auth.account.plan_enabled)
      void localApi<{ slug: string; display_name: string }[]>("/auth/models").then(setModels).catch(e => setError(e.message));
    else setModels([]);
  }, [auth.active, auth.account?.connected, auth.account?.plan_enabled]);

  function saveSettings(patch: Partial<LocalSettings>) {
    if (!settingsRef.current) return;
    const updated = { ...settingsRef.current, ...patch };
    settingsRef.current = updated; setSettings(updated);
    engine.current?.configure(updated.crossfade, updated.ducking);
    if (patch.automatic_consent === false) {
      speechEpoch.current++; pendingSpeech.current = null; engine.current?.endSpeech();
    }
    saveChain.current = saveChain.current.then(async () => {
      await localApi("/settings", updated, "PUT");
    }).catch(e => { setError(`No se guardaron los ajustes: ${e.message}`); });
  }

  async function waitForJob(initial: VoiceJob, epoch: number) {
    let current = initial;
    while (alive.current && epoch === speechEpoch.current && ["queued", "running"].includes(current.status)) {
      setJob(current);
      await new Promise(resolve => setTimeout(resolve, 1500));
      current = await localApi<VoiceJob>(`/voice/jobs/${current.id}`);
    }
    if (!alive.current || epoch !== speechEpoch.current) return null;
    setJob(current);
    if (current.status === "failed") throw new Error(current.error || "Falló la generación de voz");
    return current;
  }

  async function prepare(track: Track, automatic: boolean, kind = "presentation") {
    const epoch = ++speechEpoch.current;
    pendingSpeech.current = null;
    try {
      await saveChain.current;
      setNotice(automatic ? "Preparando al DJ para la próxima canción…" : "Preparando intervención…");
      const result = await localApi<{ silent: boolean; text: string; job: VoiceJob | null }>("/dj/prepare",
        { track_id: track.id, kind, automatic });
      if (epoch !== speechEpoch.current) return;
      if (result.silent || !result.job) { setNotice("El DJ deja hablar a la música."); return; }
      setDjText(result.text);
      const ready = await waitForJob(result.job, epoch);
      if (ready?.audio_url) {
        if (!automatic || engine.current?.state.track?.id === track.id) {
          await engine.current?.speak(ready.audio_url);
        } else if (engine.current?.state.queue[0]?.id === track.id) {
          pendingSpeech.current = { trackId: track.id, job: ready };
        }
        setNotice("Intervención lista. La música sigue a su ritmo.");
      }
    } catch (e) {
      if (epoch === speechEpoch.current) setNotice(`DJ no disponible; la música continúa. ${(e as Error).message}`);
    } finally { void refreshStatus().catch(() => {}); }
  }
  prepareRef.current = prepare;

  async function scan() {
    setBusy(true); setError("");
    try {
      const result = await localApi<{ found: number; updated: number; errors: { file: string; error: string }[] }>("/library/scan", { path: folder });
      await refreshLibrary();
      setNotice(`${result.found} archivos encontrados · ${result.updated} actualizados · ${result.errors.length} errores.`);
      if (result.errors.length) setError(result.errors.slice(0, 3).map(e => `${e.file}: ${e.error}`).join(" · "));
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function favorite(track: Track) {
    try {
      await localApi(`/library/tracks/${track.id}/favorite`, { favorite: !track.favorite }, "PATCH");
      setTracks(items => items.map(t => t.id === track.id ? { ...t, favorite: !t.favorite } : t));
    } catch (e) { setError((e as Error).message); }
  }
  async function login(account_id?: string, reconsent = false, new_account = false) {
    try {
      const result = await localApi<{ url: string }>("/auth/start", { account_id: account_id || null, reconsent, new_account });
      window.location.assign(result.url);
    } catch (e) { setError((e as Error).message); }
  }
  async function previewVoice() {
    const epoch = ++speechEpoch.current;
    try {
      await saveChain.current;
      const queued = await localApi<VoiceJob>("/voice/preview", { text: settings?.language === "en"
        ? "Welcome. Your music, at your own pace." : "Bienvenido. Tu música, a tu ritmo." });
      const ready = await waitForJob(queued, epoch);
      if (ready?.audio_url) await engine.current?.speak(ready.audio_url);
      void refreshStatus().catch(() => {});
    } catch (e) { setError((e as Error).message); }
  }
  async function uploadVoice() {
    if (!voiceFile || !authorized) return;
    const form = new FormData();
    form.set("name", voiceName); form.set("authorized", "true"); form.set("audio", voiceFile);
    setBusy(true);
    try {
      const response = await fetch("/api/local/voices", { method: "POST", body: form });
      const result = await response.json();
      if (!response.ok) throw new Error(result.detail);
      setVoices(await localApi("/voices")); saveSettings({ voice_id: result.id });
      setVoiceFile(null); setVoiceName(""); setAuthorized(false);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  const source = filter === "favorites" ? tracks.filter(t => t.favorite) :
    filter === "all" ? tracks : (playlists.find(p => p.id === filter)?.track_ids ?? [])
      .map(id => tracks.find(t => t.id === id)).filter((t): t is Track => !!t);
  const visible = source.filter(t => `${t.title} ${t.artist} ${t.album}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()));
  const current = playerState.track;

  return (
    <main className="min-h-dvh bg-[#0a0908] pb-44 text-[#f3efe8]">
      <header className="sticky top-0 z-20 border-b border-white/10 bg-[#0a0908]/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-5 py-4">
          <a href="/studio" className="text-xl font-semibold tracking-tight">MyRJ <span className="ml-2 text-[10px] uppercase tracking-[.3em] text-amber-200/60">Local</span></a>
          <nav className="flex flex-wrap gap-1" aria-label="Secciones">
            {([["library", "Biblioteca"], ["dj", "DJ & voces"], ["youtube", "YouTube Music"], ["analytics", "Estadísticas"]] as const).map(([id, label]) =>
              <button key={id} onClick={() => setTab(id)} className={`rounded-full px-3 py-2 text-sm ${tab === id ? "bg-white/10" : "text-zinc-500 hover:text-white"}`}>{label}</button>)}
          </nav>
          <span className="text-xs text-zinc-500"><span className={health ? "text-emerald-400" : "text-amber-300"}>●</span> {health ? "Biblioteca local" : "Conectando backend"}</span>
        </div>
      </header>

      <div className="mx-auto max-w-7xl px-5 py-8">
        {(error || playerState.error) && <div role="alert" className="mb-5 flex items-center justify-between gap-3 rounded-xl border border-red-400/20 bg-red-400/5 p-4 text-sm text-red-200">
          {error || playerState.error}<button onClick={() => setError("")} aria-label="Cerrar aviso">×</button>
        </div>}
        {notice && <p role="status" className="mb-5 text-sm text-amber-100/70">{notice}</p>}

        {tab === "youtube" && <YouTubeMusic onOpen={async () => {
          speechEpoch.current++; pendingSpeech.current = null;
          engine.current?.endSpeech();
          if (engine.current?.state.playing) await engine.current.toggle();
        }} />}
        {tab === "library" && <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_300px]">
          <section className="min-w-0">
            <p className="text-xs uppercase tracking-[.25em] text-amber-200/50">Tu colección. Tu emisora.</p>
            <h1 className="mt-3 text-4xl font-medium tracking-tight sm:text-5xl">Dale espacio a la música.</h1>
            <p className="mt-3 max-w-xl text-sm leading-6 text-zinc-500">MP3, FLAC y WAV desde tus carpetas. El DJ acompaña cuando tiene algo que decir.</p>
            <form onSubmit={e => { e.preventDefault(); void scan(); }} className="my-7 flex flex-wrap gap-2">
              <input aria-label="Carpeta musical" className={`${control} min-w-0 flex-1`} value={folder} onChange={e => setFolder(e.target.value)} placeholder="/home/tu-usuario/Música" required />
              <button className={primary} disabled={busy || !folder}>{busy ? "Escaneando…" : "Escanear carpeta"}</button>
            </form>
            <div className="mb-4 flex flex-wrap gap-2">
              <select aria-label="Filtrar biblioteca" className={control} value={filter} onChange={e => setFilter(e.target.value)}>
                <option value="all">Todas · {tracks.length}</option><option value="favorites">Favoritos</option>
                {playlists.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              <input aria-label="Buscar canciones" className={`${control} min-w-0 flex-1`} placeholder="Canción, artista o álbum" value={search} onChange={e => setSearch(e.target.value)} />
              <button className={button} disabled={!visible.length} onClick={() => void engine.current?.play(visible[0], visible.slice(1))}>▶ Reproducir todo</button>
              {!["all", "favorites"].includes(filter) && <button className={button} onClick={async () => {
                try { await localApi(`/playlists/${filter}`, undefined, "DELETE"); setFilter("all"); await refreshLibrary(); }
                catch (e) { setError((e as Error).message); }
              }}>Eliminar playlist</button>}
            </div>
            <div className="overflow-hidden rounded-2xl border border-white/10">
              {!visible.length && <div className="px-6 py-16 text-center text-sm text-zinc-500">Añade una carpeta para empezar. Tus archivos permanecen en tu equipo.</div>}
              {visible.map((track, index) => <div key={`${track.id}-${index}`} className={`flex items-center gap-3 border-b border-white/5 px-3 py-3 last:border-0 ${track.id === current?.id ? "bg-white/5" : "hover:bg-white/[.025]"}`}>
                <button aria-label={`Reproducir ${track.title}`} onClick={() => void engine.current?.play(track, visible.slice(index + 1))} disabled={!track.available} className="relative h-11 w-11 shrink-0 overflow-hidden rounded-lg bg-gradient-to-br from-amber-100/15 to-zinc-800">
                  {track.has_cover ? <img alt="" src={`/api/local/library/tracks/${track.id}/cover`} className="h-full w-full object-cover" /> : "♪"}
                </button>
                <div className="min-w-0 flex-1"><div className="truncate text-sm">{track.title}</div><div className="truncate text-xs text-zinc-500">{track.artist} · {track.album || "Sin álbum"}{!track.available && " · Archivo no disponible"}</div></div>
                <span className="hidden text-xs tabular-nums text-zinc-500 sm:block">{time(track.duration)}</span>
                <button aria-label={`${track.favorite ? "Quitar favorito" : "Favorito"} ${track.title}`} className={`p-2 ${track.favorite ? "text-amber-200" : "text-zinc-600"}`} onClick={() => void favorite(track)}>{track.favorite ? "♥" : "♡"}</button>
                <button aria-label={`Añadir a cola ${track.title}`} className="p-2 text-zinc-400" onClick={() => engine.current?.setQueue([...playerState.queue, track])}>+</button>
              </div>)}
            </div>
          </section>
          <aside className="space-y-6">
            <section className="rounded-2xl border border-white/10 bg-white/[.02] p-5">
              <h2 className="text-sm font-medium">A continuación <span className="ml-2 text-zinc-600">{playerState.queue.length}</span></h2>
              <div className="mt-4 max-h-96 space-y-3 overflow-auto">
                {!playerState.queue.length && <p className="text-xs leading-6 text-zinc-600">Añade canciones con + o reproduce una playlist.</p>}
                {playerState.queue.map((t, index) => <div key={`${t.id}-${index}`} className="flex items-center gap-2">
                  <span className="w-4 text-xs text-zinc-600">{index + 1}</span>
                  <div className="min-w-0 flex-1"><p className="truncate text-xs">{t.title}</p><p className="truncate text-[11px] text-zinc-600">{t.artist}</p></div>
                  <button aria-label={`Subir ${t.title}`} disabled={!index} className="text-xs text-zinc-500 disabled:opacity-20" onClick={() => {
                    const next = [...playerState.queue]; [next[index - 1], next[index]] = [next[index], next[index - 1]]; engine.current?.setQueue(next);
                  }}>↑</button>
                  <button aria-label={`Quitar de cola ${t.title}`} className="text-zinc-500" onClick={() => engine.current?.setQueue(playerState.queue.filter((_, i) => i !== index))}>×</button>
                </div>)}
              </div>
              <form className="mt-5 space-y-2" onSubmit={async e => {
                e.preventDefault();
                try {
                  await localApi("/playlists", { name: playlistName, track_ids: [...(current ? [current.id] : []), ...playerState.queue.map(t => t.id)] });
                  setPlaylistName(""); await refreshLibrary(); setNotice("Playlist guardada.");
                } catch (err) { setError((err as Error).message); }
              }}>
                <input className={`${control} w-full`} aria-label="Nombre de playlist" placeholder="Nombre de playlist" value={playlistName} onChange={e => setPlaylistName(e.target.value)} required />
                <button className={`${button} w-full`}>Guardar sesión como playlist</button>
              </form>
            </section>
            <section className="rounded-2xl border border-amber-200/10 p-5">
              <p className="text-xs uppercase tracking-[.15em] text-amber-200/50">En la cabina</p>
              <p className="mt-3 text-sm leading-6 text-zinc-400">{djText || "La música siempre continúa, aunque el DJ esté desconectado."}</p>
              <button className={`${button} mt-4`} onClick={() => setTab("dj")}>Configurar al DJ →</button>
            </section>
          </aside>
        </div>}

        {tab === "dj" && settings && <div className="grid gap-8 lg:grid-cols-2">
          <section className="space-y-6">
            <div><p className="text-xs uppercase tracking-[.2em] text-amber-200/50">Inteligencia con permiso</p><h1 className="mt-3 text-3xl">Tu DJ, a tu manera.</h1></div>
            <div className="space-y-4 rounded-2xl border border-white/10 p-5">
              <h2 className="font-medium">ChatGPT · tu suscripción</h2>
              <p className="text-sm leading-6 text-zinc-500">MyRJ es gratuito. Las consultas elegibles usan tu plan de ChatGPT y están sujetas a sus límites. Los archivos musicales y las referencias de voz permanecen locales.</p>
              <p className="text-sm">{auth.account?.label || "Sin cuenta conectada"}</p>
              <div className="flex flex-wrap gap-2">
                <button className={primary} onClick={() => void login(auth.active ?? undefined)}>Continue with ChatGPT</button>
                <button className={button} onClick={() => void login(undefined, false, true)}>Añadir cuenta</button>
                {auth.account?.connected && <button className={button} onClick={async () => {
                  try {
                    const result = await localApi<{ revocation_confirmed: boolean }>("/auth/logout", {});
                    saveSettings({ automatic_consent: false }); await refreshStatus();
                    if (!result.revocation_confirmed) setNotice("Sesión cerrada localmente. No se confirmó la revocación remota; desconecta MyRJ desde ChatGPT Settings.");
                  } catch (e) { setError((e as Error).message); }
                }}>Cerrar sesión</button>}
              </div>
              {!!auth.accounts.length && <select aria-label="Cuenta ChatGPT" className={`${control} w-full`} value={auth.active || ""} onChange={async e => {
                try {
                  await localApi("/auth/select", { account_id: e.target.value });
                  saveSettings({ model: "", automatic_consent: false }); await refreshStatus();
                } catch (err) { setError((err as Error).message); }
              }}>{auth.accounts.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}</select>}
              {auth.account?.connected && !auth.account.plan_enabled && <button className={button} onClick={() => void login(auth.active!, true)}>Autorizar uso del plan</button>}
              <label className="block space-y-2 text-sm">Modelo disponible en tu cuenta
                <select className={`${control} w-full`} value={settings.model} onChange={e => saveSettings({ model: e.target.value })}>
                  <option value="">Selecciona un modelo</option>{models.map(m => <option key={m.slug} value={m.slug}>{m.display_name}</option>)}
                </select>
              </label>
              {auth.account?.plan_enabled && <p className="text-xs text-emerald-300">Using ChatGPT plan · <a className="underline" href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">Manage usage</a></p>}
              <label className="flex items-start gap-3 text-sm leading-6">
                <input className="mt-1.5 accent-amber-200" type="checkbox" checked={settings.automatic_consent} disabled={!auth.account?.plan_enabled || !settings.model}
                  onChange={e => saveSettings({ automatic_consent: e.target.checked })} />
                Permito consultas automáticas para el DJ usando mi plan y enviando títulos, artistas e historial musical reciente a ChatGPT.
              </label>
              <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-500">
                <span>{djStatus?.today_requests ?? 0} consultas hoy</span>
                <a className="underline" href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">Gestionar límites en ChatGPT</a>
                {djStatus?.paused && <button className={button} onClick={async () => { await localApi("/dj/resume", {}); await refreshStatus(); }}>Reanudar consultas</button>}
              </div>
              {djStatus?.last_error && <p className="text-xs text-amber-200">{djStatus.last_error.message} ({djStatus.last_error.code})</p>}
            </div>
            <div className="space-y-4 rounded-2xl border border-white/10 p-5">
              <label className="block space-y-2 text-sm">Personalidad<textarea className={`${control} min-h-24 w-full`} value={settings.personality} onChange={e => saveSettings({ personality: e.target.value })} maxLength={600} /></label>
              <div className="grid grid-cols-2 gap-4">
                <label className="space-y-2 text-sm">Idioma<select className={`${control} w-full`} value={settings.language} onChange={e => saveSettings({ language: e.target.value as "es" | "en" })}><option value="es">Español</option><option value="en">English</option></select></label>
                <label className="space-y-2 text-sm">Cada N canciones<input className={`${control} w-full`} type="number" min={1} max={20} value={settings.frequency} onChange={e => saveSettings({ frequency: Math.max(1, Math.min(20, +e.target.value)) })} /></label>
                <label className="space-y-2 text-sm">Máximo consultas/día<input className={`${control} w-full`} type="number" min={1} max={300} value={settings.daily_request_limit} onChange={e => saveSettings({ daily_request_limit: Math.max(1, Math.min(300, +e.target.value)) })} /></label>
              </div>
              <div className="flex flex-wrap gap-2">{[["presentation", "Presentar canción"], ["recommendation", "Recomendar"], ["session", "Abrir sesión musical"]].map(([kind, label]) =>
                <button key={kind} className={button} disabled={!current || !settings.model || !auth.account?.plan_enabled} onClick={() => current && void prepare(current, false, kind)}>{label}</button>)}</div>
              <button className={primary} disabled={busy || !tracks.length || !settings.model || !auth.account?.plan_enabled} onClick={async () => {
                setBusy(true);
                try {
                  await saveChain.current;
                  const session = await localApi<Playlist>("/dj/session", { size: 10 });
                  await refreshLibrary(); setFilter(session.id); setTab("library");
                  setNotice(`Sesión creada: ${session.name}. Pulsa Reproducir todo para escucharla.`);
                } catch (e) { setError((e as Error).message); }
                finally { setBusy(false); void refreshStatus().catch(() => {}); }
              }}>Crear playlist con el DJ</button>
              <p className="text-xs leading-5 text-zinc-500">Las solicitudes manuales usan el plan al pulsar el botón. El modo automático prepara intervenciones mientras suena la canción anterior y omite comentarios repetidos.</p>
            </div>
          </section>
          <section className="space-y-6">
            <div className="space-y-4 rounded-2xl border border-white/10 p-5">
              <h2 className="font-medium">Voz local · Chatterbox Multilingual V3</h2>
              <p className="text-xs text-zinc-500">{health?.voice.loaded ? `Modelo cargado · ${health.voice.device.toUpperCase()}` : health?.voice.installed ? "Modelo disponible bajo demanda" : "Instala backend/install.sh --voice"} · {health?.voice.pending ?? 0} trabajos en cola</p>
              <select aria-label="Voz local" className={`${control} w-full`} value={settings.voice_id} onChange={e => saveSettings({ voice_id: e.target.value })}>
                {voices.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
              </select>
              {([
                ["exaggeration", "Expresividad", 0, 1, 0.05],
                ["cfg_weight", "Fidelidad / ritmo nativo", 0, 1, 0.05],
                ["speed", "Velocidad (postprocesado)", 0.5, 2, 0.05],
                ["crossfade", "Crossfade (segundos)", 0, 12, 0.5],
                ["ducking", "Volumen musical durante el DJ", 0.05, 1, 0.05],
              ] as const).map(([key, label, min, max, step]) => <label key={key} className="block space-y-2 text-sm">
                <span className="flex justify-between"><span>{label}</span><span className="tabular-nums text-zinc-500">{settings[key].toFixed(2)}</span></span>
                <input aria-label={label} className="w-full accent-amber-200" type="range" min={min} max={max} step={step} value={settings[key]} onChange={e => saveSettings({ [key]: +e.target.value })} />
              </label>)}
              <div className="flex gap-2"><button className={primary} onClick={() => void previewVoice()}>Escuchar voz</button>
                <button className={button} onClick={() => { speechEpoch.current++; pendingSpeech.current = null; engine.current?.endSpeech(); }}>Silenciar DJ</button></div>
              {job && <p role="status" className="text-xs text-zinc-500">Voz: {job.status === "queued" ? "en cola" : job.status === "running" ? "generando; la primera carga puede tardar" : job.status === "ready" ? "lista y guardada en caché" : job.error}</p>}
              {health?.voice.error && <p className="text-xs text-amber-200">{health.voice.error}</p>}
            </div>
            <div className="space-y-4 rounded-2xl border border-white/10 p-5">
              <h2 className="font-medium">Añadir una voz autorizada</h2>
              <p className="text-xs leading-6 text-zinc-500">Referencia limpia de 3–30 segundos, preferiblemente en español. El audio y la autorización se guardan solo en este equipo.</p>
              <input className={`${control} w-full`} aria-label="Nombre de voz" placeholder="Nombre de la voz" value={voiceName} onChange={e => setVoiceName(e.target.value)} maxLength={80} />
              <input className="w-full text-xs text-zinc-400" aria-label="Referencia de voz" type="file" accept="audio/wav,audio/flac,audio/mpeg" onChange={e => setVoiceFile(e.target.files?.[0] ?? null)} />
              <label className="flex items-start gap-3 text-sm"><input className="mt-1 accent-amber-200" type="checkbox" checked={authorized} onChange={e => setAuthorized(e.target.checked)} />Tengo autorización para clonar y utilizar esta voz.</label>
              <button className={button} disabled={busy || !authorized || !voiceFile || !voiceName.trim()} onClick={() => void uploadVoice()}>Guardar voz</button>
            </div>
          </section>
        </div>}

        {tab === "analytics" && <section className="space-y-8">
          <div className="flex items-end justify-between gap-4"><div><p className="text-xs uppercase tracking-[.2em] text-amber-200/50">Últimos 30 días · SQLite local</p><h1 className="mt-3 text-3xl">Así suena tu tiempo.</h1></div>
            <button className={button} onClick={() => void localApi<Stats>("/analytics").then(setStats).catch(e => setError(e.message))}>Actualizar</button></div>
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">{[
            ["Reproducciones", stats?.summary.plays ?? 0], ["Minutos escuchados", Math.round((stats?.summary.seconds ?? 0) / 60)],
            ["Canciones omitidas", stats?.summary.skips ?? 0], ["Artistas", stats?.summary.artists ?? 0],
          ].map(([label, value]) => <div key={label} className="rounded-2xl border border-white/10 p-5"><p className="text-xs text-zinc-500">{label}</p><p className="mt-3 text-3xl tabular-nums">{value}</p></div>)}</div>
          <div className="rounded-2xl border border-white/10 p-5"><h2 className="mb-6 text-sm">Minutos escuchados por día</h2>
            <div className="h-60 min-w-0"><ResponsiveContainer width="100%" height="100%"><BarChart data={stats?.daily ?? []}>
              <CartesianGrid stroke="#ffffff0d" vertical={false} /><XAxis dataKey="day" stroke="#71717a" fontSize={11} /><YAxis stroke="#71717a" fontSize={11} />
              <Tooltip contentStyle={{ background: "#181715", border: "1px solid #ffffff22", color: "#f3efe8" }} /><Bar dataKey="minutes" name="Minutos" fill="#d9c6a3" radius={[4, 4, 0, 0]} />
            </BarChart></ResponsiveContainer></div>
          </div>
          <div className="grid gap-6 md:grid-cols-2">
            <div className="rounded-2xl border border-white/10 p-5"><h2 className="mb-4 text-sm">Artistas más escuchados</h2>{stats?.artists.map(a =>
              <div className="flex justify-between gap-4 border-b border-white/5 py-3 text-sm" key={a.artist}><span>{a.artist}</span><span className="text-zinc-500">{a.minutes.toFixed(1)} min</span></div>)}</div>
            <div className="rounded-2xl border border-white/10 p-5"><h2 className="mb-4 text-sm">Canciones y omisiones</h2>{stats?.tracks.map(t =>
              <div className="flex justify-between gap-4 border-b border-white/5 py-3 text-sm" key={t.track_id}><span>{t.title}<small className="block text-zinc-500">{t.artist}</small></span><span className="shrink-0 text-xs text-zinc-500">{t.plays} veces · {t.skips} omitidas</span></div>)}</div>
          </div>
          <a className="text-sm text-amber-100 underline" href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">Gestionar uso del plan de ChatGPT</a>
        </section>}
      </div>

      <footer className="fixed inset-x-0 bottom-0 z-30 border-t border-white/10 bg-[#11100f]/95 px-5 py-4 backdrop-blur">
        <div className="mx-auto grid max-w-7xl gap-4 md:grid-cols-[1fr_2fr_1fr] md:items-center">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white/5">{current?.has_cover ? <img alt="" src={`/api/local/library/tracks/${current.id}/cover`} className="h-full w-full object-cover" /> : "♫"}</div>
            <div className="min-w-0"><p className="truncate text-sm">{current?.title || "Elige una canción"}</p><p className="truncate text-xs text-zinc-500">{current?.artist || "Tu emisora empieza aquí"}</p></div>
            {playerState.speaking && <span className="text-[10px] uppercase tracking-widest text-amber-200">DJ al aire</span>}
          </div>
          <div className="space-y-2">
            <div className="flex items-center justify-center gap-5">
              <button aria-label={playerState.playing ? "Pausar" : "Reanudar"} disabled={!current || tab === "youtube"} className="h-10 w-10 rounded-full bg-[#f3efe8] text-black disabled:opacity-30" onClick={() => void engine.current?.toggle()}>{playerState.playing ? "Ⅱ" : "▶"}</button>
              <button aria-label="Siguiente canción" disabled={!current || tab === "youtube"} className="disabled:opacity-30" onClick={() => void engine.current?.next()}>▶|</button>
            </div>
            <div className="flex items-center gap-3 text-[10px] tabular-nums text-zinc-500">
              <span>{time(playerState.position)}</span><input aria-label="Posición de reproducción" type="range" className="min-w-0 flex-1 accent-[#f3efe8]" min={0} max={playerState.duration || 1} step={0.1} value={playerState.position} onChange={e => engine.current?.seek(+e.target.value)} /><span>{time(playerState.duration)}</span>
            </div>
          </div>
          <label className="hidden items-center justify-end gap-3 text-xs text-zinc-500 md:flex">Volumen<input aria-label="Volumen" className="w-24 accent-[#f3efe8]" type="range" min={0} max={1} step={0.01} value={volume} onChange={e => { setVolume(+e.target.value); engine.current?.setVolume(+e.target.value); }} /></label>
        </div>
      </footer>

      {auth.account?.connected && auth.account.plan_enabled && settings && !settings.plan_notice_seen && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6">
        <section role="dialog" aria-modal="true" aria-label="You're using your ChatGPT plan" className="max-w-md space-y-5 rounded-2xl border border-white/10 bg-[#181715] p-7">
          <h2 className="text-xl">You&apos;re using your ChatGPT plan</h2>
          <p className="text-sm leading-6 text-zinc-400">Las solicitudes elegibles de MyRJ usarán tu plan de ChatGPT. Puedes gestionar el uso en ChatGPT Settings. Las consultas automáticas requieren tu permiso adicional en los ajustes.</p>
          <a className="block text-sm underline" href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">Manage usage</a>
          <button className={primary} onClick={() => saveSettings({ plan_notice_seen: true })}>Got it</button>
        </section>
      </div>}
    </main>
  );
}
