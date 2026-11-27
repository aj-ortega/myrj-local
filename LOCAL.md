# Copia local de MyRJ

**La implementación local-first está ahora en `/studio`.** Consulta
[docs/LOCAL-FIRST.md](docs/LOCAL-FIRST.md) para el backend FastAPI, ChatGPT
Token Sharing, Chatterbox V3 y la biblioteca de archivos locales.
Las notas siguientes corresponden al arranque inicial del fork.

Repositorio original: https://github.com/lonkarabhishek/ai-rj

- Carpeta: `/home/hash/projects/personal/voz-ia/ai-rj`
- Rama de trabajo: `local-dev`
- Remoto original: `upstream`
- Historial Git y licencia MIT conservados.

## Iniciar

Usa Node 22 (el Node 18 predeterminado de este equipo no es compatible):

```bash
cd /home/hash/projects/personal/voz-ia/ai-rj
eval "$(fnm env)"
fnm use
npm run dev -- -H 127.0.0.1
```

Abre http://127.0.0.1:3000/live.

Las dependencias se instalan con `npm ci`. Para compilar: `npm run build`.
La configuración propia va en `.env.local`, que Git ignora; las variables
disponibles están documentadas en `.env.example`.

Sin claves, la aplicación abre con textos de plantilla y voz del navegador.
Spotify/YouTube, generación con proveedores externos y sincronización requieren
su configuración correspondiente. Esta copia todavía no integra el motor
Qwen3-TTS del proyecto vecino.

## Trabajar en la copia

```bash
git status
git diff
git fetch upstream
```

Los cambios y commits son locales. Para publicarlos posteriormente, añade tu
propio repositorio como `origin`; `upstream` referencia al autor original.

## Verificación local

- `npm ci`: instalación completada.
- `npm run build`: compilación y TypeScript correctos.
- `/live`: HTTP 200.
- `/api/segment`, con las preferencias completas: HTTP 200, modo `template`.
- Spotify y YouTube aparecen desconectados; `/api/voices` devuelve 502 al
  no haber proveedores de voz configurados, y la interfaz dispone del fallback
  de voz del navegador.

La versión original Next.js 16.4.0 muestra un aviso de vulnerabilidad conocida.
El primer build y el primer arranque se detuvieron para mostrarlo; al repetirlos
continuaron. Se recomienda actualizar Next.js antes de desplegar.
