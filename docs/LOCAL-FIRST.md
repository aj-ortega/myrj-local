# MyRJ Local — reproductor musical y DJ

Implementación local-first sobre el fork de MyRJ. La nueva interfaz está en
**http://127.0.0.1:3000/studio** y la ruta raíz redirige a ella. Las pantallas
originales de MyRJ siguen en `/live`, `/welcome` y `/settings`.

## Inicio rápido

Requisitos: Linux, Node 22, Python **3.11**. El servicio Python es un único
proceso; no uses varios workers porque duplicarían el modelo en RAM.

Terminal 1:

```bash
cd /home/hash/projects/personal/voz-ia/ai-rj/backend
bash install.sh --voice
.venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log
```

Terminal 2:

```bash
cd /home/hash/projects/personal/voz-ia/ai-rj
eval "$(fnm env)"
fnm use
npm ci
npm run dev -- -H 127.0.0.1
```

`bash backend/install.sh` instala solo FastAPI, metadatos y autenticación;
`--voice` añade las dependencias del modelo. La instalación usa PyTorch CPU.
Después de instalar, las descargas y la síntesis son independientes de Node.
No inicies a la vez las antiguas pruebas de Kokoro/Qwen y Chatterbox si no
tienes RAM libre suficiente.

Para arrancar ambos servicios en una sola terminal después de instalar:
`bash scripts/start-local.sh`. Ctrl+C los detiene.

## Biblioteca y reproducción

1. Introduce una carpeta absoluta, por ejemplo `/home/tu-usuario/Música`.
2. Pulsa **Escanear carpeta**. El escaneo recursivo lee MP3, FLAC y WAV con
   Mutagen: título, artista, álbum, género, año, duración y portadas incrustadas.
3. Pulsa una canción o **Reproducir todo**.
4. Guarda favoritos, añade/quita/reordena la cola y guarda sesiones como playlists.

Los archivos se transmiten con soporte HTTP Range; no se copian a la aplicación
ni se cargan canciones completas en memoria. La compatibilidad de decodificación
depende del navegador; se recomienda Chromium para MP3, FLAC y WAV.
Los archivos desaparecidos se marcan no disponibles y conservan su historial.
El rescan conserva favoritos y evita releer archivos no modificados.

El motor Web Audio usa dos elementos de audio conectados a ganancias separadas.
El crossfade es configurable entre 0 y 12 segundos. La voz va por un bus separado;
el bus musical se atenúa con una rampa y vuelve a su nivel al terminar o fallar
el audio del DJ. Pausa, seek, next, crossfade y progreso comparten un reloj
de transporte. La inferencia nunca bloquea la reproducción.

## YouTube Music por enlaces

En la pestaña **YouTube Music**, pega un enlace HTTPS de canción o playlist
de `music.youtube.com`, `youtube.com` o `youtu.be`. La reproducción usa el
iframe oficial de YouTube, visible y con sus controles. Abrirlo pausa el
reproductor local; cambiar de pestaña detiene el iframe. Puedes guardar hasta
50 enlaces con nombre en este navegador y eliminarlos individualmente.

No requiere claves de API. Esta integración no sincroniza la cuenta privada
de YouTube Music ni descarga audio. YouTube decide qué contenidos pueden
insertarse: las playlists privadas, mezclas y restricciones territoriales
pueden impedir la reproducción. Se ofrece un enlace para abrir el contenido
en su sitio. El DJ, crossfade y estadísticas SQLite se aplican a música local.

## ChatGPT: integración oficial, sin API keys

En **DJ & voces**, pulsa **Continue with ChatGPT**. El navegador abre la página
oficial de autorización; completa personalmente el acceso y el consentimiento.
MyRJ no automatiza el navegador ni solicita tu contraseña.

Implementación basada en la documentación oficial de Token Sharing:

- Entrada pública de registro `client_id=dynamic_agent_client`; el ID emitido
  se obtiene del callback y se conserva por identidad/cuenta/workspace.
- Host UUID opaco estable, generado una sola vez por instalación.
- OAuth Authorization Code con PKCE S256, state ligado al navegador mediante
  cookie HttpOnly/SameSite y nonce nuevo por intento.
- Callback: **http://127.0.0.1:8000/auth/callback**, con servidor ya escuchando.
- Validación RS256 usando el JWKS oficial, issuer, audience, expiración, subject
  y nonce. No se acepta `dynamic_agent_client` como ID definitivo.
- Cuentas separadas; reautorización con el ID emitido y las pistas de identidad
  de esa misma cuenta. Cambiar de cuenta desactiva automatización y limpia
  la selección de modelo.
- Refresh cercano al vencimiento; bloqueo de hilo y archivo para serializar
  renovaciones y guardar juntos tokens rotados, scopes y expiración.
- Credenciales en archivos atómicos `0600`, directorio `0700`. Nunca en
  localStorage, código fuente, logs, SQLite de estadísticas ni respuestas web.
- Al cerrar sesión se intenta revocar el refresh token mediante el endpoint
  de discovery y se borran los tokens locales. Si no puede confirmarse la
  revocación remota, se informa para desconectar la app desde ChatGPT Settings.

El selector se rellena usando `GET https://api.openai.com/v1/models`, con el
catálogo de la cuenta autenticada. No se inventa un modelo predeterminado.
La inferencia usa únicamente **POST https://api.openai.com/v1/responses**,
con el OAuth bearer token, `store:false` y `stream:true`.
Solo `response.completed` cuenta como éxito; no se sintetizan respuestas
parciales, fallidas o interrumpidas.

### Consentimiento y límites

El permiso OAuth de usar el plan y el permiso local para consultas automáticas
son distintos. Marca el consentimiento automático solo si quieres que MyRJ
envíe títulos/artistas e historial reciente mientras reproduce música.
Los archivos de audio no se envían a ChatGPT.

Las solicitudes manuales consumen el plan al pulsar su botón. Puedes fijar
frecuencia de intervención y un máximo diario local. Todos los intentos,
incluidos fallos, cuentan para ese máximo. La primera conexión muestra la
confirmación del uso del plan.

Los límites del proveedor, permisos inválidos o desconexión pausan consultas.
Los fallos temporales conservan credenciales y aplican espera acotada, sin
bucles de reintento. Se conservan código de error, HTTP status, forma del
error y request ID, sin registrar tokens.

Gestiona el uso en https://chatgpt.com/settings/usage. MyRJ es gratuito;
el acceso a modelos depende de la suscripción, elegibilidad y límites del
usuario. No hay fallback a servicios cobrados por API ni a Ollama.

**La autenticación y la inferencia con una cuenta real requieren que tú completes
el consentimiento. Las pruebas automáticas usan tokens ficticios y JWT firmados
de prueba; no acreditan una sesión real con tu suscripción.**

## Chatterbox Multilingual V3

El cargador se fija al commit oficial:
`ab55923c27757c90cfcc407baa57dc25a7d25217`.
El paquete PyPI 0.1.7 aporta dependencias pero no contiene el cargador V3;
el instalador lo sustituye por esa revisión oficial, sin resolver de nuevo
las dependencias. El repositorio fue archivado por su autor en agosto de 2026.

Pesos oficiales `ResembleAI/chatterbox`, revisión:
`5bb1f6ee58e50c3b8d408bc82a6d3740c2db6e18`.
Se carga **`t3_model="v3"`**, archivo `t3_mtl23ls_v3.safetensors`.
Se conserva la marca de agua PerTh del modelo original.

- Una instancia cargada bajo demanda y conservada en memoria.
- Un worker serial, cola persistida en SQLite y recuperación de trabajos
  pendientes al reiniciar. Máximo 8 pendientes.
- Caché por texto, idioma, parámetros, hash de voz y revisión del modelo.
- Escritura atómica del WAV; trabajos `queued`, `running`, `ready`, `failed`.
- Español (`es`) e inglés (`en`), expresividad y `cfg_weight` nativos.
- Velocidad numérica mediante time-stretch local de librosa, conservando tono;
  no se presenta como un parámetro nativo de Chatterbox.
- Referencia autorizada de 3–30 segundos para clonar voces. No es un catálogo
  de nueve voces como Qwen: se ofrece la referencia incluida y las que importes.
- Frases divididas para limitar memoria; síntesis y caché anticipadas mientras
  suena la canción anterior. Una generación CPU lenta puede llegar tarde;
  la música no espera.

CPU por defecto. Para usar CUDA, instala **torch y torchaudio 2.6.0 compatibles**
con tu controlador/GPU desde el índice oficial de PyTorch y arranca con
`MYRJ_TTS_DEVICE=auto`. La aplicación comprueba disponibilidad y ejecuta un
kernel antes de elegir CUDA; si no funciona, usa CPU. No se exige FlashAttention.
La GTX 1050 Ti y su memoria limitada no garantizan una mejora.

Variables opcionales:

```text
MYRJ_DATA_DIR=/ruta/datos
MYRJ_OFFLINE=1
MYRJ_TTS_THREADS=4
MYRJ_TTS_DEVICE=cpu
MYRJ_FRONTEND=http://127.0.0.1:3000
MYRJ_BACKEND_URL=http://127.0.0.1:8000    # variable del servidor Next
```

Con pesos ya descargados, `MYRJ_OFFLINE=1` permite síntesis sin conexión.
ChatGPT sí necesita Internet; la biblioteca y el reproductor funcionan sin él.

## DJ y sesiones

Personalidad configurable, idioma, frecuencia, presentaciones, recomendaciones,
comentarios y aperturas de sesión. El prompt incluye historial de canciones y
las últimas intervenciones para evitar repeticiones. Una salida `SILENCE` o
un texto demasiado parecido a uno anterior se omite, sin reintentar.

**Crear playlist con el DJ** usa un catálogo acotado de la biblioteca (prioriza
favoritos). El servidor valida que cada ID exista y que no haya duplicados antes
de guardar la playlist. La sesión no comienza a reproducirse automáticamente.

## Analítica local

SQLite almacena cada sesión de escucha: canción, título/artista de ese momento,
duración total, inicio, segundos realmente escuchados, omisión y finalización.
Los contadores de progreso son acumulativos e idempotentes; reintentar un envío
no duplica escuchas. Pausa y saltos de posición no suman tiempo no escuchado.
Un cierre abrupto puede perder hasta el último intervalo de reporte (10 s).

La pantalla Recharts muestra últimos 30 días, minutos por día, reproducciones,
omisiones, artistas y canciones más escuchadas. Durante un crossfade se cuenta
la escucha de ambas canciones, pues ambas suenan.

El requisito original se cortó tras «artista,». Esta es la analítica implementada
con la información recibida; los campos adicionales quedan por confirmar.

## Datos y arquitectura

Por defecto, todos los datos están en `~/.local/share/myrj/`:

```text
library.sqlite3      biblioteca, playlists, cola, ajustes, reproducciones y trabajos
credentials/        identidades y tokens OAuth, protegidos y excluidos del proyecto
models/             caché de pesos oficiales
voices/             referencias autorizadas
speech/             intervenciones WAV
covers/             portadas extraídas
```

FastAPI escucha solo en loopback. Next usa `/api/local/*` como puente del mismo
origen, transmite Range y mantiene las credenciales OAuth fuera del cliente.
Se comprueban el Host y el Origin de peticiones de escritura. Es una aplicación
de un solo usuario local: no está diseñada para exponerla a una LAN o Internet
sin añadir autenticación de aplicación y controles multiusuario.

## Pruebas

```bash
cd backend
.venv/bin/python -m pytest -q
cd ..
npm run build
npm run e2e -- --workers=2
```

Python: metadatos WAV/FLAC, Range, favoritos, playlists, estadísticas idempotentes,
referencias autorizadas, caché y cola, PKCE, validación OIDC, refresh serializado,
streams completos, límites y sesiones con IDs válidos.

Playwright: la suite original de MyRJ y pruebas nuevas de `/studio` en móvil
y escritorio. Las nuevas pruebas reproducen WAV reales en Web Audio con APIs
controladas, comprueban crossfade, pausa, omisión y ducking/restauración.
Los dobles de prueba sustituyen ChatGPT/TTS; una síntesis real se verifica aparte.

Estado de verificación: build aprobado; 8 pruebas Python y 6 pruebas nuevas
Playwright aprobadas (móvil/escritorio, incluyendo YouTube por enlaces).
La suite completa previa terminó con 199 aprobadas, 8 omitidas y 4 fallidas
en login Google y backoff Spotify 429. La síntesis real V3 sigue pendiente
por memoria disponible; la inferencia ChatGPT real requiere login del usuario.
El iframe de YouTube se sustituye en las pruebas automatizadas: estas validan
la integración y los enlaces, no la disponibilidad de vídeos en YouTube.

## Fuentes oficiales

- https://developers.openai.com/siwc/token-sharing-open-source
- https://developers.openai.com/siwc/token-sharing-open-source/sign-in
- https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions
- https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference
- https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery
- https://developers.openai.com/siwc/ui-ux-guidelines
- https://github.com/resemble-ai/chatterbox

Next.js se actualizó de 16.4.0 a **16.4.6** para corregir la vulnerabilidad crítica
detectada en el repositorio original. Se conserva la licencia MIT de MyRJ.
