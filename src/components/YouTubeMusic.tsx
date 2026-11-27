"use client";

import { useEffect, useState } from "react";

type Link = { url: string; label: string };
const style = "rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-sm";

export function youtubeSource(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || !["music.youtube.com", "www.youtube.com", "youtube.com", "youtu.be"].includes(url.hostname))
    throw new Error("Introduce un enlace HTTPS de YouTube Music o YouTube.");
  const video = url.hostname === "youtu.be" ? url.pathname.slice(1) : url.searchParams.get("v");
  const list = url.searchParams.get("list");
  if (list && !/^[\w-]{10,150}$/.test(list)) throw new Error("Playlist no válida.");
  if (video && !/^[\w-]{11}$/.test(video)) throw new Error("Canción no válida.");
  if (!video && !list) throw new Error("El enlace debe contener una canción o playlist.");
  const params = new URLSearchParams({ playsinline: "1", rel: "0" });
  if (list) { params.set("listType", "playlist"); params.set("list", list); }
  return `https://www.youtube.com/embed/${video || "videoseries"}?${params}`;
}

export function YouTubeMusic({ onOpen }: { onOpen: () => Promise<void> }) {
  const [url, setUrl] = useState("");
  const [label, setLabel] = useState("");
  const [saved, setSaved] = useState<Link[]>([]);
  const [source, setSource] = useState("");
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    try {
      const items: unknown = JSON.parse(localStorage.getItem("myrj-youtube-links") || "[]");
      if (Array.isArray(items)) setSaved(items.filter((item): item is Link =>
        typeof item?.url === "string" && typeof item?.label === "string").slice(0, 50));
    } catch { /* Invalid saved data can be replaced by the next save. */ }
    setLoaded(true);
  }, []);
  function persist(items: Link[]) {
    try {
      localStorage.setItem("myrj-youtube-links", JSON.stringify(items));
      setSaved(items);
    } catch { setError("El navegador no permite guardar los enlaces."); }
  }
  async function open(value: string) {
    try {
      const next = youtubeSource(value);
      await onOpen();
      setSource(next); setUrl(value); setError("");
    } catch (e) { setError((e as Error).message); }
  }
  return <section className="space-y-5 rounded-2xl border border-white/10 p-5">
    <div><h1 className="text-2xl">YouTube Music</h1>
      <p className="mt-2 text-sm leading-6 text-zinc-400">Pega un enlace de canción o playlist de YouTube Music. Reproduce con los controles del vídeo; tus enlaces favoritos se guardan en este navegador.</p></div>
    <form className="flex flex-wrap gap-2" onSubmit={e => { e.preventDefault(); void open(url); }}>
      <input aria-label="Enlace de YouTube Music" className={`${style} min-w-0 flex-1`} type="url" required value={url}
        onChange={e => setUrl(e.target.value)} placeholder="https://music.youtube.com/watch?v=…" />
      <button className={style}>Abrir reproductor</button>
    </form>
    {error && <p role="alert" className="text-sm text-red-200">{error}</p>}
    {source && <div className="space-y-3">
      <iframe key={source} title="Reproductor YouTube Music" src={source}
        className="min-h-[220px] w-full rounded-xl aspect-video max-h-[540px]"
        allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowFullScreen
        referrerPolicy="strict-origin-when-cross-origin" />
      <button className={style} onClick={() => setSource("")}>Detener YouTube</button>
      <a href={url} target="_blank" rel="noreferrer" className="ml-4 text-sm underline">Abrir en YouTube Music</a>
    </div>}
    <div className="flex flex-wrap gap-2">
      <input aria-label="Nombre del enlace" className={`${style} min-w-0 flex-1`} value={label}
        onChange={e => setLabel(e.target.value)} maxLength={100} placeholder="Nombre de la canción o playlist" />
      <button className={style} disabled={!loaded || !url || !label.trim()} onClick={() => {
        try {
          youtubeSource(url);
          persist([{ url, label: label.trim() }, ...saved.filter(item => item.url !== url)].slice(0, 50));
          setLabel(""); setError("");
        } catch (e) { setError((e as Error).message); }
      }}>Guardar enlace</button>
    </div>
    <ul className="space-y-2">{saved.map(item => <li key={item.url} className="flex items-center gap-3">
      <button className={`${style} min-w-0 flex-1 truncate text-left`} onClick={() => void open(item.url)}>{item.label}</button>
      <button className={style} aria-label={`Eliminar ${item.label}`} onClick={() => persist(saved.filter(link => link.url !== item.url))}>×</button>
    </li>)}</ul>
    <p className="text-xs leading-6 text-zinc-500">La reproducción requiere Internet y que YouTube permita insertar el contenido. Las playlists privadas, algunas mezclas y las restricciones regionales pueden impedirlo. Esta integración por enlaces no sincroniza tu cuenta de YouTube Music. Los controles de crossfade, DJ y estadísticas locales corresponden a los archivos de tu biblioteca.</p>
  </section>;
}
